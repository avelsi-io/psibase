import { z } from "zod";

import { decimalToRaw, rawToDecimal, rawToNumber } from "@/lib/amount";
import { type FavorPayment, favorGraphql } from "@/lib/plugin";

/** Extra slippage floor on cash-out so a pool that moves a little still fills. */
const SLIPPAGE_PPM = 10_000n;
const SWAP_MAX_HOPS = 8;

const zAsset = z.object({
    id: z.number(),
    symbol: z.string(),
    precision: z.number(),
});
export type FavorAsset = z.infer<typeof zAsset>;

const zPool = z.object({
    owner: z.string(),
    assetId: z.number(),
    tokenId: z.number(),
    reserveFavor: z.string(),
    tokenReserve: z.string(),
});
type Pool = z.infer<typeof zPool>;

const zSwapPair = z.object({
    assetId: z.number(),
    tokenId: z.number(),
});

const zSwapPlan = z.object({
    sell: z.boolean(),
    route: z.string().nullable(),
    hopCount: z.number(),
    amountIn: z.string(),
    owed: z.string(),
    tokens: z.string(),
    owner: z.string().nullable(),
});
type TokenSwapPlan = z.infer<typeof zSwapPlan>;

export async function fetchFavorAssets(): Promise<FavorAsset[]> {
    const data = await favorGraphql<unknown>(`{ assets { id symbol precision } }`);
    return z.object({ assets: zAsset.array() }).parse(data).assets;
}

/**
 * Assets `user` actually uses in Favor: a credit line they extended or were
 * extended, or a balance owed either way. The rest are noise in a picker.
 */
export async function fetchUserAssetIds(user: string): Promise<Set<number>> {
    const who = JSON.stringify(user);
    const data = await favorGraphql<unknown>(
        `{ creditLines(account: ${who}) { assetId limit isLine } obligations(account: ${who}) { assetId } }`,
    );
    const parsed = z
        .object({
            creditLines: z
                .object({
                    assetId: z.number(),
                    limit: z.union([z.string(), z.number()]),
                    isLine: z.boolean(),
                })
                .array(),
            obligations: z.object({ assetId: z.number() }).array(),
        })
        .parse(data);
    const ids = new Set<number>();
    for (const line of parsed.creditLines) {
        if (line.isLine && Number(line.limit) > 0) ids.add(line.assetId);
    }
    for (const owed of parsed.obligations) ids.add(owed.assetId);
    return ids;
}

/** A Favor pool that sells the social token, with its reserves in raw units. */
export type TokenPool = {
    owner: string;
    asset: FavorAsset;
    reserveFavor: bigint;
    reserveTokens: bigint;
};

async function fetchOwnPool(
    user: string,
    tokenId: number,
    tokenPrecision: number,
    assets: FavorAsset[],
): Promise<TokenPool | null> {
    const data = await favorGraphql<unknown>(
        `{ tokenRelays(owner: ${JSON.stringify(user)}) { owner assetId tokenId reserveFavor tokenReserve } }`,
    );
    const pools = z
        .object({ tokenRelays: zPool.array() })
        .parse(data)
        .tokenRelays.filter((p: Pool) => p.tokenId === tokenId && p.owner === user)
        .flatMap((p: Pool) => {
            const asset = assets.find((a) => a.id === p.assetId);
            if (!asset) return [];
            return [
                {
                    owner: p.owner,
                    asset,
                    reserveFavor: decimalToRaw(p.reserveFavor, asset.precision),
                    reserveTokens: decimalToRaw(p.tokenReserve, tokenPrecision),
                },
            ];
        })
        .filter((p) => p.reserveFavor > 0n && p.reserveTokens > 0n)
        .sort((a, b) => (a.reserveTokens > b.reserveTokens ? -1 : 1));
    return pools[0] ?? null;
}

async function fetchSwapPairAssetIds(tokenId: number): Promise<number[]> {
    const data = await favorGraphql<unknown>(`{ tokenSwapPairs { assetId tokenId } }`);
    return z
        .object({ tokenSwapPairs: zSwapPair.array() })
        .parse(data)
        .tokenSwapPairs.filter((p) => p.tokenId === tokenId)
        .map((p) => p.assetId);
}

async function fetchTokenSwapPlan(p: {
    assetId: number;
    tokenId: number;
    amount: string;
    sell: boolean;
    maxHops?: number;
    exactOut?: boolean;
}): Promise<TokenSwapPlan> {
    const args = [
        `assetId: ${p.assetId}`,
        `tokenId: ${p.tokenId}`,
        `amount: ${JSON.stringify(p.amount)}`,
        `sell: ${p.sell}`,
        `maxHops: ${p.maxHops ?? SWAP_MAX_HOPS}`,
    ];
    if (p.exactOut) args.push(`exactOut: true`);
    const data = await favorGraphql<unknown>(
        `{ tokenSwapPlan(${args.join(", ")}) { sell route hopCount amountIn owed tokens owner } }`,
    );
    return z.object({ tokenSwapPlan: zSwapPlan }).parse(data).tokenSwapPlan;
}

export type FavorPriceQuote = {
    currency: FavorAsset;
    /** Price of 1 whole token in `currency` human units. */
    perToken: number;
    /** True when another account's reachable pool can pay / cash out. */
    canPayWithFavor: boolean;
};

/**
 * Quotes the social token in `currency` (or the best available pool currency
 * when `currency` is null) using Favor's `tokenSwapPlan`, so users who reach
 * pools through middlemen work without needing a direct line to the pool owner.
 * Falls back to the user's own pool when they run the only one.
 */
