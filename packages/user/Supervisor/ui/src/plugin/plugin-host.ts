import {
    QualifiedDynCallArgs,
    QualifiedFunctionCallArgs,
    QualifiedResourceCallArgs,
    assertTruthy,
} from "@psibase/common-lib";

import { isWasmJspiAvailable } from "../component-loading/loader";
import {
    BridgeImports,
    CallstackImports,
    HostInterface,
    HttpRequest,
    HttpResponse,
} from "../host-interface";
import { Supervisor } from "../supervisor";
import { networkName } from "../utils";
import { RecoverableErrorPayload } from "./errors";

function convert(
    headers: { key: string; value: string }[],
): Record<string, string> {
    const record: Record<string, string> = {};
    headers.forEach(({ key, value }) => {
        record[key] = value;
    });
    return record;
}

function convertBack(
    headers: Array<[string, string]>,
): { key: string; value: string }[] {
    return headers.map(([key, value]) => ({ key, value }));
}

// This host interface is given to each serviceContext, but each is given a host interface
//   that injects the service's identity into calls back to the supervisor. Therefore, caller
//   identity is automatically managed and plugins may not self-report their identity.
export class PluginHost implements HostInterface {
    private supervisor: Supervisor;

    public bridge: BridgeImports;
    public callstack: CallstackImports;

    constructor(supervisor: Supervisor) {
        this.supervisor = supervisor;
        this.bridge = this.privilegedPluginImports();
        this.callstack = this.callstackImports();
    }

    private recoverableError(message: string): RecoverableErrorPayload {
        return {
            code: 0,
            producer: {
                service: "host",
                plugin: "client",
            },
            message,
        };
    }

    // Classifies the response body from the response's Content-Type header.
    private getBodyTagFromContentType(
        contentType: string,
    ): "json" | "text" | "bytes" {
        const ct = contentType.toLowerCase();
        if (ct.includes("application/json")) {
            return "json";
        } else if (ct.startsWith("text/")) {
            return "text";
        } else if (
            ct.includes("application/octet-stream") ||
            ct.includes("application/zip") ||
            ct.includes("application/wasm")
        ) {
            return "bytes";
        } else {
            throw this.recoverableError(
                `Unsupported content type in response: ${contentType}`,
            );
        }
    }

    // The supervisor maps network name subdomains to "homepage",
    // this reverses that mapping on the way out so are sending
    // requests meant for the homepage to the correct subdomain.
    private rewriteUriHook(uri: string): string {
        if (!networkName) return uri;
        const url = new URL(uri);
        const root = new URL(this.supervisor.getRootDomain());
        if (url.host === `homepage.${root.host}`) {
            url.host = `${networkName}.${root.host}`;
            return url.toString();
        }
        return uri;
    }

