import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    prefetchServiceMap,
    resetServiceMapCacheForTest,
    serviceMapOnce,
} from "./service-context";

describe("service-context dyn-ld batching", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        window.location.href = "http://supervisor.psibase.localhost:8080/";
        window.localStorage.clear();
        resetServiceMapCacheForTest();
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        window.localStorage.clear();
        resetServiceMapCacheForTest();
        vi.unstubAllGlobals();
    });

    it("coalesces concurrent lookups in the same tick into a single aliased GraphQL POST", async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: {
                    s0: { deps: [{ name: "foo", service: "bar" }] },
                    s1: null,
                    s2: { deps: [{ name: "baz", service: "qux" }] },
                },
            }),
        });

        const [a, b, c] = await Promise.all([
            serviceMapOnce("svc-a"),
            serviceMapOnce("svc-b"),
            serviceMapOnce("svc-c"),
        ]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("http://dyn-ld.psibase.localhost:8080/graphql");
        expect(init.body).toContain('s0: depsFor(service: "svc-a")');
        expect(init.body).toContain('s1: depsFor(service: "svc-b")');
        expect(init.body).toContain('s2: depsFor(service: "svc-c")');

        expect(a).toEqual({ foo: "bar" });
        expect(b).toBeNull();
        expect(c).toEqual({ baz: "qux" });

        // Subsequent calls hit the in-memory cache without another fetch.
        expect(await serviceMapOnce("svc-a")).toEqual({ foo: "bar" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("falls back to individual queries when a batched request fails and evicts only failed entries", async () => {
        fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
            const body = String(init.body);
            if (body.includes("s0:")) {
                return { ok: false, text: async () => "bad service" };
            }
            if (body.includes('"good"')) {
                return {
                    ok: true,
                    json: async () => ({
                        data: {
                            depsFor: {
                                deps: [{ name: "dep", service: "target" }],
                            },
                        },
                    }),
                };
            }
            return { ok: false, text: async () => "invalid account" };
        });

        prefetchServiceMap("bad");
        const goodPromise = serviceMapOnce("good");
        const badPromise = serviceMapOnce("bad");

        expect(await goodPromise).toEqual({ dep: "target" });
        await expect(badPromise).rejects.toThrow();

        // Next call for "bad" retries instead of staying rejected.
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({ data: { depsFor: null } }),
        });
        expect(await serviceMapOnce("bad")).toBeNull();
    });

    it("serves remembered service maps immediately and refreshes in the background", async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: {
                    s0: { deps: [{ name: "a", service: "old-svc" }] },
                    s1: null,
                },
            }),
        });

        await Promise.all([
            serviceMapOnce("svc-one"),
            serviceMapOnce("svc-two"),
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Simulate a fresh page load (in-memory cache cleared, localStorage kept).
        resetServiceMapCacheForTest();
        let resolveRefresh!: (val: unknown) => void;
        fetchMock.mockReturnValueOnce(
            new Promise((r) => (resolveRefresh = r)),
        );

        // Resolves immediately before the background refresh finishes.
        const [one, two] = await Promise.all([
            serviceMapOnce("svc-one"),
            serviceMapOnce("svc-two"),
        ]);
        expect(one).toEqual({ a: "old-svc" });
        expect(two).toBeNull();

        // Background refresh runs as one batched query and updates localStorage.
        resolveRefresh({
            ok: true,
            json: async () => ({
                data: {
                    s0: { deps: [{ name: "a", service: "new-svc" }] },
                    s1: null,
                },
            }),
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Next page load sees the refreshed value immediately.
        resetServiceMapCacheForTest();
        fetchMock.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: { depsFor: { deps: [{ name: "a", service: "new-svc" }] } },
            }),
        });
        expect(await serviceMapOnce("svc-one")).toEqual({ a: "new-svc" });
    });
});
