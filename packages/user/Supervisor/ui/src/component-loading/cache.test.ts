import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComponentAPI } from "../wit-extraction";
import {
    getCachedComponentAPI,
    getCachedTranspiled,
    hashWasmBytes,
    resetPluginCacheForTest,
    setCachedComponentAPI,
    setCachedTranspiled,
} from "./cache";

function installFakeIndexedDb() {
    const store = new Map<string, unknown>();

    const makeRequest = <T>(getResult: () => T) => {
        const req: any = { result: undefined, onsuccess: null, onerror: null };
        queueMicrotask(() => {
            req.result = getResult();
            req.onsuccess?.();
        });
        return req;
    };

    const fakeDb: any = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({}),
        transaction: () => {
            const tx: any = {
                oncomplete: null,
                onabort: null,
                onerror: null,
                objectStore: () => ({
                    get: (key: string) => {
                        const req: any = { result: store.get(key) };
                        queueMicrotask(() => tx.oncomplete?.());
                        return req;
                    },
                    put: (val: unknown, key: string) => {
                        store.set(key, val);
                        queueMicrotask(() => tx.oncomplete?.());
                        return {};
                    },
                    count: () => makeRequest(() => store.size),
                    openCursor: () => makeRequest(() => null),
                    delete: (key: string) => {
                        store.delete(key);
                        return {};
                    },
                }),
            };
            return tx;
        },
    };

    vi.stubGlobal("indexedDB", {
        open: () => {
            const req: any = {
                result: fakeDb,
                onupgradeneeded: null,
                onsuccess: null,
                onerror: null,
            };
            queueMicrotask(() => {
                req.onupgradeneeded?.();
                req.onsuccess?.();
            });
            return req;
        },
    });

    return store;
}

describe("IndexedDB plugin artifact cache", () => {
    beforeEach(() => {
        resetPluginCacheForTest();
    });

    afterEach(() => {
        resetPluginCacheForTest();
        vi.unstubAllGlobals();
    });

    it("stores and retrieves parsed ComponentAPI and transpiled artifacts by wasm sha256", async () => {
        installFakeIndexedDb();

        const wasmBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
        const hash = await hashWasmBytes(wasmBytes);
        expect(hash).toHaveLength(64);

        expect(await getCachedComponentAPI(hash)).toBeUndefined();
        expect(await getCachedTranspiled(hash)).toBeUndefined();

        const api: ComponentAPI = {
            importedFuncs: {
                namespace: "test",
                package: "pkg",
                interfaces: [],
                funcs: [],
            },
            exportedFuncs: {
                namespace: "test",
                package: "pkg",
                interfaces: [],
                funcs: [],
            },
            debug: "{}",
            wit: "",
        };
        await setCachedComponentAPI(hash, api);
        expect(await getCachedComponentAPI(hash)).toEqual(api);

        const coreBytes = new Uint8Array([1, 2, 3, 4]);
        await setCachedTranspiled(hash, {
            jsSource: "export async function instantiate() { return {}; }",
            coreWasmFiles: [["component.core.wasm", coreBytes]],
        });
        expect(await getCachedTranspiled(hash)).toEqual({
            jsSource: "export async function instantiate() { return {}; }",
            coreWasmFiles: [["component.core.wasm", coreBytes]],
        });
    });

    it("returns undefined gracefully when indexedDB is unavailable", async () => {
        vi.stubGlobal("indexedDB", undefined);
        const hash = await hashWasmBytes(new Uint8Array([1, 2, 3]));
        expect(await getCachedComponentAPI(hash)).toBeUndefined();
        expect(await getCachedTranspiled(hash)).toBeUndefined();
        await expect(
            setCachedTranspiled(hash, { jsSource: "", coreWasmFiles: [] }),
        ).resolves.toBeUndefined();
    });
});
