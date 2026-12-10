import type { QueryOptions } from "./types";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { readCached, writeCached } from "@shared/lib/local-cache";
import QueryKey from "@shared/lib/query-keys";

const CHAIN_ID_CACHE_KEY = "chainId";

export const queryChainId = queryOptions({
    queryKey: QueryKey.chainId(),
    initialData: () => readCached<string>(CHAIN_ID_CACHE_KEY) ?? "",
    initialDataUpdatedAt: () =>
        readCached<string>(CHAIN_ID_CACHE_KEY) ? Date.now() : 0,
    staleTime: Infinity,
    queryFn: async () => {
        const res = await fetch("/common/chainid");
        const json = await res.json();
        const chainId = z.string().parse(json);
        if (chainId) writeCached(CHAIN_ID_CACHE_KEY, chainId);
        return chainId;
    },
});

export const useChainId = (
    options?: QueryOptions<
        string,
        Error,
        string,
        ReturnType<typeof QueryKey.chainId>
    >,
) => {
    const queryOptions = options ?? {};
    return useQuery({ ...queryChainId, ...queryOptions });
};
