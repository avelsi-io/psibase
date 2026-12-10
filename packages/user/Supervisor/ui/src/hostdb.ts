import { siblingUrl } from "@psibase/common-lib";

import { HttpRequest, HttpResponse } from "./host-interface";
import { RecoverableErrorPayload } from "./plugin/errors";

const DURATIONS = ["persistent", "session"] as const;
type Duration = (typeof DURATIONS)[number];

interface BatchOp {
    duration: Duration;
    key: string;
    // Base64 ciphertext to store, null to delete, omitted to only check `expected`.
    value?: string | null;
    // SHA-256 hex of the ciphertext from GET, or null when that GET was absent.
    // Omitted when this call has not read the key.
    expected?: string | null;
}

const FLUSH_ATTEMPTS = 4;
const FLUSH_RETRY_BASE_MS = 100;

async function postBatch(body: string): Promise<void> {
    const init: RequestInit = {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body,
    };
    const url = siblingUrl(null, "hostdb", "/kv/batch");
    for (let attempt = 0; attempt < FLUSH_ATTEMPTS; attempt++) {
        let res: Response;
        try {
            res = await fetch(url, init);
        } catch (e) {
            if (attempt + 1 >= FLUSH_ATTEMPTS) {
                throw e;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, FLUSH_RETRY_BASE_MS * 2 ** attempt);
            });
            continue;
        }
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return;
    }
}

const HOSTDB_COOKIE_LOCK = "hostdb-device";
const HOSTDB_COOKIES_READY_KEY = "supervisor.hostdb.cookiesReady";
const HOSTDB_WRITE_CHANNEL = "hostdb-writes";
const RECENT_READ_TTL_MS = 120_000;

let pendingDeviceRefresh: Promise<void> | undefined;

function readSessionReady(): boolean {
    try {
        return window.sessionStorage.getItem(HOSTDB_COOKIES_READY_KEY) === "1";
    } catch {
        return false;
    }
}

function writeSessionReady(ready: boolean): void {
    try {
        if (ready) {
            window.sessionStorage.setItem(HOSTDB_COOKIES_READY_KEY, "1");
        } else {
            window.sessionStorage.removeItem(HOSTDB_COOKIES_READY_KEY);
        }
    } catch {
        // Storage may be unavailable; fall back to blocking startup.
    }
}

function postHostDbDevice(): Promise<void> {
    if (pendingDeviceRefresh) {
        return pendingDeviceRefresh;
    }
    const refresh: Promise<void> = (async () => {
        try {
            await navigator.locks.request(HOSTDB_COOKIE_LOCK, async () => {
                const url = siblingUrl(null, "hostdb", "/kv/device");
                const res = await fetch(url, {
                    method: "POST",
                    credentials: "include",
                });
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                writeSessionReady(true);
            });
        } catch (err) {
            writeSessionReady(false);
            throw err;
        } finally {
            pendingDeviceRefresh = undefined;
        }
    })();
    pendingDeviceRefresh = refresh;
    return refresh;
}

// Holds one exclusive lock across supervisor tabs until a credentialed
//   POST /kv/device finishes. That request is the only one that mints the device.
// Once this tab session has already minted both device and session cookies,
//   subsequent page loads refresh them in the background instead of blocking
//   supervisor startup on a full network round trip.
export async function loadHostDbCookies(): Promise<void> {
    if (readSessionReady()) {
        postHostDbDevice().catch(() => {});
        return;
    }
    await postHostDbDevice();
}

function openWriteChannel(onInvalidate: () => void): BroadcastChannel | null {
    if (typeof BroadcastChannel === "undefined") {
        return null;
    }
    try {
        const channel = new BroadcastChannel(HOSTDB_WRITE_CHANNEL);
        channel.addEventListener("message", onInvalidate);
        return channel;
    } catch {
        return null;
    }
}

function storagePath(duration: Duration, key: string): string {
    return `${duration}/${key}`;
}

function parseStoragePath(path: string): { duration: Duration; key: string } {
    const separator = path.indexOf("/");
    return {
        duration: path.slice(0, separator) as Duration,
        key: path.slice(separator + 1),
    };
}

function durationName(duration: number): Duration {
    const name = DURATIONS[duration];
    if (name === undefined) {
        throw hostDbError(`Invalid storage duration: ${duration}`);
    }
    return name;
}

