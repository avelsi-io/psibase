import { Gavel, Ticket, Trophy } from "lucide-react";

import { Price, usePriceLabel } from "@/components/price";
import { usePaidAction } from "@/hooks/use-pay";
import { outbidPayout } from "@/lib/amount";
import type { Post } from "@/lib/graphql";
import { social } from "@/lib/plugin";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { cn } from "@shared/lib/utils";
import { Button } from "@shared/shadcn/ui/button";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@shared/shadcn/ui/tooltip";

/**
 * Bids the post's next price. The holder sees the same button, tinted and
 * with a ticket, since they cannot outbid themselves; the layout does not
 * move when a bid lands. While a bid is in flight the gavel knocks and a
 * shimmer sweeps the button. The price rolls up when a bid raises it.
 */
export function BidButton({ post }: { post: Post }) {
    const { data: user } = useCurrentUser();
    const label = usePriceLabel();
    const bid = usePaidAction<bigint>({
        run: (id, amount, favor) => social.bid(id, amount, favor),
        loading: "Bidding",
        success: "You hold this bid",
    });

    const nextBid = post.nextBid;
    if (!post.auctionOpen || nextBid === null) {
        // Bidding is over: show what it went for, where the button was.
        return (
            <span
                className="text-foreground inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm"
                title={post.auctionOpen ? "Too high to bid on again" : "Final price"}
            >
                <Trophy className="size-4 text-amber-500" />
                <Price raw={post.price} className="font-semibold tabular-nums" />
            </span>
        );
    }
    const held = Boolean(user) && post.holder === user;
    // A reply is free, so its first bid has nothing to refund and is all platform fee.
    const unbidReply = post.parent !== 0n && post.bids === 0;
    // The holder paid the current price. Matches the service's split.
    const payout = outbidPayout(post.price, post.author === user);
    const earned =
        payout.profit > 0n
            ? `, earning you ${label(payout.profit)}`
            : ", the same as you paid";

    const tip = !user
        ? "Sign in to bid."
        : held && unbidReply
          ? `Your reply was free. The first bid on it costs ${label(nextBid)}.`
          : held && post.price === 0n
            ? "You paid nothing for this, so being outbid pays nothing back."
            : held
            ? `You will receive ${label(payout.received)} if outbid${earned}`
            : unbidReply
              ? "Be the first to back this reply. If someone outbids you, you get 110% of your bid back."
              : "If someone outbids you, you get 110% of your bid back.";

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                {/* A disabled button gets no pointer events, so the tooltip hangs off this. */}
                <span
                    className="inline-flex"
                    tabIndex={held || !user ? 0 : -1}
                    onClick={(event) => event.stopPropagation()}
                >
                    <Button
                        size="sm"
                        variant="outline"
                        className={cn(
                            "relative overflow-hidden rounded-full transition-colors",
                            held &&
                                "border-emerald-500/50 bg-emerald-500/10 text-emerald-700 disabled:opacity-100 dark:text-emerald-400",
                            bid.isPending && "border-primary/60 disabled:opacity-100",
                        )}
                        disabled={!user || held || bid.isPending}
                        aria-busy={bid.isPending}
                        aria-label={held ? "You hold this" : undefined}
                        onClick={(event) => {
                            event.stopPropagation();
                            bid.mutate({ args: post.id, raw: nextBid });
                        }}
                    >
                        {bid.isPending && (
                            <span
                                aria-hidden
                                className="animate-bid-shimmer pointer-events-none absolute inset-0"
                            />
                        )}
                        {held ? (
                            <Ticket />
                        ) : (
                            <Gavel className={cn(bid.isPending && "animate-gavel-knock")} />
                        )}
                        <Price raw={nextBid} className="tabular-nums" />
                    </Button>
                </span>
            </TooltipTrigger>
            <TooltipContent>{tip}</TooltipContent>
        </Tooltip>
    );
}
