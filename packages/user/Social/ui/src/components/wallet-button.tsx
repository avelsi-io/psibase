import { useQuery } from "@tanstack/react-query";
import { ArrowRightLeft, Wallet } from "lucide-react";
import { useState } from "react";

import { Price } from "@/components/price";
import { useFavorPricing } from "@/hooks/use-favor-pricing";
import { useConfig, useRefreshSocial, useWallet } from "@/hooks/use-social";
import { formatTokens, formatMoney, rawToDecimal } from "@/lib/amount";
import { planCashOut } from "@/lib/favor";
import { social } from "@/lib/plugin";

import { cn } from "@shared/lib/utils";
import { Button } from "@shared/shadcn/ui/button";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@shared/shadcn/ui/popover";
import { toast } from "@shared/shadcn/ui/sonner";

/**
 * The user's social tokens. It counts what is in their wallet and what social
 * has credited them (outbid refunds, author cuts), since both pay for posts
 * and bids. Cash out sells all of it for the currency prices are quoted in,
 * the way Favor's swap page sells tokens: into the pool in that asset that
 * pays the most.
 */
export function WalletButton({
    compact = false,
}: {
    /** For the phone top bar: just the icon on narrow screens. */
    compact?: boolean;
} = {}) {
    const [open, setOpen] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [pending, setPending] = useState(false);
    const { data: config } = useConfig();
    const { data: wallet } = useWallet();
    // Only reach for Favor once the wallet is open, so Vanilla mode stays quiet.
    const { pricing, error, isLoading } = useFavorPricing({ always: open });
    const refresh = useRefreshSocial();

    const total = wallet ? wallet.balance + wallet.owed : 0n;
    const tokenId = config?.tokenId ?? null;
    const precision = config?.precision ?? 4;
    // What you are quoting in: the picked currency, or the main pool's asset
    // while Tokens is picked.
    const target = pricing?.currency ?? null;
    const symbol = target?.symbol.toUpperCase();
    // Every pool the user does not own: one in `target` sells directly, any
    // other sells and routes the proceeds to `target`.
    const pools = pricing?.otherPools ?? [];

    const quote = useQuery({
        queryKey: [
            "social",
            "cash-out",
            target?.id,
            pools.map((p) => p.owner).join(","),
            tokenId,
            String(total),
        ],
        enabled: open && Boolean(target) && pools.length > 0 && tokenId !== null && total > 0n,
        queryFn: () => planCashOut(pools, tokenId!, total, target!.id),
        refetchInterval: 15_000,
    });

    if (!config || tokenId === null || !wallet) return null;

    const worth = pricing && total > 0n ? pricing.value(total) : null;
    const plan = quote.data;
    const pool = plan?.pool ?? null;
    const receive =
        plan && target ? `${rawToDecimal(plan.receive, target.precision)} ${symbol}` : null;


    const blocked =
        total === 0n
            ? "You have no tokens to cash out."
            : error
              ? `Cash out is unavailable: ${error}`
              : isLoading || !pricing || !target
                ? "Finding a Favor pool…"
                : pools.length === 0
                  ? "You run the only Favor pool for this token, so there is no one to cash out to."
                  : quote.error
                    ? `Cash out is unavailable: ${quote.error.message}`
                    : !plan
                      ? "Getting a quote…"
                      : null;

    const cashOut = async () => {
        if (!pool || !plan || !target) return;
        setPending(true);
        try {
            const amount = rawToDecimal(total, precision);
            if (plan.kind === "direct") {
                await social.cashOut(
                    pool.owner,
                    pool.asset.id,
                    amount,
                    rawToDecimal(plan.minFavor, target.precision),
                );
                toast.success(`Cashed out. ${pool.owner} owes you ${receive} in Favor.`);
            } else {
                await social.cashOutRouted(plan.route, amount, plan.minReturn);
                toast.success(`Cashed out. You have ${receive} more in Favor.`);
            }
            setConfirming(false);
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) setConfirming(false);
            }}
        >
            <PopoverTrigger asChild>
                <Button
                    variant="outline"
                    size="sm"
                    aria-label="Wallet"
                    className={cn("rounded-full", compact && "h-8 px-2.5")}
                >
                    <Wallet />
                    <Price
                        raw={total}
                        free={false}
                        className={cn("tabular-nums", compact && "hidden sm:inline")}
                    />
                </Button>
            </PopoverTrigger>
            <PopoverContent
                align="end"
                className="flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-4 rounded-2xl"
            >
                <div>
                    <p className="text-muted-foreground text-sm">Wallet</p>
                    <p className="text-2xl font-semibold tabular-nums">
                        {formatTokens(total, precision)}
                    </p>
                    {worth !== null && pricing && (
                        <p className="text-muted-foreground text-sm">
                            ≈ {pricing.currency.symbol.toUpperCase()} {formatMoney(worth)}
                        </p>
                    )}
                    <p className="text-muted-foreground mt-2 text-xs">
                        Spend them on posts, bids and ads. Refunds when you are outbid,
                        and your cut of bids and ads on your posts, land here.
                    </p>
                </div>

                {confirming && pool && receive ? (
                    <div className="flex flex-col gap-2">
                        <p className="text-sm">
                            Sell all {formatTokens(total, precision)} for{" "}
                            <span className="font-semibold">{receive}</span>.{" "}
                            {plan?.kind === "routed"
                                ? `The tokens sell into ${pool.owner}'s ${pool.asset.symbol.toUpperCase()} pool and Favor routes the proceeds to you in ${symbol}, all in one go.`
                                : `${pool.owner} will owe you that in Favor.`}
                        </p>
                        <div className="flex gap-2">
                            <Button
                                variant="outline"
                                className="flex-1"
                                disabled={pending}
                                onClick={() => setConfirming(false)}
                            >
                                Cancel
                            </Button>
                            <Button className="flex-1" disabled={pending} onClick={cashOut}>
                                {pending ? "Cashing out…" : "Confirm"}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="flex flex-col gap-2">
                        <Button
                            disabled={Boolean(blocked)}
                            onClick={() => setConfirming(true)}
                        >
                            <ArrowRightLeft />
                            {symbol ? `Cash out to ${symbol}` : "Cash out"}
                        </Button>
                        <p className="text-muted-foreground text-xs">
                            {blocked ??
                                (plan?.kind === "routed"
                                    ? `You get ${receive}, via ${pool!.owner}'s ${pool!.asset.symbol.toUpperCase()} pool.`
                                    : `You get ${receive} from ${pool!.owner}.`)}
                        </p>
                    </div>
                )}
            </PopoverContent>
        </Popover>
    );
}
