import { useQuery } from "@tanstack/react-query";

import { observe } from "@/lib/coordinator";
import type { Observations } from "@/lib/stage";

import { useBridge } from "./use-bridge";

/// What the Bitcoin source currently reports about these transactions.
export function useObservations(txids: string[]): Observations {
    const { source } = useBridge();
    const { data } = useQuery({
        queryKey: ["btcbridge", "observe", source.url, txids],
        enabled: !!source.url && txids.length > 0,
        refetchInterval: 20000,
        queryFn: async () => {
            const out: Observations = new Map();
            for (const txid of txids) out.set(txid, await observe(source.esplora, txid));
            return out;
        },
    });
    return data ?? new Map();
}
