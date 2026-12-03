import { useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchConfig, fetchWallet } from "@/lib/graphql";

import { useCurrentUser } from "@shared/hooks/use-current-user";

export function useConfig() {
    return useQuery({ queryKey: ["social", "config"], queryFn: fetchConfig });
}

/** The user's token balance and what social has credited them. */
export function useWallet() {
    const { data: user } = useCurrentUser();
    return useQuery({
        queryKey: ["social", "wallet", user],
        enabled: Boolean(user),
        queryFn: () => fetchWallet(user!),
        refetchInterval: 15_000,
    });
}

/** Refetches everything social shows, after a transaction. */
export function useRefreshSocial() {
    const client = useQueryClient();
    return () => client.invalidateQueries({ queryKey: ["social"] });
}
