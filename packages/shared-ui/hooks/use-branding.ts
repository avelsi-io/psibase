import type { QueryOptions } from "./types";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { readCachedEntry, writeCached } from "@shared/lib/local-cache";
import QueryKey from "@shared/lib/query-keys";
import { supervisor } from "@shared/lib/supervisor";

const BRANDING_CACHE_KEY = "branding";
const BRANDING_STALE_TIME_MS = 60 * 60 * 1000;

export const queryBranding = queryOptions({
    queryKey: QueryKey.branding(),
    initialData: () => readCachedEntry<string>(BRANDING_CACHE_KEY)?.value,
    initialDataUpdatedAt: () =>
        readCachedEntry<string>(BRANDING_CACHE_KEY)?.savedAt ?? 0,
    staleTime: BRANDING_STALE_TIME_MS,
    queryFn: async () => {
        try {
            const res = await supervisor.functionCall({
                service: "branding",
                intf: "queries",
                method: "getNetworkName",
                params: [],
            });
            const name = z.string().parse(res);
            if (name) writeCached(BRANDING_CACHE_KEY, name);
            return name;
        } catch (error) {
            console.error("Error getting network branding", error);
            throw error;
        }
    },
});

export const useBranding = (
    options?: QueryOptions<
        string,
        Error,
        string,
        ReturnType<typeof QueryKey.branding>
    >,
) => {
    const queryOptions = options ?? {};
    return useQuery({ ...queryBranding, ...queryOptions });
};
