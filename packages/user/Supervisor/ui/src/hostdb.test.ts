import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HttpRequest, HttpResponse } from "./host-interface";
import { HostDb, loadHostDbCookies, sha256Hex } from "./hostdb";

const HEX_KEY = "a".repeat(64);
const PLAINTEXT_KEY = "non-trx:accounts:contacts:alice";

function hexKey(n: number): string {
    return n.toString(16).padStart(64, "0");
}

function bytesToBase64(bytes: Uint8Array): string {
    return bytes.toBase64({ alphabet: "base64" });
}

function makeValue(size: number): Uint8Array {
    return new Uint8Array(size).fill(0xab);
}

function httpNotFound(): HttpResponse {
    return { status: 404, headers: [], body: null };
}

function httpOkBytes(value: Uint8Array): HttpResponse {
    return {
        status: 200,
        headers: [],
        body: { tag: "bytes", val: value },
    };
}

describe("HostDb cache", () => {
    it("get after set hits cache without a network request", () => {
        const db = new HostDb();
        const value = makeValue(8);
        const send = vi.fn(() => httpNotFound());

        db.set(0, HEX_KEY, value);
        expect(db.get(0, HEX_KEY, PLAINTEXT_KEY, send)).toBe(value);
        expect(send).not.toHaveBeenCalled();
    });

    it("get resolves through an async send and caches the value", async () => {
        const db = new HostDb();
        const stored = makeValue(8);
        const send = vi.fn(async () => httpOkBytes(stored));

        await expect(db.get(0, HEX_KEY, PLAINTEXT_KEY, send)).resolves.toBe(
            stored,
        );
        expect(db.get(0, HEX_KEY, PLAINTEXT_KEY, send)).toBe(stored);
        expect(send).toHaveBeenCalledTimes(1);
    });
});

