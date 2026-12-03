import { z } from "zod";

import { decimalToRaw, rawToDecimal } from "@/lib/amount";
import { type FavorPayment, favorGraphql } from "@/lib/plugin";

/** Extra Favor paid on top of the curve, so a pool that moves a little still fills. */
const SLIPPAGE_PPM = 10_000n;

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

const zQuote = z.object({
    route: z.string(),
    amountIn: z.string(),
    amountOut: z.string(),
    hopCount: z.number(),
});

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

/**
 * Pools that sell `tokenId`, for `user`.
 *
 * `pay` is the deepest pool `user` can buy from. Favor cannot route a payment
 * from an account to itself, so a pool `user` owns is never `pay`. `price` is
 * the pool prices are quoted from: `pay`, or else `user`'s own pool, whose
 * price is still what their tokens are worth. `others` is every pool `user`
 * does not own, deepest first.
 */
export type TokenPools = { price: TokenPool; pay: TokenPool | null; others: TokenPool[] };

export async function fetchPools(
    user: string,
    tokenId: number,
    tokenPrecision: number,
    assets: FavorAsset[],
): Promise<TokenPools | null> {
    const data = await favorGraphql<unknown>(
        `{ tokenRelays { owner assetId tokenId reserveFavor tokenReserve } }`,
    );
    const pools = z
        .object({ tokenRelays: zPool.array() })
        .parse(data)
        .tokenRelays.filter((p: Pool) => p.tokenId === tokenId)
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
    const others = pools.filter((p) => p.owner !== user);
    const pay = others[0] ?? null;
    const price = pay ?? pools[0];
    return price ? { price, pay, others } : null;
}

/** Pools priced for one cash out. The one that pays most wins. */
const MAX_CASH_OUT_POOLS = 4;

/**
 * How to turn tokens into `target`. `direct`: sell into a pool that pays in
 * `target` (`tok_relay_in`). `routed`: sell into a pool in another asset and
 * route the proceeds to yourself in `target` (`tok_sell_path`), through
 * relays or FX offers along the way. Both are one transaction.
 */
export type CashOutPlan =
    | {
          kind: "direct";
          pool: TokenPool;
          /** Raw units of `target` the pool owner will owe, after their forward fee. */
          receive: bigint;
          /** The floor that still fills, if the pool moves a little first. */
          minFavor: bigint;
      }
    | {
          kind: "routed";
          pool: TokenPool;
          /** Raw units of `target` the route delivers. */
          receive: bigint;
          route: string;
          /** Raw, from the quote. */
          minReturn: string;
          hopCount: number;
      };

async function quoteSale(pool: TokenPool, tokenId: number, tokens: bigint) {
    const data = await favorGraphql<unknown>(
        `{ tokenSwapQuote(owner: ${JSON.stringify(pool.owner)}, assetId: ${pool.asset.id}, tokenId: ${tokenId}, amount: "${tokens}", tokensIn: true) { owed } }`,
    );
    return BigInt(
        z.object({ tokenSwapQuote: z.object({ owed: z.string() }) }).parse(data).tokenSwapQuote
            .owed,
    );
}

const zSellQuote = z.object({
    quoteTokenSell: z.object({
        route: z.object({
            route: z.string(),
            amountOut: z.string(),
            minReturn: z.string(),
            hopCount: z.number(),
        }),
    }),
});

/** Sell into `pool` and route the proceeds to the user in `targetId`. */
async function quoteRoutedSale(
    pool: TokenPool,
    tokenId: number,
    tokens: bigint,
    targetId: number,
): Promise<CashOutPlan> {
    const data = await favorGraphql<unknown>(
        `{ quoteTokenSell(owner: ${JSON.stringify(pool.owner)}, assetId: ${pool.asset.id}, tokenId: ${tokenId}, amount: "${tokens}", toAsset: ${targetId}) { route { route amountOut minReturn hopCount } } }`,
    );
    const q = zSellQuote.parse(data).quoteTokenSell.route;
    return {
        kind: "routed",
        pool,
        receive: BigInt(q.amountOut),
        route: q.route,
        minReturn: q.minReturn,
        hopCount: q.hopCount,
    };
}

/**
 * The best way to turn `tokens` raw tokens into `targetId`, across `pools`
 * (the ones the user does not own). A pool in `targetId` is a plain sale. A
 * pool in another asset is a sale routed onward, which Favor quotes with the
 * sale's claim counted before it exists. The plan that delivers most wins.
 */
