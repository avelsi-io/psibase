import { ExternalLink, Megaphone } from "lucide-react";

import { Price } from "@/components/price";
import { formatCountdown, useNow } from "@/hooks/use-now";
import type { Ad, Post } from "@/lib/graphql";

export type AdPhase = "contest" | "live" | "free";

/** The ad slot's phase now. Worked out from its times, so it ticks over without a refetch. */
export function adPhase(ad: Ad | null, now: number): AdPhase {
    if (!ad) return "free";
    if (now < ad.contestEndsAt) return "contest";
    if (now < ad.liveUntil) return "live";
    return "free";
}

function linkHost(link: string): string {
    try {
        return new URL(link).host;
    } catch {
        return link;
    }
}

export function AdLink({ link }: { link: string }) {
    return (
        <a
            href={link}
            target="_blank"
            rel="noopener noreferrer nofollow sponsored"
            className="inline-flex items-center gap-1 font-medium hover:underline"
            onClick={(event) => event.stopPropagation()}
        >
            {linkHost(link)}
            <ExternalLink className="size-3" />
        </a>
    );
}

/** A post's live ad, or the contest for its slot. Nothing when the slot is free. */
export function AdLine({ post }: { post: Post }) {
    // Only posts that have had an ad run a clock.
    return post.ad ? <AdLineFor ad={post.ad} /> : null;
}

function AdLineFor({ ad }: { ad: Ad }) {
    const now = useNow();
    const phase = adPhase(ad, now);
    if (phase === "free") return null;

    if (phase === "contest") {
        return (
            <p className="text-muted-foreground mt-2 flex items-center gap-1.5 text-xs">
                <Megaphone className="size-3.5" />
                Ad slot up for grabs: {ad.advertiser} leads at{" "}
                <Price raw={ad.bid} className="text-foreground font-medium" /> ·{" "}
                {formatCountdown(ad.contestEndsAt, now)} left
            </p>
        );
    }
    return (
        <div className="bg-muted/40 mt-2 rounded-2xl border px-3 py-2 text-sm">
            <div className="text-muted-foreground mb-0.5 flex items-center gap-1.5 text-xs">
                <Megaphone className="size-3.5" />
                Sponsored by {ad.advertiser}
            </div>
            <p className="break-words">{ad.text}</p>
            {ad.link && (
                <div className="mt-1 text-xs">
                    <AdLink link={ad.link} />
                </div>
            )}
        </div>
    );
}

/** "ends in 3d 4h", "won by bob", "owned by carol". */
export function AuctionStatus({ post }: { post: Post }) {
    const now = useNow(post.auctionEndsAt - Date.now() < 3_600_000 ? 1000 : 60_000);
    const open = now < post.auctionEndsAt;
    if (open) return <>ends in {formatCountdown(post.auctionEndsAt, now)}</>;
    if (post.owner) return <>owned by {post.owner}</>;
    return <>won by {post.holder}</>;
}
