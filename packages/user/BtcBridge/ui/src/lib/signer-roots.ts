import type { CustodyKeyStatus } from "./types";

/// A provider hosted by this node's x-signhash, from its public `/public/roots`
export type SignerProvider = {
    account: string;
    deployment: string | null;
    enabled: boolean;
    verified: boolean;
    roots: { key: number; root: string }[];
};

export type RootCheck =
    /// This node's signer derives the root published on chain
    | { status: "match"; root: string }
    | { status: "mismatch"; root?: string; reason: string }
    /// This node hosts the provider; the root is not on chain yet
    | { status: "pending"; root: string }
    /// Nothing to compare on this node; does not block
    | { status: "unverified"; reason: string };

/// Compares each custody key's published root with the root this node's
/// x-signhash reports. `signer` is null when x-signhash is not reachable here.
export function checkRoots(
    keys: CustodyKeyStatus[],
    signer: SignerProvider[] | null,
    deployment: string | undefined,
): Map<number, RootCheck> {
    const checks = new Map<number, RootCheck>();
    for (const k of keys) {
        checks.set(k.key, check(k, signer, deployment));
    }
    return checks;
}

function check(k: CustodyKeyStatus, signer: SignerProvider[] | null, deployment: string | undefined): RootCheck {
    if (!signer) return { status: "unverified", reason: "Not verified on this node: no x-signhash here" };
    const provider = signer.find((p) => p.account === k.provider);
    if (!provider) return { status: "unverified", reason: `Not verified on this node: it does not host ${k.provider}` };
    if (deployment && provider.deployment && provider.deployment !== deployment)
        return {
            status: "mismatch",
            reason: `${k.provider} on this node is pinned to deployment ${provider.deployment}, not this chain's ${deployment}`,
        };
    const root = provider.roots.find((r) => r.key === k.key)?.root;
    if (!root) return { status: "unverified", reason: "Not verified on this node: no root reported" };
    if (!k.public_root) return { status: "pending", root };
    if (k.public_root !== root)
        return { status: "mismatch", root, reason: `The root on chain is not the one ${k.provider}'s key on this node derives` };
    return { status: "match", root };
}

export const anyMismatch = (checks: Map<number, RootCheck>) =>
    [...checks.values()].some((c) => c.status === "mismatch");
