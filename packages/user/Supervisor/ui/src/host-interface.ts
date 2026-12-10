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

type MaybeAsync<T> = T | Promise<T>;

/// Imports exposed to privileged plugins. Under JSPI, the functions that fetch
/// or call back into a plugin return a promise the caller suspends on.
export interface BridgeImports {
    "supervisor:bridge/intf": {
        sendRequest: (
            req: HttpRequest,
            withCredentials?: boolean,
        ) => MaybeAsync<HttpResponse>;
        getRootDomain: () => string;
        sign: (msg: Uint8Array, publicKey: string) => MaybeAsync<Uint8Array>;
        signExplicit: (
            msg: Uint8Array,
            privateKey: string,
        ) => MaybeAsync<Uint8Array>;
        importKey: (privateKey: string) => MaybeAsync<string>;
        importKeyTransient: (privateKey: string) => MaybeAsync<string>;
        getClientKey: () => Uint8Array;
    };
    "supervisor:bridge/database": {
        get: (
            duration: number,
            key: string,
            debugKey: string,
        ) => Uint8Array | null;
        set: (duration: number, key: string, value: Uint8Array) => void;
        remove: (duration: number, key: string) => void;
    };
    "supervisor:bridge/prompt": {
        requestPrompt: () => void;
    };
}

/// supervisor:callstack host functions. Read is bound only to host:client;
/// write only to Supervisor-generated tracer wrappers.
export interface CallstackImports {
    "supervisor:callstack/read": {
        serviceStack: () => string[];
        reset: () => void;
    };
    "supervisor:callstack/write": {
        push: (service: string) => void;
        pop: () => void;
    };
}

// This is the interface linked to the host plugin
export interface HostInterface {
    bridge: BridgeImports;
    callstack: CallstackImports;

    // Proxy entry points used by buildInterfaceProxy. Not exposed to plugins
    //   directly; reachable only through closures the proxy installs.
    call: (args: QualifiedFunctionCallArgs) => any;
    callResource: (args: QualifiedResourceCallArgs) => any;
    callDyn: (args: QualifiedDynCallArgs) => any;
}
