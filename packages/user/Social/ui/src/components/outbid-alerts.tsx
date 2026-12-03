import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { usePriceLabel } from "@/components/price";
import { usePaidAction } from "@/hooks/use-pay";
import { useRefreshSocial } from "@/hooks/use-social";
import { outbidPayout, paidFromRefund } from "@/lib/amount";
import { type Outbid, fetchOutbids, fetchPost } from "@/lib/graphql";
import { social } from "@/lib/plugin";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { toast } from "@shared/shadcn/ui/sonner";

/** At most this many toasts at once; more become one summary. */
const MAX_TOASTS = 3;

const seenKey = (user: string) => `social-outbid-seen-${user}`;

function readSeen(user: string): bigint | null {
    try {
        const raw = localStorage.getItem(seenKey(user));
        return raw === null ? null : BigInt(raw);
    } catch {
        return null;
    }
}

function writeSeen(user: string, cursor: bigint) {
    localStorage.setItem(seenKey(user), cursor.toString());
}

function snippet(body: string): string {
    const line = body.replace(/\s+/g, " ").trim();
    return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

/**
 * Toasts when someone outbids you, with a button to bid again at the new
 * price. Watches the `outbid` events for the signed-in user. The first time on
 * a device it starts from now; after that it also catches outbids from while
 * the app was closed, as long as the auction is still open. Mount it once.
 */
export function OutbidAlerts() {
    const { data: user } = useCurrentUser();
    const label = usePriceLabel();
    const refresh = useRefreshSocial();
    const bid = usePaidAction<bigint>({
        run: (id, amount, favor) => social.bid(id, amount, favor),
        loading: "Bidding",
        success: "You hold this bid again",
    });
    const outbids = useQuery({
        queryKey: ["social", "outbids", user],
        enabled: Boolean(user),
        queryFn: () => fetchOutbids(user!),
        refetchInterval: 10_000,
    });

    // The effect below should run on new data only, not on every render.
    const latest = useRef({ label, mutate: bid.mutate, refresh });
    latest.current = { label, mutate: bid.mutate, refresh };
    const seen = useRef<{ user: string; cursor: bigint } | null>(null);

    useEffect(() => {
        if (!user || !outbids.data) return;
        const newest = outbids.data.at(-1)?.cursor ?? 0n;
        if (seen.current?.user !== user) {
            const stored = readSeen(user);
            seen.current = { user, cursor: stored ?? newest };
            // First time on this device: nothing from before counts as news.
            if (stored === null) {
                writeSeen(user, newest);
                return;
            }
        }
        const fresh = outbids.data.filter((o) => o.cursor > seen.current!.cursor);
        if (fresh.length === 0) return;
        seen.current = { user, cursor: newest };
        writeSeen(user, newest);
        latest.current.refresh();
        void announce(user, fresh, latest.current);
    }, [user, outbids.data]);

    return null;
}

/**
 * One toast per post, for auctions still open, saying what being outbid
 * earned: each refund less what was paid for it, plus the author cut when it
 * is the user's own post. Outbid twice on one post adds up.
 */
async function announce(
    user: string,
    fresh: Outbid[],
    tools: {
        label: (raw: bigint) => string;
        mutate: (v: { args: bigint; raw: bigint }) => void;
    },
) {
    const byPost = new Map<string, Outbid[]>();
    for (const o of fresh) {
        const key = o.id.toString();
        byPost.set(key, [...(byPost.get(key) ?? []), o]);
    }
    const posts = await Promise.all(
        [...byPost.values()].map(async (all) => {
            const post = await fetchPost(all[0].id);
            const isAuthor = post?.author === user;
            let received = 0n;
            let profit = 0n;
            for (const o of all) {
                const payout = outbidPayout(paidFromRefund(o.refund), isAuthor);
                received += payout.received;
                profit += payout.profit;
            }
            return { o: all[all.length - 1], post, received, profit };
        }),
    );
    const live = posts.filter(
        ({ post }) => post && post.auctionOpen && post.holder !== user && post.nextBid !== null,
    );
    if (live.length === 0) return;

    if (live.length > MAX_TOASTS) {
        const profit = live.reduce((sum, p) => sum + p.profit, 0n);
        toast(`You were outbid on ${live.length} posts`, {
            id: "outbid-summary",
            description:
                profit > 0n
                    ? `You earned ${tools.label(profit)}. Open a post to bid again.`
                    : "Open a post to bid again.",
            duration: 15_000,
        });
        return;
    }

    for (const { o, post, received, profit } of live) {
        const rebid = async () => {
            const now = await fetchPost(o.id);
            if (!now || !now.auctionOpen || now.nextBid === null) {
                toast.error("That auction has closed.");
            } else if (now.holder === user) {
                toast.info("You already hold it.");
            } else {
                tools.mutate({ args: o.id, raw: now.nextBid });
            }
        };
        const earned =
            profit > 0n
                ? `You earned ${tools.label(profit)}. ${tools.label(received)} is back in your wallet.`
                : received > 0n
                  ? `You got your ${tools.label(received)} back.`
                  : "You paid nothing for it, so nothing came back.";
        toast(`${o.bidder} outbid you`, {
            id: `outbid-${o.cursor}`,
            description: `${earned} “${snippet(post!.body)}”`,
            duration: 20_000,
            action: {
                label: `Bid again · ${tools.label(post!.nextBid!)}`,
                onClick: () => void rebid(),
            },
        });
    }
}
