import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { bridge } from "@/lib/api";
import type { Coordinator } from "@/lib/coordinator";
import { type LiveSnapshot, isLive } from "@/lib/types";

import { useCurrentUser } from "@shared/hooks/use-current-user";

import { useBitcoinSource } from "./use-bitcoin-source";

export const snapshotKey = (owner: string | null | undefined) =>
    ["btcbridge", "snapshot", owner ?? null] as const;

export const snapshotQuery = (owner: string | null | undefined) => ({
    queryKey: snapshotKey(owner),
    queryFn: () => bridge.snapshot(owner),
});

export const useSnapshot = (owner: string | null | undefined, enabled = true) =>
    useQuery({ ...snapshotQuery(owner), enabled, refetchInterval: 5000 });

/// The connected account, the bridge's state for it, the Bitcoin source for the bridge's network,
/// and a coordinator for the public actions.
export const useBridge = () => {
    const queryClient = useQueryClient();
    const { data: user, isPending: isUserPending } = useCurrentUser();
    const snapshot = useSnapshot(user, !isUserPending);
    const network =
        snapshot.data?.policy?.network ?? snapshot.data?.relay?.network;
    const source = useBitcoinSource(network);
    const account = user ?? "";

    const coordinator = useCallback(
        (progress?: (message: string) => void): Coordinator => ({
            account,
            esplora: source.esplora,
            progress,
            load: async (): Promise<LiveSnapshot> => {
                const s = await queryClient.fetchQuery({
                    ...snapshotQuery(account || null),
                    staleTime: 0,
                });
                if (!isLive(s)) throw Error("BTC Bridge has not been initialized.");
                return s;
            },
        }),
        [account, source.esplora, queryClient],
    );

    const refresh = useCallback(
        () => queryClient.invalidateQueries({ queryKey: ["btcbridge"] }),
        [queryClient],
    );

    const live = isLive(snapshot.data) ? snapshot.data : undefined;
    return { user, isUserPending, snapshot, live, network, source, coordinator, refresh };
};