export async function fetchFavorPriceQuote(p: {
    user: string;
    tokenId: number;
    tokenPrecision: number;
    currency: FavorAsset | null;
    assets: FavorAsset[];
}): Promise<FavorPriceQuote> {
    let target = p.currency;
    if (!target) {
        const [pairAssetIds, userAssetIds] = await Promise.all([
            fetchSwapPairAssetIds(p.tokenId),
            fetchUserAssetIds(p.user),
        ]);
        const preferredId =
            pairAssetIds.find((id) => userAssetIds.has(id)) ?? pairAssetIds[0];
        target = p.assets.find((a) => a.id === preferredId) ?? null;
        if (!target) {
            throw new Error("No Favor pool trades this token yet.");
        }
    }

    const oneToken = 10n ** BigInt(p.tokenPrecision);
    const smallToken = p.tokenPrecision >= 2 ? 10n ** BigInt(p.tokenPrecision - 2) : 1n;
    const probes = [oneToken, smallToken, 1n].filter(
        (v, i, arr) => v > 0n && arr.indexOf(v) === i,
    );

    let lastError: unknown;
    for (const probeRaw of probes) {
        try {
            const plan = await fetchTokenSwapPlan({
                assetId: target.id,
                tokenId: p.tokenId,
                amount: rawToDecimal(probeRaw, p.tokenPrecision),
                sell: false,
                exactOut: true,
            });
            const owedNum = rawToNumber(BigInt(plan.owed), target.precision);
            const probeNum = rawToNumber(probeRaw, p.tokenPrecision);
            return {
                currency: target,
                perToken: owedNum / probeNum,
                canPayWithFavor: true,
            };
        } catch (e) {
            lastError = e;
            const msg = e instanceof Error ? e.message : String(e);
            if (/holds that many tokens/i.test(msg)) {
                continue;
            }
            break;
        }
    }

    // No reachable external pool — check if the user owns the only pool so we
    // can still display estimated prices from their own pool's marginal rate.
    const own = await fetchOwnPool(p.user, p.tokenId, p.tokenPrecision, p.assets);
    if (own) {
        const perTokenPoolAsset =
            rawToNumber(own.reserveFavor, own.asset.precision) /
            rawToNumber(own.reserveTokens, p.tokenPrecision);
        return {
            currency: own.asset,
            perToken: perTokenPoolAsset,
            canPayWithFavor: false,
        };
    }

    const msg = lastError instanceof Error ? lastError.message : String(lastError ?? "");
    if (/no pool you can reach/i.test(msg)) {
        throw new Error("No Favor pool trades this token yet.");
    }
    throw lastError instanceof Error
        ? lastError
        : new Error(msg || "No Favor pool trades this token yet.");
}

/**
 * How to turn tokens into `target`. `direct`: sell into a neighbour pool that
 * pays in `target` (`tok_relay_in`). `routed`: sell into any reachable pool
 * and route the proceeds to yourself in `target` (`tok_sell_path`).
 */
export type CashOutPlan =
    | {
          kind: "direct";
          owner: string;
          assetId: number;
          /** Raw units of `target` the pool owner will owe, after their forward fee. */
          receive: bigint;
          /** The floor that still fills, if the pool moves a little first. */
          minFavor: bigint;
      }
    | {
          kind: "routed";
          /** Raw units of `target` the route delivers. */
          receive: bigint;
          route: string;
          /** Raw, from the quote. */
          minReturn: string;
          hopCount: number;
      };

/**
 * Plans the best cash-out for `tokens` raw tokens into `target`, via Favor's
 * `tokenSwapPlan` (direct neighbour sale or multi-hop routed sale).
 */
export async function planCashOut(p: {
    tokenId: number;
    tokenPrecision: number;
    tokens: bigint;
    target: FavorAsset;
}): Promise<CashOutPlan> {
    const plan = await fetchTokenSwapPlan({
        assetId: p.target.id,
        tokenId: p.tokenId,
        amount: rawToDecimal(p.tokens, p.tokenPrecision),
        sell: true,
    });
    const receive = BigInt(plan.owed);
    if (receive <= 0n) {
        throw new Error("No pool or route can turn these tokens into that currency.");
    }
    const minRaw = receive - (receive * SLIPPAGE_PPM) / 1_000_000n;
    if (plan.route) {
        return {
            kind: "routed",
            receive,
            route: plan.route,
            minReturn: minRaw.toString(),
            hopCount: plan.hopCount,
        };
    }
    if (!plan.owner) {
        throw new Error("No pool or route can turn these tokens into that currency.");
    }
    return {
        kind: "direct",
        owner: plan.owner,
        assetId: p.target.id,
        receive,
        minFavor: minRaw,
    };
}

/**
 * Plans a Favor payment that delivers at least `tokens` raw tokens to social,
 * paid in `currency`, via Favor's `tokenSwapPlan(exactOut: true)`.
 */
export async function planFavorPayment(p: {
    currency: FavorAsset;
    tokenId: number;
    tokenPrecision: number;
    tokens: bigint;
}): Promise<FavorPayment> {
    const minTokens = rawToDecimal(p.tokens, p.tokenPrecision);
    const plan = await fetchTokenSwapPlan({
        assetId: p.currency.id,
        tokenId: p.tokenId,
        amount: minTokens,
        sell: false,
        exactOut: true,
    });
    if (!plan.route) {
        throw new Error("No route found to buy tokens with that currency.");
    }
    return {
        route: plan.route,
        amount: plan.amountIn,
        minTokens,
        maxOwed: plan.owed,
    };
}
