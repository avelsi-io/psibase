import { HttpRequest } from "../host-interface";
import type { RawHttpResponse } from "./http-request";

export type HttpCacheTier = "config" | "tx-meta" | "tapos";

interface CacheRule {
    key: string;
    service: string;
    ttlMs: number;
    tier: HttpCacheTier;
    persist: boolean;
    isGraphql: boolean;
}

interface CacheEntry {
    service: string;
    tier: HttpCacheTier;
    expiresAt: number;
    status: number;
    headers: Array<[string, string]>;
    contentType: string;
    body: Uint8Array;
}

interface PersistedCacheEntry {
    service: string;
    tier: HttpCacheTier;
    expiresAt: number;
    status: number;
    headers: Array<[string, string]>;
    contentType: string;
    bodyBase64: string;
}

interface InvalidationFilter {
    services?: string[];
    tiers?: HttpCacheTier[];
    all?: boolean;
}

const STORAGE_KEY = "supervisor.httpCache.v1";
const CHANNEL_NAME = "supervisor.httpCache.v1";
const MAX_ENTRIES = 64;

const CONFIG_TTL_MS = 10 * 60 * 1000;
const BILLING_TTL_MS = 5 * 60 * 1000;
const TX_META_TTL_MS = 5 * 60 * 1000;
const PUBKEY_TTL_MS = 5 * 60 * 1000;
const TAPOS_TTL_MS = 8 * 1000;

const SYS_TID_RE = /^(?:query\s*)?\{\s*config\s*\{\s*sysTid\s*\}\s*\}$/;
const BILLING_CONFIG_RE =
    /^(?:query\s*)?\{\s*getBillingConfig\s*\{[^}]*\}\s*\}$/;
const INVITE_COST_RE = /^(?:query\s*)?\{\s*getInviteCost\s*\([^)]*\)\s*\}$/;
const ACCOUNTS_LOOKUP_RE =
    /^(?:query\s*)?\{\s*getAccounts?\s*\([^)]*\)\s*\{[^}]*\}\s*\}$/;
const AUTH_SIG_PUBKEY_RE =
    /^(?:query\s*)?\{\s*account\s*\([^)]*\)\s*\{\s*pubkey\s*\}\s*\}$/;

const memoryCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<RawHttpResponse>>();
let invalidationGeneration = 0;
let storageHydrated = false;
let channel: BroadcastChannel | null | undefined;

const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

function cloneRawResponse(raw: RawHttpResponse): RawHttpResponse {
    return {
        status: raw.status,
        headers: raw.headers.map(([k, v]) => [k, v]),
        contentType: raw.contentType,
        body: raw.body.slice(),
    };
}

function ensureChannel(): BroadcastChannel | null {
    if (channel !== undefined) return channel;
    if (typeof BroadcastChannel !== "function") {
        channel = null;
        return null;
    }
    try {
        const bc = new BroadcastChannel(CHANNEL_NAME);
        bc.onmessage = (event: MessageEvent<InvalidationFilter>) => {
            if (event.data && typeof event.data === "object") {
                applyInvalidation(event.data, false);
            }
        };
        channel = bc;
    } catch {
        channel = null;
    }
    return channel;
}

function hydrateFromStorage(): void {
    if (storageHydrated) return;
    storageHydrated = true;
    ensureChannel();
    try {
        const raw = window.sessionStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as Record<string, PersistedCacheEntry>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return;
        }
        const now = Date.now();
        for (const [key, entry] of Object.entries(parsed)) {
            if (
                !entry ||
                typeof entry.expiresAt !== "number" ||
                entry.expiresAt <= now ||
                typeof entry.bodyBase64 !== "string" ||
                typeof entry.service !== "string"
            ) {
                continue;
            }
            memoryCache.set(key, {
                service: entry.service,
                tier: entry.tier,
                expiresAt: entry.expiresAt,
                status: entry.status,
                headers: Array.isArray(entry.headers)
                    ? entry.headers.map(([k, v]) => [String(k), String(v)])
                    : [],
                contentType: String(entry.contentType ?? ""),
                body: base64ToBytes(entry.bodyBase64),
            });
        }
    } catch {
        // Storage unavailable or malformed; fall back to in-memory cache only.
    }
}

function persistToStorage(): void {
    try {
        const now = Date.now();
        const out: Record<string, PersistedCacheEntry> = {};
        let count = 0;
        for (const [key, entry] of memoryCache.entries()) {
            if (entry.tier === "tapos" || entry.expiresAt <= now) continue;
            out[key] = {
                service: entry.service,
                tier: entry.tier,
                expiresAt: entry.expiresAt,
                status: entry.status,
                headers: entry.headers,
                contentType: entry.contentType,
                bodyBase64: bytesToBase64(entry.body),
            };
            count++;
        }
        if (count === 0) {
            window.sessionStorage.removeItem(STORAGE_KEY);
        } else {
            window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(out));
        }
    } catch {
        // Storage unavailable or quota exceeded; optimization only.
    }
}

