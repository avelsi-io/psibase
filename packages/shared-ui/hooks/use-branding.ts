import type { QueryOptions } from "./types";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { readCached, writeCached } from "@shared/lib/local-cache";
import QueryKey from "@shared/lib/query-keys";
import { supervisor } from "@shared/lib/supervisor";

const BRANDING_CACHE_KEY = "branding";

export const queryBranding = queryOptions({
    queryKey: QueryKey.branding(),
    initialData: () => readCached<string>(BRANDING_CACHE_KEY),
    initialDataUpdatedAt: 0,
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
