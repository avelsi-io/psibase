import { useEffect, useRef, useState } from "react";

import { humanToRaw, rawToFixed } from "@/lib/amount";
import { NO_ROUTE_MESSAGE, favorErrorMessage } from "@/lib/favor-errors";
import { fetchTokenSwapPlan } from "@/lib/graphql";
import { tokenLabel } from "@/lib/token";

/** Percent below the quote that still fills, for a pool that moves meanwhile. */
const SLIPPAGE_PERCENT = 1n;

export type TokenSwapSide = "buy" | "sell";

/**
 * `buy`: you pay an IOU and receive tokens, through a sealed route to a pool
 * (`path_cash`). `sell`: you send tokens from your wallet (credited to Favor
 * first) and a neighbour's pool owes you the IOU (`tok_relay_in`). The
 * network picks the pool; you are not told whose it is.
 */
export type TokenSwapPlan =
    | {
          side: "buy";
          route: string;
          hopCount: number;
          /** Raw IOU you are drawn for. */
          amountIn: string;
          /** Raw IOU you owe. More than `amountIn` only on a direct swap. */
          owed: string;
          /** Raw tokens you receive. */
          tokensOut: string;
          /** Human decimal floor that still fills. */
          minTokens: string;
      }
    | {
          side: "sell";
          /** Direct neighbour sell (`tok_relay_in`). Undefined for routed sells. */
          owner?: string;
          /** Sealed route for multi-hop sells (`tok_sell_path`). Undefined for direct sells. */
          route?: string;
          hopCount: number;
          /** Human decimal tokens you send. */
          amountTokens: string;
          /** Raw tokens you send. */
          tokensIn: string;
          /** Raw IOU you receive. */
          favorOut: string;
          /** Human decimal floor that still fills (for direct `tok_relay_in`). */
          minFavor: string;
          /** Raw floor that still fills (for routed `tok_sell_path`). */
          minReturnRaw: string;
      };

// Exactly `precision` fraction digits: the chain rejects a longer fraction.
const plain = (raw: bigint, precision: number) => rawToFixed(raw, precision);

const floorForSlippage = (raw: bigint) => (raw * (100n - SLIPPAGE_PERCENT)) / 100n;

function planErrorMessage(message: string, tokenId: number): string {
    const text = favorErrorMessage(message);
    if (/^no pool you can reach\b/i.test(text)) {
        return `No pool swaps this IOU for ${tokenLabel(tokenId)}.`;
    }
    if (/^no pool can fill that many tokens/i.test(text)) {
        return "No pool can fill that many tokens.";
    }
    return text;
}

/**
 * Prices a swap between an IOU and a token. Debounced like the IOU swap. The
 * query service picks the pool that pays the most that you can use.
 */
export function useTokenSwapQuote({
    user,
    side,
    assetId,
    tokenId,
    amount,
    assetPrecision,
    tokenPrecision,
    maxHops,
}: {
    user: string | null | undefined;
    side: TokenSwapSide | null;
    assetId: number | null;
    tokenId: number | null;
    /** Human decimal, in what you pay: the IOU when buying, tokens when selling. */
    amount: string;
    assetPrecision: number;
    tokenPrecision: number | undefined;
    maxHops: number;
}): {
    plan: TokenSwapPlan | null;
    searching: boolean;
    error: string | null;
} {
    const [plan, setPlan] = useState<TokenSwapPlan | null>(null);
    const [searching, setSearching] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const generation = useRef(0);

    useEffect(() => {
        const id = ++generation.current;
        setPlan(null);
        setError(null);
        if (
            !user ||
            !side ||
            assetId == null ||
            tokenId == null ||
            tokenPrecision === undefined ||
            !amount.trim()
        ) {
            setSearching(false);
            return;
        }
        const human = amount.trim();
        const amountRaw = humanToRaw(
            human,
            side === "buy" ? assetPrecision : tokenPrecision,
        );
        if (amountRaw <= 0n) {
            setSearching(false);
            return;
        }

        const run = async (): Promise<TokenSwapPlan> => {
            const found = await fetchTokenSwapPlan(
                assetId,
                tokenId,
                human,
                side === "sell",
                maxHops,
            );
            if (side === "buy") {
                if (!found.route) throw new Error(NO_ROUTE_MESSAGE);
                const tokensOut = BigInt(found.tokens);
                return {
                    side: "buy",
                    route: found.route,
                    hopCount: found.hopCount,
                    amountIn: found.amountIn,
                    owed: found.owed,
                    tokensOut: tokensOut.toString(),
                    minTokens: plain(floorForSlippage(tokensOut), tokenPrecision),
                };
            }
            const favorOut = BigInt(found.owed);
            if ((!found.owner && !found.route) || favorOut <= 0n) {
                throw new Error("No pool can fill that many tokens.");
            }
            const minRaw = floorForSlippage(favorOut);
            return {
                side: "sell",
                owner: found.owner ?? undefined,
                route: found.route ?? undefined,
                hopCount: found.hopCount,
                amountTokens: human,
                tokensIn: found.amountIn,
                favorOut: favorOut.toString(),
                minFavor: plain(minRaw, assetPrecision),
                minReturnRaw: minRaw.toString(),
            };
        };

        setSearching(true);
        const timer = window.setTimeout(() => {
            run()
                .then((next) => {
                    if (generation.current !== id) return;
                    setPlan(next);
                    setError(null);
                })
                .catch((e: unknown) => {
                    if (generation.current !== id) return;
                    setPlan(null);
                    setError(
                        planErrorMessage(
                            e instanceof Error ? e.message : String(e),
                            tokenId,
                        ),
                    );
                })
                .finally(() => {
                    if (generation.current === id) setSearching(false);
                });
        }, 400);
        return () => window.clearTimeout(timer);
    }, [
        user,
        side,
        assetId,
        tokenId,
        amount,
        assetPrecision,
        tokenPrecision,
        maxHops,
    ]);

    return { plan, searching, error };
}