function extractBodyText(req: HttpRequest): string | undefined {
    if (!req.body) return undefined;
    const val = req.body.val;
    if (typeof val === "string") return val;
    if (val instanceof Uint8Array) {
        return textDecoder.decode(val);
    }
    return undefined;
}

function normalizeGraphqlQuery(
    bodyText: string | undefined,
    contentType: string,
): string | undefined {
    if (!bodyText) return undefined;
    let query = bodyText;
    if (contentType.includes("application/json")) {
        try {
            const parsed = JSON.parse(bodyText) as {
                query?: unknown;
                variables?: unknown;
            };
            if (
                typeof parsed?.query !== "string" ||
                (parsed.variables !== undefined && parsed.variables !== null)
            ) {
                return undefined;
            }
            query = parsed.query;
        } catch {
            return undefined;
        }
    }
    return query.replace(/\s+/g, " ").trim();
}

function getRequestContentType(req: HttpRequest): string {
    const found = req.headers.find(
        ({ key }) => key.toLowerCase() === "content-type",
    );
    return found ? found.value.toLowerCase() : "";
}

function serviceFromUrl(url: URL): string | undefined {
    try {
        const selfUrl = new URL(window.location.href);
        const selfParts = selfUrl.hostname.split(".");
        const urlParts = url.hostname.split(".");
        if (selfParts.length < 2 || urlParts.length < 2) {
            return undefined;
        }
        const selfRoot = `${selfParts.slice(1).join(".")}${selfUrl.port ? ":" + selfUrl.port : ""}`;
        const urlRoot = `${urlParts.slice(1).join(".")}${url.port ? ":" + url.port : ""}`;
        return urlRoot === selfRoot ? urlParts[0] : undefined;
    } catch {
        return undefined;
    }
}

export function matchHttpCacheRule(
    req: HttpRequest,
    uri: string,
    withCredentials: boolean,
): CacheRule | undefined {
    // host:http attaches Authorization: Bearer <query_token> to every logged-in
    // request, including public chain/config queries. All allowlisted rules below
    // are either chain-global or explicitly parameterized in the query text.
    if (withCredentials) {
        return undefined;
    }

    let url: URL;
    try {
        url = new URL(uri, window.location.href);
    } catch {
        return undefined;
    }

    const service = serviceFromUrl(url);
    if (!service) return undefined;

    const method = req.method.toString().toUpperCase();

    if (
        method === "GET" &&
        service === "transact" &&
        url.pathname === "/common/tapos/head" &&
        url.search === ""
    ) {
        return {
            key: "transact:tapos:head",
            service: "transact",
            ttlMs: TAPOS_TTL_MS,
            tier: "tapos",
            persist: false,
            isGraphql: false,
        };
    }

    if (method !== "POST" || url.pathname !== "/graphql" || url.search !== "") {
        return undefined;
    }

    const normalized = normalizeGraphqlQuery(
        extractBodyText(req),
        getRequestContentType(req),
    );
    if (!normalized) return undefined;

    if (service === "tokens" && SYS_TID_RE.test(normalized)) {
        return {
            key: "tokens:sysTid",
            service: "tokens",
            ttlMs: CONFIG_TTL_MS,
            tier: "config",
            persist: true,
            isGraphql: true,
        };
    }

    if (service === "vserver" && BILLING_CONFIG_RE.test(normalized)) {
        return {
            key: `vserver:billingConfig:${normalized}`,
            service: "vserver",
            ttlMs: BILLING_TTL_MS,
            tier: "config",
            persist: true,
            isGraphql: true,
        };
    }

    if (service === "invite" && INVITE_COST_RE.test(normalized)) {
        return {
            key: `invite:cost:${normalized}`,
            service: "invite",
            ttlMs: TX_META_TTL_MS,
            tier: "tx-meta",
            persist: true,
            isGraphql: true,
        };
    }

    if (service === "accounts" && ACCOUNTS_LOOKUP_RE.test(normalized)) {
        return {
            key: `accounts:lookup:${normalized}`,
            service: "accounts",
            ttlMs: TX_META_TTL_MS,
            tier: "tx-meta",
            persist: true,
            isGraphql: true,
        };
    }

    if (service === "auth-sig" && AUTH_SIG_PUBKEY_RE.test(normalized)) {
        return {
            key: `auth-sig:pubkey:${normalized}`,
            service: "auth-sig",
            ttlMs: PUBKEY_TTL_MS,
            tier: "tx-meta",
            persist: true,
            isGraphql: true,
        };
    }

    return undefined;
}

