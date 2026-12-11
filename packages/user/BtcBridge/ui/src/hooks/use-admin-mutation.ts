import { useMutation, useQueryClient } from "@tanstack/react-query";

import { siblingUrl } from "@psibase/common-lib";

import { callAdmin } from "@/lib/plugin";

import { checkLastTx } from "@shared/lib/staging/check-staging";
import { toast } from "@shared/shadcn/ui/sonner";

/// An administrative action, proposed by the connected account on behalf of `signhash`,
/// `btcbridge` or `btcrelay`. It runs at once if that account alone satisfies the service
/// account's auth; otherwise it waits in Config's pending transactions for the other approvals.
export function useAdminMutation<TVariables>(
    method: string,
    params: (variables: TVariables) => Promise<unknown[]> | unknown[],
    messages: { loading: string; success: string },
) {
    const queryClient = useQueryClient();
    return useMutation<void, Error, TVariables, string | number>({
        mutationKey: ["btcbridge", "admin", method],
        onMutate: () => toast.loading(messages.loading),
        mutationFn: async (variables) => {
            await callAdmin(method, await params(variables));
        },
        onSuccess: async (_data, _variables, id) => {
            const last = await checkLastTx().catch(() => null);
            if (last?.type === "awaiting")
                toast.success(messages.success, {
                    id,
                    description: "Proposed. It runs once the service account's owners approve it.",
                    action: {
                        label: "View",
                        onClick: () =>
                            window.open(siblingUrl(null, "config", `/pending-transactions/${last.stagedId}`), "_blank"),
                    },
                });
            else toast.success(messages.success, { id, description: "Change is live." });
        },
        onError: (error, _variables, id) => toast.error("Not done", { id, description: error.message }),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ["btcbridge"] }),
    });
}
