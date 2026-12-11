import { describe, expect, it } from "vitest";

import { anyMismatch, checkRoots, type SignerProvider } from "./signer-roots";
import type { CustodyKeyStatus } from "./types";

const DEPLOYMENT = "aa".repeat(32);

const key = (signer: number, provider: string, id: number, public_root: string): CustodyKeyStatus => ({
    signer,
    key: id,
    provider,
    owner: "btcbridge",
    public_root,
    requested_block: 10,
    published_block: public_root ? 12 : 0,
});

const hosted = (account: string, roots: Record<number, string>, deployment: string | null = DEPLOYMENT): SignerProvider => ({
    account,
    deployment,
    enabled: true,
    verified: true,
    roots: Object.entries(roots).map(([k, root]) => ({ key: Number(k), root })),
});

describe("checkRoots", () => {
    const keys = [key(0, "sigone", 1, "xpubA"), key(1, "sigtwo", 2, "xpubB"), key(2, "sigtri", 3, "")];

    it("matches, waits and leaves other nodes' providers unverified", () => {
        const checks = checkRoots(keys, [hosted("sigone", { 1: "xpubA" }), hosted("sigtri", { 3: "xpubC" })], DEPLOYMENT);
        expect(checks.get(1)).toEqual({ status: "match", root: "xpubA" });
        expect(checks.get(2)?.status).toBe("unverified");
        expect(checks.get(3)).toEqual({ status: "pending", root: "xpubC" });
        expect(anyMismatch(checks)).toBe(false);
    });

    it("blocks on a different root", () => {
        const checks = checkRoots(keys, [hosted("sigtwo", { 2: "xpubX" })], DEPLOYMENT);
        expect(checks.get(2)?.status).toBe("mismatch");
        expect(anyMismatch(checks)).toBe(true);
    });

    it("blocks on a provider pinned to another deployment", () => {
        const checks = checkRoots(keys, [hosted("sigone", { 1: "xpubA" }, "bb".repeat(32))], DEPLOYMENT);
        expect(checks.get(1)?.status).toBe("mismatch");
    });

    it("does not block when x-signhash is not on this node", () => {
        const checks = checkRoots(keys, null, DEPLOYMENT);
        expect([...checks.values()].every((c) => c.status === "unverified")).toBe(true);
        expect(anyMismatch(checks)).toBe(false);
    });
});