function isCacheableResponse(rule: CacheRule, raw: RawHttpResponse): boolean {
    if (raw.status !== 200 || raw.body.byteLength === 0) {
        return false;
    }
    if (!rule.isGraphql) {
        return true;
    }
    try {
        const parsed = JSON.parse(textDecoder.decode(raw.body)) as {
            data?: unknown;
            errors?: unknown[];
        };
        return (
            parsed !== null &&
            typeof parsed === "object" &&
            parsed.data !== undefined &&
            (!Array.isArray(parsed.errors) || parsed.errors.length === 0)
        );
    } catch {
        return false;
    }
}

function storeEntry(rule: CacheRule, raw: RawHttpResponse): void {
    const cloned = cloneRawResponse(raw);
    memoryCache.delete(rule.key);
    memoryCache.set(rule.key, {
        service: rule.service,
        tier: rule.tier,
        expiresAt: Date.now() + rule.ttlMs,
        status: cloned.status,
        headers: cloned.headers,
        contentType: cloned.contentType,
        body: cloned.body,
    });
    while (memoryCache.size > MAX_ENTRIES) {
        const oldest = memoryCache.keys().next().value;
        if (oldest === undefined) break;
        memoryCache.delete(oldest);
    }
    if (rule.persist) {
        persistToStorage();
    }
}

export async function cachedHttpRequest(
    req: HttpRequest,
    uri: string,
    withCredentials: boolean,
    execute: () => Promise<RawHttpResponse>,
): Promise<RawHttpResponse> {
    hydrateFromStorage();

    const rule = matchHttpCacheRule(req, uri, withCredentials);
    if (!rule) {
        const raw = await execute();
        inspectPushTransactionResponse(req, uri, raw);
        return raw;
    }

    const now = Date.now();
    const cached = memoryCache.get(rule.key);
    if (cached) {
        if (cached.expiresAt > now) {
            return cloneRawResponse(cached);
        }
        memoryCache.delete(rule.key);
    }

    const pending = inFlight.get(rule.key);
    if (pending) {
        return cloneRawResponse(await pending);
    }

    const gen = invalidationGeneration;
    const promise = execute().then((raw) => {
        if (invalidationGeneration === gen && isCacheableResponse(rule, raw)) {
            storeEntry(rule, raw);
        }
        return raw;
    });

    inFlight.set(rule.key, promise);
    try {
        return cloneRawResponse(await promise);
    } finally {
        if (inFlight.get(rule.key) === promise) {
            inFlight.delete(rule.key);
        }
    }
}

function inspectPushTransactionResponse(
    req: HttpRequest,
    uri: string,
    raw: RawHttpResponse,
): void {
    if (req.method.toString().toUpperCase() !== "POST") return;
    let url: URL;
    try {
        url = new URL(uri, window.location.href);
    } catch {
        return;
    }
    if (
        serviceFromUrl(url) !== "transact" ||
        url.pathname !== "/push_transaction"
    ) {
        return;
    }
    if (raw.status !== 200) {
        invalidateHttpCache({ all: true });
        return;
    }
    try {
        const trace = JSON.parse(textDecoder.decode(raw.body)) as {
            error?: unknown;
        };
        if (trace?.error) {
            invalidateHttpCache({ all: true });
        }
    } catch {
        invalidateHttpCache({ all: true });
    }
}

function applyInvalidation(
    filter: InvalidationFilter,
    broadcast: boolean,
): void {
    hydrateFromStorage();
    invalidationGeneration++;
    let changed = false;
    if (filter.all) {
        if (memoryCache.size > 0) {
            memoryCache.clear();
            changed = true;
        }
        inFlight.clear();
    } else {
        const services = filter.services ? new Set(filter.services) : undefined;
        const tiers = filter.tiers ? new Set(filter.tiers) : undefined;
        for (const [key, entry] of memoryCache.entries()) {
            if (
                (services && services.has(entry.service)) ||
                (tiers && tiers.has(entry.tier))
            ) {
                memoryCache.delete(key);
                changed = true;
            }
        }
        if (services || tiers) {
            // Drop in-flight fetches for invalidated keys so they don't repopulate stale data.
            for (const key of inFlight.keys()) {
                const svc = key.split(":")[0];
                if (
                    (services && services.has(svc)) ||
                    (tiers &&
                        ((tiers.has("tapos") && key === "transact:tapos:head") ||
                            tiers.has("tx-meta") ||
                            tiers.has("config")))
                ) {
                    inFlight.delete(key);
                }
            }
        }
    }

    if (changed || filter.all) {
        persistToStorage();
    }

    if (broadcast) {
        try {
            ensureChannel()?.postMessage(filter);
        } catch {
            // BroadcastChannel unavailable.
        }
    }
}

export function invalidateHttpCache(filter: InvalidationFilter): void {
    applyInvalidation(filter, true);
}

export function resetHttpCacheForTest(): void {
    memoryCache.clear();
    inFlight.clear();
    invalidationGeneration = 0;
    storageHydrated = false;
    if (channel) {
        channel.close();
    }
    channel = undefined;
}