export async function planCashOut(
    pools: TokenPool[],
    tokenId: number,
    tokens: bigint,
    targetId: number,
): Promise<CashOutPlan> {
    const tried = await Promise.all(
        pools.slice(0, MAX_CASH_OUT_POOLS).map(async (pool): Promise<CashOutPlan | null> => {
            try {
                if (pool.asset.id === targetId) {
                    const receive = await quoteSale(pool, tokenId, tokens);
                    return {
                        kind: "direct",
                        pool,
                        receive,
                        minFavor: receive - (receive * SLIPPAGE_PPM) / 1_000_000n,
                    };
                }
                return await quoteRoutedSale(pool, tokenId, tokens, targetId);
            } catch {
                return null;
            }
        }),
    );
    const best = tried
        .filter((t): t is CashOutPlan => t !== null && t.receive > 0n)
        .sort((a, b) => (a.receive > b.receive ? -1 : a.receive < b.receive ? 1 : 0))[0];
    if (!best) throw new Error("No pool or route can turn these tokens into that currency.");
    return best;
}

async function quotePath(p: {
    from: string;
    to: string;
    amount: string;
    fromAsset: number;
    toAsset: number;
}) {
    const data = await favorGraphql<unknown>(
        `{ quotePath(from: ${JSON.stringify(p.from)}, to: ${JSON.stringify(p.to)}, amount: ${JSON.stringify(p.amount)}, fromAsset: ${p.fromAsset}, toAsset: ${p.toAsset}, exactOut: true) { route amountIn amountOut hopCount } }`,
    );
    return z.object({ quotePath: zQuote }).parse(data).quotePath;
}

async function tokenSwapOwed(pool: TokenPool, tokenId: number, favorRaw: bigint) {
    const data = await favorGraphql<unknown>(
        `{ tokenSwapQuote(owner: ${JSON.stringify(pool.owner)}, assetId: ${pool.asset.id}, tokenId: ${tokenId}, amount: "${favorRaw}", tokensIn: false) { owed } }`,
    );
    return z
        .object({ tokenSwapQuote: z.object({ owed: z.string() }) })
        .parse(data).tokenSwapQuote.owed;
}

/** Pool-asset raw units the curve takes for exactly `tokens` raw tokens. */
function favorForTokens(pool: TokenPool, tokens: bigint): bigint {
    if (tokens >= pool.reserveTokens) {
        throw new Error("The Favor pool does not hold that many tokens.");
    }
    const exact = (pool.reserveFavor * tokens) / (pool.reserveTokens - tokens) + 1n;
    return exact + (exact * SLIPPAGE_PPM) / 1_000_000n;
}

/**
 * What one unit of the pool's asset costs in `currency`, as a ratio of raw
 * units. The same asset needs no quote.
 */
export async function fetchFxRate(
    user: string,
    pool: TokenPool,
    currency: FavorAsset,
): Promise<number> {
    if (currency.id === pool.asset.id) return 1;
    const one = 10n ** BigInt(pool.asset.precision);
    const quote = await quotePath({
        from: user,
        to: pool.owner,
        amount: rawToDecimal(one, pool.asset.precision),
        fromAsset: currency.id,
        toAsset: pool.asset.id,
    });
    return Number(BigInt(quote.amountIn)) / Number(one);
}

/**
 * Plans a Favor payment that delivers exactly `tokens` raw tokens to social,
 * paid in `currency`.
 */
export async function planFavorPayment(p: {
    user: string;
    pool: TokenPool;
    currency: FavorAsset;
    tokenId: number;
    tokenPrecision: number;
    tokens: bigint;
}): Promise<FavorPayment> {
    const favor = favorForTokens(p.pool, p.tokens);
    const quote = await quotePath({
        from: p.user,
        to: p.pool.owner,
        amount: rawToDecimal(favor, p.pool.asset.precision),
        fromAsset: p.currency.id,
        toAsset: p.pool.asset.id,
    });
    // A one-hop path books the pool owner's forward fee on top, capped by
    // `maxOwed`. A longer path does not use it.
    const maxOwed =
        quote.hopCount <= 1
            ? await tokenSwapOwed(p.pool, p.tokenId, BigInt(quote.amountIn))
            : quote.amountIn;
    return {
        route: quote.route,
        amount: quote.amountIn,
        minTokens: rawToDecimal(p.tokens, p.tokenPrecision),
        maxOwed,
    };
}
