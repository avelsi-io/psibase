import { request } from "./api";

/// An Esplora-compatible HTTP API (`/blocks/tip/height`, `/tx/:txid`, …). What it returns is
/// advisory: the browser checks what it can, and the services verify every proof.
export type Esplora = (path: string, init?: RequestInit) => Promise<unknown>;

export const DEFAULT_SOURCES: Record<string, string> = {
    bitcoin: "https://blockstream.info/api",
    signet: "https://mempool.space/signet/api",
    regtest: "",
};

export const sourceStorageKey = (network: string) =>
    `btcbridge-bitcoin-source-${network}`;

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/// The normalized source URL, or an error message for the form.
export function checkSource(value: string): string {
    let url: URL;
    try {
        url = new URL(value.trim());
    } catch {
        throw Error("Enter the API's full URL, for example https://mempool.space/signet/api.");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname)))
        throw Error("Use HTTPS for remote Bitcoin sources (plain HTTP only on localhost).");
    return url.href.replace(/\/$/, "");
}

export function createEsplora(base: string): Esplora {
    return async (path, init) => {
        if (!base) throw Error("Set a Bitcoin data source for this network in Settings.");
        return request(`${base}${path}`, init);
    };
}

/// Errors an Esplora source gives for a transaction it does not know.
export const isNotFound = (e: unknown) =>
    /not found|no such mempool|no such transaction|404/i.test(
        e instanceof Error ? e.message : String(e),
    );
