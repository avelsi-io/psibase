import { useMutation, useQueryClient } from "@tanstack/react-query";

import { toast } from "@shared/shadcn/ui/sonner";

/// A mutation that reports through a toast and refreshes the bridge's state when it settles.
export function useBridgeMutation<TVariables = void, TResult = unknown>(
    mutationFn: (variables: TVariables) => Promise<TResult>,
    messages: {
        loading: string;
        success: string | ((result: TResult) => string);
        error?: string;
    },
) {
    const queryClient = useQueryClient();
    return useMutation<TResult, Error, TVariables, string | number>({
        mutationFn,
        onMutate: () => toast.loading(messages.loading),
        onSuccess: (result, _variables, id) => {
            toast.success(
                typeof messages.success === "function" ? messages.success(result) : messages.success,
                { id },
            );
        },
        onError: (error, _variables, id) => {
            toast.error(messages.error ?? "Not done", { id, description: error.message });
        },
        onSettled: () => queryClient.invalidateQueries({ queryKey: ["btcbridge"] }),
    });
}
