import { useMutation } from "@tanstack/react-query";

import { useFavorPricing } from "@/hooks/use-favor-pricing";
import { useMode } from "@/hooks/use-mode";
import { useConfig, useRefreshSocial } from "@/hooks/use-social";
import { formatTokens, rawToDecimal } from "@/lib/amount";
import { planFavorPayment } from "@/lib/favor";
import { fetchWallet } from "@/lib/graphql";
import type { FavorPayment } from "@/lib/plugin";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { toast } from "@shared/shadcn/ui/sonner";

/**
 * Runs a social action that pays `raw` tokens. In Favor mode the payment is
 * quoted in the user's currency and made with a Favor `path_cash` in the same
 * transaction. In Vanilla mode, or for a free action, it is paid in tokens:
 * what social owes the user first, then their wallet. So is a Favor-mode
 * payment by the owner of the only pool: Favor cannot sell them their own.
 */
export function usePaidAction<T>(p: {
    run: (args: T, amount: string, favor?: FavorPayment) => Promise<unknown>;
    loading: string;
    success: string;
    onSuccess?: () => void;
}) {
    const { mode } = useMode();
    const { data: config } = useConfig();
    const { data: user } = useCurrentUser();
    const { pricing, error: pricingError } = useFavorPricing();
    const refresh = useRefreshSocial();

    return useMutation({
        mutationFn: async ({ args, raw }: { args: T; raw: bigint }) => {
            if (!config || config.tokenId === null) {
                throw new Error("Social is not set up yet: it has no token.");
            }
            const amount = rawToDecimal(raw, config.precision);
            let favor: FavorPayment | undefined;
            if (mode === "favor" && raw > 0n) {
                if (!pricing || !user) {
                    throw new Error(pricingError ?? "Favor prices are not ready.");
                }
                if (pricing.payPool) {
                    favor = await planFavorPayment({
                        user,
                        pool: pricing.payPool,
                        currency: pricing.currency,
                        tokenId: config.tokenId,
                        tokenPrecision: config.precision,
                        tokens: raw,
                    });
                } else {
                    const wallet = await fetchWallet(user);
                    const held = wallet.balance + wallet.owed;
                    if (held < raw) {
                        throw new Error(
                            `You run the only Favor pool for this token, so this is paid from your tokens: you have ${formatTokens(held, config.precision)} of the ${formatTokens(raw, config.precision)} needed.`,
                        );
                    }
                }
            }
            await p.run(args, amount, favor);
        },
        onMutate: () => toast.loading(p.loading, { id: p.loading }),
        onSuccess: () => {
            toast.success(p.success, { id: p.loading });
            refresh();
            p.onSuccess?.();
        },
        onError: (e: unknown) => {
            const message =
                e && typeof e === "object" && "message" in e
                    ? String((e as { message: unknown }).message)
                    : String(e);
            toast.error(message, { id: p.loading });
            refresh();
        },
    });
}