describe("HostDb flush", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn(async () => ({ ok: true }));
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("retries a rejected POST with increasing delay and then succeeds", async () => {
        vi.useFakeTimers();
        fetchMock
            .mockRejectedValueOnce(new Error("network error"))
            .mockRejectedValueOnce(new Error("network error"))
            .mockResolvedValueOnce({ ok: true });
        const db = new HostDb();
        db.set(0, HEX_KEY, makeValue(8));

        const flush = db.flush();
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(100);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(199);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1);
        await flush;

        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("flushAndClear clears caches when flush fails", async () => {
        vi.useFakeTimers();
        fetchMock.mockRejectedValue(new Error("network error"));
        const db = new HostDb();
        const value = makeValue(8);
        const send = vi.fn(() => httpNotFound());

        db.set(0, HEX_KEY, value);
        const assertion = expect(db.flushAndClear()).rejects.toThrow(
            "network error",
        );
        await vi.runAllTimersAsync();
        await assertion;

        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(db.get(0, HEX_KEY, PLAINTEXT_KEY, send)).toBeNull();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("sends one batch op when the same key is written more than once", async () => {
        const db = new HostDb();
        const other = hexKey(2);
        const last = makeValue(3);
        const otherValue = makeValue(4);
        const sessionValue = makeValue(5);
        db.set(0, HEX_KEY, makeValue(1));
        db.set(0, HEX_KEY, makeValue(2));
        db.remove(0, HEX_KEY);
        db.set(0, HEX_KEY, last);
        db.set(0, other, otherValue);
        db.set(1, HEX_KEY, sessionValue);

        await db.flush();

        const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
        expect(body.ops).toEqual([
            {
                duration: "persistent",
                key: HEX_KEY,
                value: bytesToBase64(last),
            },
            {
                duration: "persistent",
                key: other,
                value: bytesToBase64(otherValue),
            },
            {
                duration: "session",
                key: HEX_KEY,
                value: bytesToBase64(sessionValue),
            },
        ]);
    });

    it("sends the SHA-256 of the GET ciphertext with the put", async () => {
        const db = new HostDb();
        const stored = makeValue(8);
        const written = makeValue(4);
        const send = vi.fn(() => httpOkBytes(stored));

        db.get(0, HEX_KEY, PLAINTEXT_KEY, send);
        db.set(0, HEX_KEY, makeValue(1));
        db.set(0, HEX_KEY, written);
        const expectedHash = await sha256Hex(stored);

        await db.flush();

        const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
        expect(body.ops).toEqual([
            {
                duration: "persistent",
                key: HEX_KEY,
                value: bytesToBase64(written),
                expected: expectedHash,
            },
        ]);
    });
});

describe("HostDb prefetch", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        window.location.href = "http://supervisor.psibase.localhost:8080/";
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("serves prefetched 200 and 404 values without sync XHR and preserves expected hashes", async () => {
        const key1 = hexKey(1);
        const key2 = hexKey(2);
        const keyUnused = hexKey(3);
        const bytes1 = makeValue(6);

        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith(`/kv/persistent/${key1}`)) {
                return {
                    status: 200,
                    arrayBuffer: async () => bytes1.slice().buffer,
                };
            }
            if (url.endsWith(`/kv/session/${key2}`)) {
                return { status: 404 };
            }
            if (url.endsWith(`/kv/persistent/${keyUnused}`)) {
                return {
                    status: 200,
                    arrayBuffer: async () => makeValue(4).buffer,
                };
            }
            if (url.endsWith("/kv/batch")) {
                return { ok: true, status: 204 };
            }
            throw new Error(`Unexpected url: ${url}`);
        });

        const db = new HostDb();
        await db.prefetch([
            `persistent/${key1}`,
            `session/${key2}`,
            `persistent/${keyUnused}`,
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(3);

        const send = vi.fn(() => httpNotFound());
        const { result: val1, paths } = db.trackReads(() => {
            const a = db.get(0, key1, "k1", send);
            const b = db.get(1, key2, "k2", send);
            return [a, b] as const;
        });

        expect(val1[0]).toEqual(bytes1);
        expect(val1[1]).toBeNull();
        expect(send).not.toHaveBeenCalled();
        expect(paths).toEqual(
            new Set([`persistent/${key1}`, `session/${key2}`]),
        );

        // Write key1 and flush: unused prefetched key must NOT appear in batch ops.
        const updated = makeValue(2);
        db.set(0, key1, updated);
        await db.flush();

        const batchCall = fetchMock.mock.calls.find(([url]) =>
            String(url).endsWith("/kv/batch"),
        );
        expect(batchCall).toBeDefined();
        const body = JSON.parse(batchCall![1].body as string);
        expect(body.ops).toEqual([
            {
                duration: "persistent",
                key: key1,
                value: bytesToBase64(updated),
                expected: await sha256Hex(bytes1),
            },
            {
                duration: "session",
                key: key2,
                expected: null,
            },
        ]);
    });

    it("falls back to sync XHR when prefetch fails or gets non-200/404 status", async () => {
        const key1 = hexKey(10);
        const key2 = hexKey(11);
        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith(`/kv/persistent/${key1}`)) {
                return { status: 500 };
            }
            throw new Error("offline");
        });

        const db = new HostDb();
        await db.prefetch([`persistent/${key1}`, `persistent/${key2}`]);

        const fallback = makeValue(5);
        const send = vi.fn(() => httpOkBytes(fallback));
        expect(db.get(0, key1, "k1", send)).toEqual(fallback);
        expect(db.get(0, key2, "k2", send)).toEqual(fallback);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it("reuses recent reads across back-to-back read-only entries until TTL expires or a write occurs", async () => {
        vi.useFakeTimers();
        const key1 = hexKey(20);
        const v1 = makeValue(4);
        const v2 = makeValue(7);
        let current = v1;

        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith(`/kv/persistent/${key1}`)) {
                return {
                    status: 200,
                    arrayBuffer: async () => current.slice().buffer,
                };
            }
            if (url.endsWith("/kv/batch")) {
                return { ok: true, status: 204 };
            }
            throw new Error(`Unexpected url: ${url}`);
        });

        const db = new HostDb();
        const send = vi.fn(() => httpNotFound());

        // Entry 1: fetches from server, read-only flushAndClear keeps recentReads warm.
        await db.prefetch([`persistent/${key1}`]);
        expect(db.get(0, key1, "k1", send)).toEqual(v1);
        await db.flushAndClear();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Entry 2 (within TTL): served from recentReads with zero network calls.
        current = v2;
        await db.prefetch([`persistent/${key1}`]);
        expect(db.get(0, key1, "k1", send)).toEqual(v1);
        await db.flushAndClear();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();

        // Entry 3 (after 120s TTL): refetches fresh value from server.
        vi.advanceTimersByTime(120_001);
        await db.prefetch([`persistent/${key1}`]);
        expect(db.get(0, key1, "k1", send)).toEqual(v2);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // A write clears recentReads so the next entry refetches immediately.
        db.set(0, key1, makeValue(2));
        await db.flushAndClear();
        await db.prefetch([`persistent/${key1}`]);
        expect(fetchMock).toHaveBeenCalledTimes(4); // 2 GETs + 1 batch + 1 fresh GET

        vi.useRealTimers();
    });

    it("invalidates recentReads across tabs via BroadcastChannel on write", async () => {
        const listeners: Array<() => void> = [];
        class FakeBroadcastChannel {
            addEventListener(_type: string, fn: () => void) {
                listeners.push(fn);
            }
            postMessage() {
                for (const fn of listeners) fn();
            }
        }
        vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

        const key1 = hexKey(21);
        const bytes = makeValue(4);
        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith(`/kv/persistent/${key1}`)) {
                return {
                    status: 200,
                    arrayBuffer: async () => bytes.slice().buffer,
                };
            }
            return { ok: true, status: 204 };
        });

        const tab1 = new HostDb();
        const tab2 = new HostDb();
        const send = vi.fn(() => httpNotFound());

        await tab1.prefetch([`persistent/${key1}`]);
        expect(tab1.get(0, key1, "k1", send)).toEqual(bytes);
        await tab1.flushAndClear();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Another tab writes -> broadcasts invalidation -> tab1 refetches next time.
        tab2.set(0, key1, makeValue(2));
        await tab2.flushAndClear();

        await tab1.prefetch([`persistent/${key1}`]);
        expect(fetchMock).toHaveBeenCalledTimes(3); // initial GET + tab2 batch + tab1 fresh GET
    });

    it("recovers from 401 in both async prefetch and sync get by re-minting via POST /kv/device", async () => {
        const key1 = hexKey(22);
        const key2 = hexKey(23);
        const bytes = makeValue(5);

        vi.stubGlobal("navigator", {
            locks: {
                request: async (_name: string, cb: () => Promise<void>) => cb(),
            },
        });

        let authed = false;
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url.endsWith("/kv/device") && init?.method === "POST") {
                authed = true;
                return { ok: true, status: 204 };
            }
            if (!authed) return { status: 401 };
            return {
                status: 200,
                arrayBuffer: async () => bytes.slice().buffer,
            };
        });

        const db = new HostDb();
        await db.prefetch([`persistent/${key1}`]);
        const send = vi.fn(() => httpNotFound());
        expect(db.get(0, key1, "k1", send)).toEqual(bytes);
        expect(send).not.toHaveBeenCalled();

        // Sync get also recovers from 401 via POST /kv/device.
        let syncAuthed = false;
        const syncSend = vi.fn((req: HttpRequest): HttpResponse => {
            if (req.method === "POST" && req.uri.endsWith("/kv/device")) {
                syncAuthed = true;
                return { status: 204, headers: [], body: null };
            }
            if (!syncAuthed) {
                return { status: 401, headers: [], body: null };
            }
            return httpOkBytes(bytes);
        });
        expect(db.get(0, key2, "k2", syncSend)).toEqual(bytes);
        expect(syncSend).toHaveBeenCalledTimes(3); // 401 GET, POST /kv/device, 200 GET
    });

    it("coalesces overlapping prefetch calls for the same paths", async () => {
        const key1 = hexKey(24);
        const bytes = makeValue(6);
        let resolveFetch!: (val: unknown) => void;
        fetchMock.mockReturnValueOnce(new Promise((r) => (resolveFetch = r)));

        const db = new HostDb();
        const p1 = db.prefetch([`persistent/${key1}`]);
        const p2 = db.prefetch([`persistent/${key1}`]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch({
            status: 200,
            arrayBuffer: async () => bytes.slice().buffer,
        });
        await Promise.all([p1, p2]);

        const send = vi.fn(() => httpNotFound());
        expect(db.get(0, key1, "k1", send)).toEqual(bytes);
        expect(send).not.toHaveBeenCalled();
    });
});

describe("loadHostDbCookies", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        window.location.href = "http://supervisor.psibase.localhost:8080/";
        window.sessionStorage.clear();
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        vi.stubGlobal("navigator", {
            locks: {
                request: async (_name: string, cb: () => Promise<void>) => cb(),
            },
        });
    });

    afterEach(() => {
        window.sessionStorage.clear();
        vi.unstubAllGlobals();
    });

    it("blocks on first call in session, then refreshes in background on subsequent calls", async () => {
        let resolveFirst!: (val: unknown) => void;
        let resolveSecond!: (val: unknown) => void;
        fetchMock
            .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)))
            .mockReturnValueOnce(new Promise((r) => (resolveSecond = r)));

        let firstDone = false;
        const first = loadHostDbCookies().then(() => {
            firstDone = true;
        });
        await Promise.resolve();
        expect(firstDone).toBe(false);

        resolveFirst({ ok: true, status: 204 });
        await first;
        expect(firstDone).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Second call in the same session resolves immediately while refresh is still pending.
        let secondDone = false;
        await loadHostDbCookies().then(() => {
            secondDone = true;
        });
        expect(secondDone).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);

        resolveSecond({ ok: true, status: 204 });
        await Promise.resolve();
    });
});