function hostDbError(message: string): RecoverableErrorPayload {
    return {
        code: 0,
        producer: { service: "host", plugin: "db" },
        message,
    };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

// The `supervisor:bridge/database` store for one entry point, backed by the
//   `hostdb` service. Reads are cached; writes update the cache and are queued
//   until `flush`. Each read remembers the server ciphertext. A write for a
//   key that was read sends the SHA-256 of that ciphertext (or null when the
//   read was absent). A read with no write sends that expectation and no
//   `value`. The queue keeps the last op for each (duration, key).
interface CachedRead {
    value: Uint8Array | null;
    fetchedAt: number;
}

interface HostDbShared {
    recentReads: Map<string, CachedRead>;
    inflightPrefetches: Map<string, Promise<void>>;
    writeChannel: BroadcastChannel | null;
    writeGeneration: number;
}

export class ReadOnlyMutationError extends Error {
    constructor(op: string) {
        super(`host:db ${op} not allowed in read-only concurrent entry`);
        this.name = "ReadOnlyMutationError";
    }
}

export class HostDb {
    private cache = new Map<string, Uint8Array | null>();

    private observed = new Map<string, Uint8Array | null>();

    private queue = new Map<string, BatchOp>();

    // Fresh reads fetched asynchronously in parallel for the current entry.
    // Entries only enter `cache` and `observed` if `get()` actually reads them,
    // so unused prefetches never affect `flush()` expectations.
    private prefetched = new Map<string, Uint8Array | null>();

    private shared: HostDbShared;

    private readonly readOnly: boolean;

    private trackers = new Set<Set<string>>();

    constructor(shared?: HostDbShared, readOnly = false) {
        this.readOnly = readOnly;
        if (shared) {
            this.shared = shared;
        } else {
            const state: HostDbShared = {
                recentReads: new Map(),
                inflightPrefetches: new Map(),
                writeChannel: null,
                writeGeneration: 0,
            };
            state.writeChannel = openWriteChannel(() => {
                state.writeGeneration++;
                state.recentReads.clear();
                state.inflightPrefetches.clear();
            });
            this.shared = state;
        }
    }

    // Creates an isolated per-entry read-only HostDb sharing the cross-entry
    // burst read cache and in-flight prefetch deduplication table.
    forkReadOnly(): HostDb {
        return new HostDb(this.shared, true);
    }

    private clearEntry(): void {
        this.cache.clear();
        this.observed.clear();
        this.queue.clear();
        this.prefetched.clear();
    }

    // Drops all in-memory read caches (including cross-entry burst cache) and
    // any queued writes not yet flushed.
    clear(): void {
        this.shared.writeGeneration++;
        this.clearEntry();
        this.shared.recentReads.clear();
        this.shared.inflightPrefetches.clear();
    }

    private getRecentRead(path: string): Uint8Array | null | undefined {
        const entry = this.shared.recentReads.get(path);
        if (!entry) return undefined;
        if (Date.now() - entry.fetchedAt > RECENT_READ_TTL_MS) {
            this.shared.recentReads.delete(path);
            return undefined;
        }
        return entry.value === null ? null : entry.value.slice();
    }

    private rememberRead(path: string, value: Uint8Array | null): void {
        this.shared.recentReads.set(path, {
            value: value === null ? null : value.slice(),
            fetchedAt: Date.now(),
        });
    }

    private notifyCrossTabWrite(): void {
        try {
            this.shared.writeChannel?.postMessage({ type: "write" });
        } catch {
            // Best-effort cross-tab invalidation.
        }
    }

    hasQueuedWrites(): boolean {
        return this.queue.size > 0;
    }

    // Runs `fn` and returns every storage path read through `get()` during it.
    trackReads<T>(fn: () => T): { result: T; paths: Set<string> } {
        const paths = new Set<string>();
        this.trackers.add(paths);
        try {
            return { result: fn(), paths };
        } finally {
            this.trackers.delete(paths);
        }
    }

    // Async variant of `trackReads` for JSPI calls that suspend across `fetch`.
    async trackReadsAsync<T>(
        fn: () => Promise<T>,
    ): Promise<{ result: T; paths: Set<string> }> {
        const paths = new Set<string>();
        this.trackers.add(paths);
        try {
            return { result: await fn(), paths };
        } finally {
            this.trackers.delete(paths);
        }
    }

    // Returns the fresh value for `path` if it was prefetched, read in this
    // entry, or cached in the current read burst; otherwise `undefined`.
    peek(path: string): Uint8Array | null | undefined {
        if (this.observed.has(path)) {
            return this.observed.get(path);
        }
        if (this.prefetched.has(path)) {
            return this.prefetched.get(path);
        }
        return this.getRecentRead(path);
    }

    // Fetches a set of known storage paths in parallel using async fetch so
    // subsequent synchronous `get()` calls in this entry avoid sequential XHRs.
    // Paths already warm in `recentReads` are served without a network call.
    // Any non-200/404 response or network error is ignored so sync `get()`
    // handles errors identically.
    async prefetch(paths: Iterable<string>): Promise<void> {
        const pending: Promise<void>[] = [];
        const seen = new Set<string>();
        const gen = this.shared.writeGeneration;

        const fetchOne = async (path: string, allowReauth: boolean) => {
            try {
                const res = await fetch(
                    siblingUrl(null, "hostdb", `/kv/${path}`),
                    {
                        method: "GET",
                        credentials: "include",
                        headers: { Accept: "application/octet-stream" },
                    },
                );
                if (this.shared.writeGeneration !== gen) return;
                if (res.status === 200) {
                    const bytes = new Uint8Array(await res.arrayBuffer());
                    if (this.shared.writeGeneration !== gen) return;
                    this.prefetched.set(path, bytes);
                    this.rememberRead(path, bytes);
                } else if (res.status === 404) {
                    this.prefetched.set(path, null);
                    this.rememberRead(path, null);
                } else if (res.status === 401 && allowReauth) {
                    writeSessionReady(false);
                    await postHostDbDevice();
                    if (this.shared.writeGeneration !== gen) return;
                    await fetchOne(path, false);
                }
            } catch {
                // Fall back to `get()`.
            }
        };

        for (const path of paths) {
            if (seen.has(path)) continue;
            seen.add(path);
            if (this.cache.has(path) || this.prefetched.has(path)) continue;
            const recent = this.getRecentRead(path);
            if (recent !== undefined) {
                this.prefetched.set(path, recent);
                continue;
            }
            const existing = this.shared.inflightPrefetches.get(path);
            if (existing) {
                pending.push(existing);
                continue;
            }
            const req = fetchOne(path, true).finally(() => {
                if (this.shared.inflightPrefetches.get(path) === req) {
                    this.shared.inflightPrefetches.delete(path);
                }
            });
            this.shared.inflightPrefetches.set(path, req);
            pending.push(req);
        }
        if (pending.length === 0) return;

        await Promise.all(pending);
    }

    // Flushes queued writes, then drops per-entry caches even when flush fails.
    // Read-only entries keep `recentReads` warm for back-to-back calls; any
    // write (or failed flush) clears `recentReads` immediately.
    async flushAndClear(): Promise<void> {
        const hadWrites = this.queue.size > 0;
        let flushed = false;
        try {
            await this.flush();
            flushed = true;
        } finally {
            if (hadWrites || !flushed) {
                this.clear();
                if (hadWrites && flushed) {
                    this.notifyCrossTabWrite();
                }
            } else {
                this.clearEntry();
            }
        }
    }

    // Returns a Promise only when `send` does (JSPI); cache hits are always
    //   synchronous. Throws on any response other than a value or 404
    //   (absent). `debugKey` is the plaintext
    //   `{mode}:{service}:{identifier}:{key}`; it is named on a miss and is
    //   not sent to the node.
    get(
        duration: number,
        key: string,
        debugKey: string,
        send: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>,
    ): Uint8Array | null | Promise<Uint8Array | null> {
        const path = storagePath(durationName(duration), key);
        for (const tracker of this.trackers) {
            tracker.add(path);
        }
        const cached = this.cache.get(path);
        if (cached !== undefined) {
            return cached;
        }

        if (this.prefetched.has(path)) {
            const value = this.prefetched.get(path)!;
            this.prefetched.delete(path);
            if (value !== null) {
                this.observed.set(path, value.slice());
            } else {
                this.observed.set(path, null);
                console.info(`host:db missing key: ${debugKey}`);
            }
            this.cache.set(path, value);
            return value;
        }

        const recent = this.getRecentRead(path);
        if (recent !== undefined) {
            if (recent !== null) {
                this.observed.set(path, recent.slice());
            } else {
                this.observed.set(path, null);
                console.info(`host:db missing key: ${debugKey}`);
            }
            this.cache.set(path, recent);
            return recent;
        }

        const getReq: HttpRequest = {
            uri: siblingUrl(null, "hostdb", `/kv/${path}`),
            method: "GET",
            headers: [{ key: "Accept", value: "application/octet-stream" }],
        };
        const res = send(getReq);
        if (res instanceof Promise) {
            return res.then(async (r) => {
                if (r.status === 401) {
                    writeSessionReady(false);
                    try {
                        await postHostDbDevice();
                        const retried = await send(getReq);
                        return this.recordRead(path, debugKey, retried);
                    } catch {
                        return this.recordRead(path, debugKey, r);
                    }
                }
                return this.recordRead(path, debugKey, r);
            });
        }
        let syncRes = res;
        if (syncRes.status === 401) {
            writeSessionReady(false);
            const deviceRes = send({
                uri: siblingUrl(null, "hostdb", "/kv/device"),
                method: "POST",
                headers: [],
            });
            if (
                !(deviceRes instanceof Promise) &&
                deviceRes.status >= 200 &&
                deviceRes.status < 300
            ) {
                writeSessionReady(true);
                const retried = send(getReq);
                if (!(retried instanceof Promise)) {
                    syncRes = retried;
                }
            }
        }
        return this.recordRead(path, debugKey, syncRes);
    }

    private recordRead(
        path: string,
        debugKey: string,
        res: HttpResponse,
    ): Uint8Array | null {
        let value: Uint8Array | null;
        if (res.status === 200) {
            value = res.body ? (res.body.val as Uint8Array) : new Uint8Array();
            this.observed.set(path, value.slice());
            this.rememberRead(path, value);
        } else if (res.status === 404) {
            value = null;
            this.observed.set(path, null);
            this.rememberRead(path, null);
            console.info(`host:db missing key: ${debugKey}`);
        } else {
            throw hostDbError(`Read failed: HTTP ${res.status}`);
        }
        this.cache.set(path, value);
        return value;
    }

    set(duration: number, key: string, value: Uint8Array): void {
        if (this.readOnly) {
            throw new ReadOnlyMutationError("set");
        }
        const name = durationName(duration);
        const path = storagePath(name, key);
        this.prefetched.delete(path);
        this.shared.recentReads.delete(path);
        this.cache.set(path, value);
        this.enqueue({
            duration: name,
            key,
            value: value.toBase64({ alphabet: "base64" }),
        });
    }

    remove(duration: number, key: string): void {
        if (this.readOnly) {
            throw new ReadOnlyMutationError("remove");
        }
        const name = durationName(duration);
        const path = storagePath(name, key);
        this.prefetched.delete(path);
        this.shared.recentReads.delete(path);
        this.cache.set(path, null);
        this.enqueue({ duration: name, key, value: null });
    }

    // Sends queued writes, then a check for each read that was not written.
    // Sends nothing when no writes are queued. A rejected POST is retried with
    // increasing delay; throws after those attempts, or on a non-OK response.
    async flush(): Promise<void> {
        if (this.queue.size === 0) {
            return;
        }
        const written = new Set(this.queue.keys());
        const queued = [...this.queue.values()];
        this.queue.clear();
        const writes = await Promise.all(
            queued.map((op) => this.withExpected(op)),
        );
        const checks = await Promise.all(
            [...this.observed.entries()]
                .filter(([path]) => !written.has(path))
                .map(async ([path, observed]) => {
                    const { duration, key } = parseStoragePath(path);
                    return {
                        duration,
                        key,
                        expected: await this.expectation(observed),
                    };
                }),
        );
        const ops = [...writes, ...checks];
        await postBatch(JSON.stringify({ ops }));
    }

    // Last write for a (duration, key) replaces any earlier op this call.
    private enqueue(op: BatchOp): void {
        this.queue.set(storagePath(op.duration, op.key), op);
    }

    private async withExpected(op: BatchOp): Promise<BatchOp> {
        const observed = this.observed.get(storagePath(op.duration, op.key));
        if (observed === undefined) {
            return op;
        }
        return { ...op, expected: await this.expectation(observed) };
    }

    private async expectation(
        observed: Uint8Array | null,
    ): Promise<string | null> {
        return observed === null ? null : sha256Hex(observed);
    }
}
