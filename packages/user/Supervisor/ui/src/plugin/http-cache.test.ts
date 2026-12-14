import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HttpRequest } from "../host-interface";
import {
    invalidateHttpCache,
    resetHttpCacheForTest,
} from "./http-cache";
import { performHttpRequest } from "./http-request";

function graphqlReq(
    uri: string,
    query: string,
    extraHeaders: Array<{ key: string; value: string }> = [],
): HttpRequest {
    return {
        uri,
        method: "POST",
        headers: [
            { key: "Content-Type", value: "application/graphql" },
            ...extraHeaders,
        ],
        body: { tag: "bytes", val: new TextEncoder().encode(query) },
    };
}

function getReq(
    uri: string,
    extraHeaders: Array<{ key: string; value: string }> = [],
): HttpRequest {
    return {
        uri,
        method: "GET",
        headers: extraHeaders,
    };
}

function mockJsonResponse(data: unknown, status = 200) {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    return {
        status,
        headers: new Headers({ "content-type": "application/json" }),
        arrayBuffer: async () => bytes.slice().buffer,
    };
}

describe("http-cache allowlisted read cache", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
        window.location.href = "http://supervisor.psibase.localhost:8080/";
        window.sessionStorage.clear();
        resetHttpCacheForTest();
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        window.sessionStorage.clear();
        resetHttpCacheForTest();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("caches allowlisted GraphQL queries across whitespace variations and reloads", async () => {
        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({ data: { config: { sysTid: 1 } } }),
        );

        const uri = "http://tokens.psibase.localhost:8080/graphql";
        const r1 = await performHttpRequest(
            graphqlReq(uri, "query {\n\tconfig {\n\t\tsysTid\n\t}\n}"),
            uri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(new TextDecoder().decode(r1.body))).toEqual({
            data: { config: { sysTid: 1 } },
        });

        // Whitespace variant hits in-memory cache.
        const r2 = await performHttpRequest(
            graphqlReq(uri, "query { config { sysTid } }"),
            uri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(r2.body).not.toBe(r1.body);

        // Simulated reload (in-memory cleared, sessionStorage preserved) still hits cache.
        resetHttpCacheForTest();
        const r3 = await performHttpRequest(
            graphqlReq(uri, "{ config { sysTid } }"),
            uri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(new TextDecoder().decode(r3.body))).toEqual({
            data: { config: { sysTid: 1 } },
        });
    });

    it("bypasses non-allowlisted queries, credentialed requests, and GraphQL errors, while caching logged-in Bearer allowlisted queries", async () => {
        const tokensUri = "http://tokens.psibase.localhost:8080/graphql";
        fetchMock.mockResolvedValue(
            mockJsonResponse({ data: { userBalances: { nodes: [] } } }),
        );

        await performHttpRequest(
            graphqlReq(tokensUri, 'query { userBalances(user: "alice") { nodes { tokenId } } }'),
            tokensUri,
            false,
        );
        await performHttpRequest(
            graphqlReq(tokensUri, 'query { userBalances(user: "alice") { nodes { tokenId } } }'),
            tokensUri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(2);

        // Credentialed request bypasses cache even for an allowlisted query.
        await performHttpRequest(
            graphqlReq(tokensUri, "query { config { sysTid } }"),
            tokensUri,
            true,
        );
        await performHttpRequest(
            graphqlReq(tokensUri, "query { config { sysTid } }"),
            tokensUri,
            true,
        );
        expect(fetchMock).toHaveBeenCalledTimes(4);

        // GraphQL errors are not cached.
        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({ errors: [{ message: "boom" }] }),
        );
        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({ data: { config: { sysTid: 1 } } }),
        );
        await performHttpRequest(
            graphqlReq(tokensUri, "query { config { sysTid } }", [
                { key: "Authorization", value: "Bearer tok" },
            ]),
            tokensUri,
            false,
        );
        await performHttpRequest(
            graphqlReq(tokensUri, "query { config { sysTid } }", [
                { key: "Authorization", value: "Bearer tok" },
            ]),
            tokensUri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(6);

        // Subsequent logged-in Bearer call hits the cache.
        await performHttpRequest(
            graphqlReq(tokensUri, "query { config { sysTid } }", [
                { key: "Authorization", value: "Bearer tok" },
            ]),
            tokensUri,
            false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(6);
    });

    it("coalesces concurrent in-flight allowlisted requests", async () => {
        let resolveFetch!: (val: unknown) => void;
        fetchMock.mockReturnValueOnce(new Promise((r) => (resolveFetch = r)));

        const uri = "http://vserver.psibase.localhost:8080/graphql";
        const q = "query { getBillingConfig { enabled feeReceiver } }";

        const p1 = performHttpRequest(graphqlReq(uri, q), uri, false);
        const p2 = performHttpRequest(graphqlReq(uri, q), uri, false);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch(
            mockJsonResponse({
                data: { getBillingConfig: { enabled: false, feeReceiver: "a" } },
            }),
        );
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r1.body).not.toBe(r2.body);
    });

    it("caches transact /common/tapos/head for 8s in memory only and expires cleanly", async () => {
        const uri = "http://transact.psibase.localhost:8080/common/tapos/head";
        fetchMock.mockResolvedValue(
            mockJsonResponse({ refBlockIndex: 10, refBlockSuffix: 42 }),
        );

        await performHttpRequest(getReq(uri), uri, false);
        vi.advanceTimersByTime(7_000);
        await performHttpRequest(getReq(uri), uri, false);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1_001);
        await performHttpRequest(getReq(uri), uri, false);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("invalidates cached entries on push_transaction failure and explicit service invalidation", async () => {
        const accUri = "http://accounts.psibase.localhost:8080/graphql";
        const accQ = 'query { getAccount(accountName: "alice") { accountNum, authService, authSequence } }';
        const pushUri = "http://transact.psibase.localhost:8080/push_transaction";

        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({
                data: { getAccount: { accountNum: "alice", authService: "auth-sig", authSequence: 1 } },
            }),
        );
        await performHttpRequest(graphqlReq(accUri, accQ), accUri, false);
        await performHttpRequest(graphqlReq(accUri, accQ), accUri, false);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Failed push_transaction clears cache.
        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({ error: "invalid signature" }),
        );
        await performHttpRequest(
            {
                uri: pushUri,
                method: "POST",
                headers: [{ key: "Content-Type", value: "application/octet-stream" }],
                body: { tag: "bytes", val: new Uint8Array([1, 2, 3]) },
            },
            pushUri,
            false,
        );

        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({
                data: { getAccount: { accountNum: "alice", authService: "auth-delg", authSequence: 2 } },
            }),
        );
        const refreshed = await performHttpRequest(graphqlReq(accUri, accQ), accUri, false);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(JSON.parse(new TextDecoder().decode(refreshed.body)).data.getAccount.authService).toBe(
            "auth-delg",
        );

        // Targeted service invalidation removes accounts without touching tokens.
        const tokUri = "http://tokens.psibase.localhost:8080/graphql";
        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({ data: { config: { sysTid: 1 } } }),
        );
        await performHttpRequest(graphqlReq(tokUri, "query { config { sysTid } }"), tokUri, false);
        invalidateHttpCache({ services: ["accounts"] });

        await performHttpRequest(graphqlReq(tokUri, "query { config { sysTid } }"), tokUri, false);
        expect(fetchMock).toHaveBeenCalledTimes(4);

        fetchMock.mockResolvedValueOnce(
            mockJsonResponse({
                data: { getAccount: { accountNum: "alice", authService: "auth-sig", authSequence: 3 } },
            }),
        );
        await performHttpRequest(graphqlReq(accUri, accQ), accUri, false);
        expect(fetchMock).toHaveBeenCalledTimes(5);
    });
});