    private binaryStringToBytes(data: string): Uint8Array {
        const bytes = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) {
            bytes[i] = data.charCodeAt(i) & 0xff;
        }
        return bytes;
    }

    private toResponse(
        status: number,
        headers: Array<[string, string]>,
        contentType: string,
        bytes: Uint8Array | undefined,
    ): HttpResponse {
        const decodeText = (b: Uint8Array) => new TextDecoder().decode(b);

        if (status >= 400) {
            if (bytes) {
                console.error(decodeText(bytes));
            }
        }
        if (status === 500) {
            throw this.recoverableError(
                `Http request error: ${bytes ? decodeText(bytes) : "No response body"}`,
            );
        }
        if (!bytes) {
            return {
                status,
                headers: convertBack(headers),
                body: null,
            };
        }

        const tag = this.getBodyTagFromContentType(contentType);

        return {
            status,
            headers: convertBack(headers),
            body: {
                tag,
                val: tag === "bytes" ? bytes : decodeText(bytes),
            },
        };
    }

    private rethrowAsRecoverable(err: any): never {
        if (`message` in err && !err.message.includes("Http request error")) {
            throw this.recoverableError(`Http request error: ${err.message}`);
        }

        throw err;
    }

    private requestHeaders(req: HttpRequest): Headers {
        const headers = new Headers(convert(req.headers));
        headers.delete("user-agent");
        headers.delete("host");
        return headers;
    }

    // This allows the plugin to make http queries. Under JSPI the plugin's
    //   import suspends on a fetch; otherwise a synchronous XHR blocks.
    private sendRequest(
        req: HttpRequest,
        withCredentials: boolean = false,
    ): HttpResponse | Promise<HttpResponse> {
        return isWasmJspiAvailable()
            ? this.fetchRequest(req, withCredentials)
            : this.syncRequest(req, withCredentials);
    }

    private async fetchRequest(
        req: HttpRequest,
        withCredentials: boolean,
    ): Promise<HttpResponse> {
        try {
            const body = req.body?.val;
            const response = await fetch(this.rewriteUriHook(req.uri), {
                method: req.method.toString(),
                headers: this.requestHeaders(req),
                // Copied out of wasm memory, which the plugin may reuse once
                //   another call resumes.
                body: body && body.length > 0 ? body.slice() : undefined,
                credentials: withCredentials ? "include" : "same-origin",
            });
            const headers: Array<[string, string]> = [];
            response.headers.forEach((value, key) => {
                headers.push([key, value]);
            });
            const bytes = new Uint8Array(await response.arrayBuffer());
            return this.toResponse(
                response.status,
                headers,
                response.headers.get("content-type") || "",
                bytes.byteLength > 0 ? bytes : undefined,
            );
        } catch (err: any) {
            this.rethrowAsRecoverable(err);
        }
    }

    // A synchronous web request, for browsers without JSPI and for host:db's
    //   synchronous reads.
    // It is a typescript-ified version of the wasip2 browser http shim
    //    from BytecodeAlliance's JCO project.
    private syncRequest(
        req: HttpRequest,
        withCredentials: boolean = false,
    ): HttpResponse {
        try {
            const xhr = new XMLHttpRequest();
            xhr.open(
                req.method.toString(),
                this.rewriteUriHook(req.uri),
                false,
            );
            xhr.withCredentials = withCredentials;

            // Sync XHR cannot use responseType=arraybuffer. Always read the
            // response as a binary-safe string so every byte survives, then
            // interpret it based on the response Content-Type below.
            xhr.overrideMimeType("text/plain; charset=x-user-defined");

            for (const [name, value] of this.requestHeaders(req).entries()) {
                xhr.setRequestHeader(name, value);
            }
            xhr.send(
                req.body && req.body.val.length > 0
                    ? (req.body.val as string)
                    : null,
            );
            const raw = xhr.responseText;
            const bytes =
                raw == null || raw === ""
                    ? undefined
                    : this.binaryStringToBytes(raw);
            const headers: Array<[string, string]> = [];
            xhr.getAllResponseHeaders()
                .trim()
                .split(/[\r\n]+/)
                .forEach((line) => {
                    const parts = line.split(": ");
                    const key = parts.shift();
                    assertTruthy(key, "Malformed http response headers");
                    const value = parts.join(": ");
                    headers.push([key, value]);
                });
            return this.toResponse(
                xhr.status,
                headers,
                xhr.getResponseHeader("content-type") || "",
                bytes,
            );
        } catch (err: any) {
            this.rethrowAsRecoverable(err);
        }
    }

    private privilegedPluginImports(): BridgeImports {
        const hostDb = this.supervisor.hostDb;
        return {
            "supervisor:bridge/intf": {
                sendRequest: (req, withCredentials) =>
                    this.sendRequest(req, withCredentials),
                getRootDomain: () => this.supervisor.getRootDomain(),
                sign: (msg, publicKey) => this.supervisor.sign(msg, publicKey),
                signExplicit: (msg, privateKey) =>
                    this.supervisor.signExplicit(msg, privateKey),
                importKey: (privateKey) =>
                    this.supervisor.importKey(privateKey),
                importKeyTransient: (privateKey) =>
                    this.supervisor.importKeyTransient(privateKey),
                getClientKey: () => this.supervisor.getClientKey(),
            },
            "supervisor:bridge/database": {
                get: (duration, key, debugKey) =>
                    hostDb.get(duration, key, debugKey, (req) =>
                        this.syncRequest(req, true),
                    ),
                set: (duration, key, value) => hostDb.set(duration, key, value),
                remove: (duration, key) => hostDb.remove(duration, key),
            },
            "supervisor:bridge/prompt": {
                requestPrompt: () => this.supervisor.requestPrompt(),
            },
        };
    }

    private callstackImports(): CallstackImports {
        return {
            "supervisor:callstack/read": {
                serviceStack: () => this.supervisor.getServiceStack(),
                reset: () => this.supervisor.resetServiceStack(),
            },
            "supervisor:callstack/write": {
                push: (service) => this.supervisor.pushTracerFrame(service),
                pop: () => this.supervisor.popTracerFrame(),
            },
        };
    }

    // Args arrive in canonical WIT kebab-case from loader.ts.
    call(args: QualifiedFunctionCallArgs) {
        return this.supervisor.call(args);
    }

    callDyn(args: QualifiedDynCallArgs) {
        return this.supervisor.callDyn(args);
    }

    callResource(args: QualifiedResourceCallArgs) {
        return this.supervisor.callResource(args);
    }
}
