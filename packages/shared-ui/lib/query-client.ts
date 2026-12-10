import { QueryClient } from "@tanstack/react-query";

import { isSessionExpiredError } from "@shared/lib/session-expired";

export const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 15_000,
            refetchOnWindowFocus: false,
            retry: (failureCount, error) =>
                !isSessionExpiredError(error) && failureCount < 3,
        },
    },
});
