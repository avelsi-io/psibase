import { postGraphQLGetJson, siblingUrl } from "@psibase/common-lib";

import { loadBasic } from "./component-loading";
import { DownloadFailed } from "./errors";

const WASM_FETCH_ATTEMPTS = 2;
const WASM_RETRY_DELAY_MS = 150;

export const wasmFromUrl = async (url: string): Promise<Uint8Array> => {
    let headers: [string, string][] = [];
    if (queryToken) {
        headers = [["Authorization", `Bearer ${queryToken}`]];
    }
    for (let attempt = 0; attempt < WASM_FETCH_ATTEMPTS; attempt++) {
        let res: Response;
        try {
            res = await fetch(url, { headers });
        } catch (err) {
            if (attempt + 1 >= WASM_FETCH_ATTEMPTS) {
                throw err;
            }
            await new Promise((resolve) =>
                setTimeout(resolve, WASM_RETRY_DELAY_MS * (attempt + 1)),
            );
            continue;
        }
        if (!res.ok) throw new DownloadFailed(url);
        return new Uint8Array(await res.arrayBuffer());
    }
    throw new DownloadFailed(url);
};

// Every plugin's wasm is requested once per page. A download started early
//   (see `prefetchWasm`) is handed to the plugin that later asks for it.
const wasmRequests = new Map<string, Promise<Uint8Array>>();

const trackWasmRequest = (
    url: string,
    request: Promise<Uint8Array>,
): Promise<Uint8Array> => {
    wasmRequests.set(url, request);
    request.catch(() => {
        if (wasmRequests.get(url) === request) {
            wasmRequests.delete(url);
        }
    });
    return request;
};

// Starts a download that is expected to be needed soon. A failure is ignored
//   here; whoever asks for the url retries it.
export const prefetchWasm = (url: string): void => {
    if (wasmRequests.has(url)) return;
    trackWasmRequest(url, wasmFromUrl(url));
};

// Like `wasmFromUrl`, but uses the download already started for `url`, if any.
export const wasmFromUrlOnce = (url: string): Promise<Uint8Array> => {
    const started = wasmRequests.get(url);
    if (started) {
        // The early request may have been sent before a query token was set.
        return started.catch(() => trackWasmRequest(url, wasmFromUrl(url)));
    }
    return trackWasmRequest(url, wasmFromUrl(url));
};

// Small non-sensitive hints kept between page loads so the next load can skip
//   a round trip. Storage may be unavailable; a hint is never required.
export const readHint = <T>(key: string): T | undefined => {
    try {
        const raw = window.localStorage.getItem(`supervisor.hint.${key}`);
        return raw ? (JSON.parse(raw) as T) : undefined;
    } catch {
        return undefined;
    }
};

export const writeHint = (key: string, value: unknown): void => {
    try {
        window.localStorage.setItem(
            `supervisor.hint.${key}`,
            JSON.stringify(value),
        );
    } catch {
        // Nothing to do: the hint is an optimization only.
    }
};

export const serviceFromOrigin = (callerOrigin: string): string | undefined => {
    const extractRootDomain = (origin: string): string => {
        const url = new URL(origin);
        const parts = url.hostname.split(".");
        parts.shift();
        return `${parts.join(".")}${url.port ? ":" + url.port : ""}`;
    };

    const callerRoot = extractRootDomain(callerOrigin);
    const myRoot = extractRootDomain(window.origin);

    return callerRoot === myRoot
        ? new URL(callerOrigin).hostname.split(".")[0]
        : undefined;
};

export interface OriginationData {
    app: string | undefined;
    origin: string;
}

export interface QualifiedOriginationData extends OriginationData {
    app: string;
}

export function assert(
    condition: unknown,
    errorMessage: string,
): asserts condition {
    if (!condition) throw new Error(errorMessage);
}

let modulePromise: Promise<any>;

export const parser = (): Promise<any> => {
    if (!modulePromise) {
        const url = siblingUrl(
            null,
            "supervisor",
            "/common/component_parser.wasm",
        );
        modulePromise = wasmFromUrl(url)
            .then((bytes) => loadBasic(bytes, "component-parser.js"))
            .then(({ exports }) => exports);
    }
    return modulePromise;
};

let queryToken: string | undefined;
export const setQueryToken = (token: string | undefined) =>
    (queryToken = token);

export let networkName: string | undefined;
const NETWORK_NAME_FRESH_MS = 60 * 60 * 1000;

interface NetworkNameHint {
    name: string;
    fetchedAt: number;
}

const fetchNetworkName = (): Promise<string> => {
    const url = siblingUrl(null, "branding", "/graphql");
    return postGraphQLGetJson<{ data?: { networkName?: string } }>(
        url,
        "query { networkName }",
    ).then((res) => {
        const name = res?.data?.networkName;
        if (typeof name === "string" && name) {
            writeHint("networkName", {
                name,
                fetchedAt: Date.now(),
            } satisfies NetworkNameHint);
            return name;
        }
        return "";
    });
};

// Every plugin call waits on the network name. It almost never changes, so the
//   name seen on the last load is used right away and only refreshed in the
//   background once it is older than NETWORK_NAME_FRESH_MS.
const getNetworkName = (): Promise<string> => {
    if (networkName) return Promise.resolve(networkName);

    const raw = readHint<string | NetworkNameHint>("networkName");
    const remembered =
        typeof raw === "string"
            ? { name: raw, fetchedAt: 0 }
            : raw && typeof raw.name === "string" && raw.name
              ? raw
              : undefined;
    if (remembered) {
        networkName = remembered.name;
        if (Date.now() - remembered.fetchedAt > NETWORK_NAME_FRESH_MS) {
            fetchNetworkName().catch(() => {});
        }
        return Promise.resolve(remembered.name);
    }
    return fetchNetworkName().then((name) => {
        networkName = name;
        return name;
    });
};
export const networkNamePromise: Promise<string> = getNetworkName();

// Where a plugin's wasm is served from.
export const pluginWasmUrl = (service: string, plugin: string): string => {
    // The homepage service is served from the configured network name's
    // subdomain. Fetching it via the "homepage" alias would redirect,
    // which breaks authenticated (preflighted) requests.
    const host = service === "homepage" && networkName ? networkName : service;
    return siblingUrl(null, host, `/${plugin}.wasm`);
};

export const isString = (value: any): value is string => {
    return typeof value === "string";
};

export const isEmbedded: boolean = (() => {
    try {
        return (
            window.top?.location.origin === siblingUrl(null, "supervisor", null)
        );
    } catch {
        return false;
    }
})();
