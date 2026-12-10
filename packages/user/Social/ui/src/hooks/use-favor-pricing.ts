import { useQuery } from "@tanstack/react-query";

import { useMode } from "@/hooks/use-mode";
import { useConfig } from "@/hooks/use-social";
import { rawToNumber } from "@/lib/amount";
import {
    type FavorAsset,
    fetchFavorAssets,
    fetchFavorPriceQuote,
    fetchUserAssetIds,
} from "@/lib/favor";

import { useCurrentUser } from "@shared/hooks/use-current-user";

export type FavorPricing = {
    currency: FavorAsset;
    /**
     * True when a reachable non-owned pool can pay fees/bids and cash out.
     * False when the user runs the only pool: prices are still quoted from it,
     * and they pay with tokens they hold.
     */
    canPayWithFavor: boolean;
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
 * Prices the social token in the user's Favor currency via Favor's
 * `tokenSwapPlan`, supporting both direct neighbour pools and multi-hop routed
 * pools. Off in Vanilla mode unless `always` is set.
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
    const invalidCurrency = Boolean(assets.data && currencyId !== null && !chosen);

    const quote = useQuery({
        queryKey: ["favor", "price-quote", user, tokenId, chosen?.id ?? null],
        enabled: active && Boolean(assets.data) && !invalidCurrency,
        queryFn: () =>
            fetchFavorPriceQuote({
                user: user!,
                tokenId: tokenId!,
                tokenPrecision: precision,
                currency: chosen,
                assets: assets.data!,
            }),
        refetchInterval: 60_000,
    });

    if (!active) return { pricing: null, isLoading: false, error: null };
    if (invalidCurrency) {
        return { pricing: null, isLoading: false, error: "That currency is not in Favor." };
    }
    const failure = assets.error ?? quote.error;
    if (failure) {
        return { pricing: null, isLoading: false, error: failure.message };
    }
    if (!quote.data) {
        return { pricing: null, isLoading: true, error: null };
    }

    const { currency, perToken, canPayWithFavor } = quote.data;
    return {
        pricing: {
            currency,
            canPayWithFavor,
            value: (raw) => rawToNumber(raw, precision) * perToken,
        },
        isLoading: false,
        error: null,
    };
}
