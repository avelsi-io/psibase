import { useQuery } from "@tanstack/react-query";

import { useMode } from "@/hooks/use-mode";
import { useConfig } from "@/hooks/use-social";
import { rawToNumber } from "@/lib/amount";
import {
    type FavorAsset,
    type TokenPool,
    fetchFavorAssets,
    fetchFxRate,
    fetchPools,
    fetchUserAssetIds,
} from "@/lib/favor";

import { useCurrentUser } from "@shared/hooks/use-current-user";

export type FavorPricing = {
    currency: FavorAsset;
    /** The pool prices are quoted from. */
    pool: TokenPool;
    /**
     * The pool a payment goes through. Null when the only pool is the user's
     * own: they pay from their wallet, and prices are still quoted from it.
     */
    payPool: TokenPool | null;
    /** Every pool the user does not own, deepest first. */
    otherPools: TokenPool[];
    /** Approximate value of `raw` tokens in the chosen currency. */
    value: (raw: bigint) => number;
};

/** `always` fetches even in Vanilla mode, for a view that quotes in Favor regardless. */
export function useFavorAssets({ always = false }: { always?: boolean } = {}) {
    const { mode } = useMode();
    const { data: user } = useCurrentUser();
    return useQuery({
        queryKey: ["favor", "assets"],
        enabled: (always || mode === "favor") && Boolean(user),
        queryFn: fetchFavorAssets,
        staleTime: 5 * 60_000,
    });
}

/**
 * The assets worth offering as a currency: those the user has a credit line
 * or a balance in. The chosen currency stays listed even if it no longer
 * qualifies, so the picker still shows it.
 */
export function useUserFavorAssets({ always = false }: { always?: boolean } = {}) {
    const { mode, currencyId } = useMode();
    const { data: user } = useCurrentUser();
    const assets = useFavorAssets({ always });
    const used = useQuery({
        queryKey: ["favor", "user-assets", user],
        enabled: (always || mode === "favor") && Boolean(user),
        queryFn: () => fetchUserAssetIds(user!),
        staleTime: 60_000,
    });
    const data =
        assets.data && used.data
            ? assets.data.filter((a) => used.data.has(a.id) || a.id === currencyId)
            : undefined;
    return {
        data,
        error: assets.error ?? used.error,
        isLoading: assets.isLoading || used.isLoading,
    };
}

/**
 * Prices the social token in the user's Favor currency, from the deepest
 * pool's marginal price and one FX quote. Shown values are estimates. A
 * payment is quoted exactly when it is made. Off in Vanilla mode, unless
 * `always` is set; then, with no currency chosen, it quotes in the pool's
 * own asset.
 */
export function useFavorPricing({ always = false }: { always?: boolean } = {}): {
    pricing: FavorPricing | null;
    isLoading: boolean;
    error: string | null;
} {
    const { mode, currencyId } = useMode();
    const { data: user } = useCurrentUser();
    const { data: config } = useConfig();
    const assets = useFavorAssets({ always });
    const chosen = assets.data?.find((a) => a.id === currencyId) ?? null;
    const tokenId = config?.tokenId ?? null;
    const precision = config?.precision ?? 4;
    const active = (always || mode === "favor") && Boolean(user) && tokenId !== null;

    const pools = useQuery({
        queryKey: ["favor", "pools", user, tokenId],
        enabled: active && Boolean(assets.data),
        queryFn: () => fetchPools(user!, tokenId!, precision, assets.data!),
        refetchInterval: 60_000,
    });
    const pool = pools.data?.price;
    const currency = chosen ?? (currencyId === null ? (pool?.asset ?? null) : null);
    const fx = useQuery({
        queryKey: ["favor", "fx", user, pool?.owner, pool?.asset.id, currency?.id],
        enabled: active && Boolean(pool && currency),
        queryFn: () => fetchFxRate(user!, pool!, currency!),
        refetchInterval: 60_000,
    });

    if (!active) return { pricing: null, isLoading: false, error: null };
    if (assets.data && currencyId !== null && !chosen) {
        return { pricing: null, isLoading: false, error: "That currency is not in Favor." };
    }
    const failure = assets.error ?? pools.error ?? fx.error;
    if (failure) {
        return { pricing: null, isLoading: false, error: failure.message };
    }
    if (pools.data === null) {
        return { pricing: null, isLoading: false, error: "No Favor pool trades this token yet." };
    }
    if (!pools.data || !currency || fx.data === undefined) {
        return { pricing: null, isLoading: true, error: null };
    }

    const p = pools.data.price;
    const rate = fx.data;
    // Marginal price: pool asset per token, then that asset in the chosen currency.
    const perToken =
        rawToNumber(p.reserveFavor, p.asset.precision) /
        rawToNumber(p.reserveTokens, precision);
    return {
        pricing: {
            currency,
            pool: p,
            payPool: pools.data.pay,
            otherPools: pools.data.others,
            value: (raw) => rawToNumber(raw, precision) * perToken * rate,
        },
        isLoading: false,
        error: null,
    };
}
