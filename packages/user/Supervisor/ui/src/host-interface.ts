import {
    QualifiedDynCallArgs,
    QualifiedFunctionCallArgs,
    QualifiedResourceCallArgs,
} from "@psibase/common-lib";

export interface HttpRequest {
    uri: string;
    method: string;
    headers: { key: string; value: string }[];
    body?: BodyType;
}

export interface HttpResponse {
    status: number;
    headers: { key: string; value: string }[];
    body: BodyType | null;
}

export interface BodyType {
    tag: string;
    val: Uint8Array | string;
}

export interface PluginPostDetails {
    endpoint: string;
    headers: [string, string][];
    body: BodyType;
}

/// Imports exposed to privileged plugins.
/// Under JSPI, sendRequest and database.get return a Promise so jco can wrap
/// them with WebAssembly.Suspending; without JSPI they return synchronously.
export interface BridgeImports {
    "supervisor:bridge/intf": {
        sendRequest: (
            req: HttpRequest,
            withCredentials?: boolean,
        ) => HttpResponse | Promise<HttpResponse>;
        // Kept for compatibility with host:client builds prior to supervisor:callstack/read.
        serviceStack: () => string[];
        getRootDomain: () => string;
        sign: (
            msg: Uint8Array,
            publicKey: string,
        ) => Uint8Array | Promise<Uint8Array>;
        signExplicit: (
            msg: Uint8Array,
            privateKey: string,
        ) => Uint8Array | Promise<Uint8Array>;
        importKey: (privateKey: string) => string | Promise<string>;
        importKeyTransient: (privateKey: string) => string | Promise<string>;
        getClientKey: () => Uint8Array;
    };
    "supervisor:bridge/database": {
        get: (
            duration: number,
            key: string,
            debugKey: string,
        ) => Uint8Array | null | Promise<Uint8Array | null>;
        set: (duration: number, key: string, value: Uint8Array) => void;
        remove: (duration: number, key: string) => void;
    };
    "supervisor:bridge/prompt": {
        requestPrompt: () => void;
    };
}

/// supervisor:callstack host functions. Write is defined in WIT for PR2 tracers;
/// this PR only binds the read interface, and only to host:client.
export interface CallstackImports {
    "supervisor:callstack/read": {
        serviceStack: () => string[];
        reset: () => void;
    };
}

// This is the interface linked to the host plugin
export interface HostInterface {
    bridge: BridgeImports;
    callstack: CallstackImports;

    // Proxy entry points used by buildInterfaceProxy. Not exposed to plugins
    //   directly; reachable only through closures the proxy installs.
    syncCall: (args: QualifiedFunctionCallArgs) => any;
    syncCallResource: (args: QualifiedResourceCallArgs) => any;
    syncCallDyn: (args: QualifiedDynCallArgs) => any;
}
