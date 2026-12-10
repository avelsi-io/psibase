import {
    QualifiedDynCallArgs,
    QualifiedFunctionCallArgs,
    QualifiedResourceCallArgs,
    assertTruthy,
} from "@psibase/common-lib";

import { isWasmJspiAvailable } from "../component-loading/loader";
import { networkName } from "../utils";
import {
    BridgeImports,
    CallstackImports,
    HostInterface,
    HttpRequest,
    HttpResponse,
} from "../host-interface";
import { HostDb } from "../hostdb";
import { RecoverableErrorPayload } from "./errors";
import { performHttpRequest } from "./http-request";

export interface PluginHostRuntime {
    readonly hostDb: HostDb;
    getRootDomain(): string;
    getClientKey(): Uint8Array;
    getServiceStack(): string[];
    resetServiceStack(): void;
    sign(msg: Uint8Array, publicKey: string): Uint8Array | Promise<Uint8Array>;
    signExplicit(
        msg: Uint8Array,
        privateKey: string,
    ): Uint8Array | Promise<Uint8Array>;
    importKey(privateKey: string): string | Promise<string>;
    importKeyTransient(privateKey: string): string | Promise<string>;
    requestPrompt(): never;
    call(args: QualifiedFunctionCallArgs): any;
    callDyn(args: QualifiedDynCallArgs): any;
    callResource(args: QualifiedResourceCallArgs): any;
    assertHttpAllowed?(req: HttpRequest): void;
}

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
    private supervisor: PluginHostRuntime;

    public bridge: BridgeImports;
    public callstack: CallstackImports;

    constructor(supervisor: PluginHostRuntime) {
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

    private responseFromBytes(
        status: number,
        headers: Array<[string, string]>,
        contentType: string,
        bytes: Uint8Array | undefined,
    ): HttpResponse {
        const decodeText = (b: Uint8Array) => new TextDecoder().decode(b);
        if (status >= 400 && bytes) {
            console.error(decodeText(bytes));
        }
        if (status === 500) {
            throw this.recoverableError(
                `Http request error: ${bytes ? decodeText(bytes) : "No response body"}`,
            );
        }
        if (!bytes || bytes.byteLength === 0) {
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

    private wrapHttpError(err: unknown): never {
        if (
            err &&
            typeof err === "object" &&
            "message" in err &&
            typeof (err as { message: unknown }).message === "string" &&
            !(err as { message: string }).message.includes("Http request error")
        ) {
            throw this.recoverableError(
                `Http request error: ${(err as { message: string }).message}`,
            );
        }
        throw err;
    }

    // Sync XHR fallback for browsers without JSPI.
    private sendRequestSync(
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

            const requestHeaders = new Headers(convert(req.headers));
            for (const [name, value] of requestHeaders.entries()) {
                if (name !== "user-agent" && name !== "host") {
                    xhr.setRequestHeader(name, value);
                }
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
            return this.responseFromBytes(
                xhr.status,
                headers,
                xhr.getResponseHeader("content-type") || "",
                bytes,
            );
        } catch (err: unknown) {
            this.wrapHttpError(err);
        }
    }

    private async sendRequestAsync(
        req: HttpRequest,
        withCredentials: boolean = false,
    ): Promise<HttpResponse> {
        try {
            const raw = await performHttpRequest(
                req,
                this.rewriteUriHook(req.uri),
                withCredentials,
            );
            return this.responseFromBytes(
                raw.status,
                raw.headers,
                raw.contentType,
                raw.body.byteLength > 0 ? raw.body : undefined,
            );
        } catch (err: unknown) {
            this.wrapHttpError(err);
        }
    }

    private sendRequest(
        req: HttpRequest,
        withCredentials: boolean = false,
    ): HttpResponse | Promise<HttpResponse> {
        this.supervisor.assertHttpAllowed?.(req);
        if (isWasmJspiAvailable()) {
            return this.sendRequestAsync(req, withCredentials);
        }
        return this.sendRequestSync(req, withCredentials);
    }


    private privilegedPluginImports(): BridgeImports {
        const hostDb = this.supervisor.hostDb;
        return {
            "supervisor:bridge/intf": {
                sendRequest: (req, withCredentials) =>
                    this.sendRequest(req, withCredentials),
                serviceStack: () => this.supervisor.getServiceStack(),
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
                        this.sendRequest(req, true),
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
        };
    }

    // Args arrive in canonical WIT kebab-case from loader.ts.
    syncCall(args: QualifiedFunctionCallArgs) {
        return this.supervisor.call(args);
    }

    syncCallDyn(args: QualifiedDynCallArgs) {
        return this.supervisor.callDyn(args);
    }

    syncCallResource(args: QualifiedResourceCallArgs) {
        return this.supervisor.callResource(args);
    }
}
