import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prefetchWasm, setQueryToken, wasmFromUrlOnce } from "./utils";

describe("wasmFromUrlOnce and prefetchWasm", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        window.location.href = "http://supervisor.psibase.localhost:8080/";
        setQueryToken(undefined);
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        setQueryToken(undefined);
        vi.unstubAllGlobals();
    });

    it("reuses an in-flight prefetch and avoids duplicate network calls", async () => {
        const bytes = new Uint8Array([0, 97, 115, 109]);
        fetchMock.mockResolvedValueOnce({
            ok: true,
            arrayBuffer: async () => bytes.buffer,
        });

        const url = "http://accounts.psibase.localhost:8080/dedup-test.wasm";
        prefetchWasm(url);
        const [a, b] = await Promise.all([
            wasmFromUrlOnce(url),
            wasmFromUrlOnce(url),
        ]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(a).toEqual(bytes);
        expect(b).toEqual(bytes);
    });

    it("retries after a failed prefetch (e.g. before queryToken) and caches the successful retry", async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        fetchMock
            .mockResolvedValueOnce({ ok: false })
            .mockResolvedValueOnce({
                ok: true,
                arrayBuffer: async () => bytes.buffer,
            });

        const url = "http://private.psibase.localhost:8080/retry-test.wasm";
        prefetchWasm(url);

        setQueryToken("secret-token");
        const first = await wasmFromUrlOnce(url);
        expect(first).toEqual(bytes);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][1]).toEqual({
            headers: [["Authorization", "Bearer secret-token"]],
        });

        // Subsequent call reuses the successful retry instead of retrying again.
        const second = await wasmFromUrlOnce(url);
        expect(second).toEqual(bytes);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("automatically retries once on transient network/DNS errors", async () => {
        vi.useFakeTimers();
        const bytes = new Uint8Array([9, 8, 7]);
        fetchMock
            .mockRejectedValueOnce(new TypeError("Failed to fetch"))
            .mockResolvedValueOnce({
                ok: true,
                arrayBuffer: async () => bytes.buffer,
            });

        const url = "http://auth-sig.psibase.localhost:8080/dns-blip.wasm";
        const promise = wasmFromUrlOnce(url);
        await vi.advanceTimersByTimeAsync(150);

        expect(await promise).toEqual(bytes);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        vi.useRealTimers();
    });
});
