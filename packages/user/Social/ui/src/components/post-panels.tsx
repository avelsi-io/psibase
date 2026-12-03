import { useQuery } from "@tanstack/react-query";
import { Gavel, Megaphone, Trophy } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import { InfoTip } from "@/components/info-tip";
import { AdLink, adPhase } from "@/components/post-ad";
import { Price, usePriceLabel } from "@/components/price";
import { formatCountdown, useNow } from "@/hooks/use-now";
import { usePaidAction } from "@/hooks/use-pay";
import { useRefreshSocial } from "@/hooks/use-social";
import { type Post, fetchAdSettings, fetchEarned } from "@/lib/graphql";
import { social } from "@/lib/plugin";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { toast } from "@shared/shadcn/ui/sonner";
import { Textarea } from "@shared/shadcn/ui/textarea";

const MAX_AD_TEXT = 140;
const MAX_AD_LINK = 200;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/**
 * The post's auction in one line under it: the countdown while open, then who
 * won or owns it. The rules are in a tooltip that links to the About page.
 * Once it has closed, the owner gets a Collect button for any ad proceeds;
 * the ad dialog shows what a post has earned.
 */
export function AuctionBar({ post }: { post: Post }) {
    const now = useNow();
    const { data: user } = useCurrentUser();
    const refresh = useRefreshSocial();
    const [pending, setPending] = useState(false);
    const earned = useQuery({
        queryKey: ["social", "earned", post.id.toString()],
        queryFn: () => fetchEarned(post.id),
        refetchInterval: 15_000,
    });
    const open = now < post.auctionEndsAt;
    const proceeds = earned.data ?? 0n;
    // Collecting mints the NFT first if needed, so the winner can collect at once.
    const canCollect =
        !open && Boolean(user) && (post.owner ? post.owner === user : post.holder === user);

    const act = async (action: () => Promise<unknown>, success: string) => {
        setPending(true);
        try {
            await action();
            toast.success(success);
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3 text-[15px]">
            <span className="flex items-center gap-1.5">
                {open ? (
                    <Gavel className="text-muted-foreground size-4" />
                ) : (
                    <Trophy className="size-4 text-amber-500" />
                )}
                {open ? (
                    <>
                        Auction ends in{" "}
                        <span className="font-bold tabular-nums">
                            {formatCountdown(post.auctionEndsAt, now)}
                        </span>
                    </>
                ) : post.owner ? (
                    <>
                        Owned by <span className="font-bold">{post.owner}</span>
                        {post.nftId !== null && (
                            <span className="text-muted-foreground">· NFT #{post.nftId}</span>
                        )}
                    </>
                ) : (
                    <>
                        Won by <span className="font-bold">{post.holder}</span>
                    </>
                )}
                <InfoTip label="How auctions work">
                    <p>
                        Every post is up for auction for 7 days. Whoever holds it when the
                        auction ends wins its NFT, and with it the post's ad proceeds. A bid in
                        the last 10 minutes pushes the end out to 10 minutes after it.
                    </p>
                    <Link to="/about" className="mt-1 inline-block font-semibold underline">
                        About auctions
                    </Link>
                </InfoTip>
            </span>
            <span className="ml-auto flex gap-2">
                {!open && !post.owner && user && (
                    <Button
                        size="sm"
                        variant="outline"
                        className="rounded-full"
                        disabled={pending}
                        onClick={() => act(() => social.settle(post.id), "NFT minted")}
                    >
                        Mint NFT
                    </Button>
                )}
                {canCollect && proceeds > 0n && (
                    <Button
                        size="sm"
                        className="rounded-full font-bold"
                        disabled={pending}
                        onClick={() =>
                            act(() => social.collectProceeds(post.id), "Proceeds collected")
                        }
                    >
                        Collect <Price raw={proceeds} />
                    </Button>
                )}
            </span>
        </div>
    );
}

/**
 * The post's ad slot: what is running or being contested, and a form to bid
 * for it. A free slot opens a one minute contest at the network ad price; an
 * outbid pays 110% and runs it another minute; the winner runs for an hour.
 */
export function AdDialog({
    post,
    open,
    onOpenChange,
}: {
    post: Post;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const now = useNow();
    const { data: user } = useCurrentUser();
    const label = usePriceLabel();
    const [text, setText] = useState("");
    const [link, setLink] = useState("");
    const settings = useQuery({
        queryKey: ["social", "ad-settings"],
        queryFn: fetchAdSettings,
        enabled: open,
        refetchInterval: open ? 15_000 : false,
    });
    const earned = useQuery({
        queryKey: ["social", "earned", post.id.toString()],
        queryFn: () => fetchEarned(post.id),
        enabled: open,
    });
    const advertise = usePaidAction<{ text: string; link: string | null }>({
        run: (args, amount, favor) => social.advertise(post.id, args.text, args.link, amount, favor),
        loading: "Bidding for the ad slot",
        success: "Your ad leads the contest",
        onSuccess: () => {
            setText("");
            setLink("");
            onOpenChange(false);
        },
    });

    const ad = post.ad;
    const phase = adPhase(ad, now);
    const price = phase === "contest" ? (ad?.nextBid ?? null) : (settings.data?.price ?? null);
    const leading = phase === "contest" && ad?.advertiser === user;

    const textBytes = utf8Bytes(text);
    const linkValue = link.trim();
    const linkOk =
        linkValue === "" ||
        (/^https?:\/\/\S+$/.test(linkValue) && utf8Bytes(linkValue) <= MAX_AD_LINK);
    const canBid =
        Boolean(user) &&
        phase !== "live" &&
        !leading &&
        price !== null &&
        text.trim().length > 0 &&
        textBytes <= MAX_AD_TEXT &&
        linkOk &&
        !advertise.isPending;

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-h-[90vh] overflow-y-auto rounded-2xl">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Megaphone className="size-5" />
                        Advertise on this post
                    </DialogTitle>
                    <DialogDescription>
                        Your ad shows under the post for an hour. 80% of what you pay goes to
                        the post's NFT holder and 10% to its author.
                        {earned.data !== undefined && earned.data > 0n && (
                            <>
                                {" "}
                                Ads have earned this post <Price raw={earned.data} /> so far.
                            </>
                        )}
                    </DialogDescription>
                </DialogHeader>

                {ad && phase === "live" && (
                    <div className="bg-muted/50 rounded-xl border px-3 py-2 text-sm">
                        <p className="text-muted-foreground text-xs">
                            Sponsored by {ad.advertiser} for <Price raw={ad.bid} /> · runs another{" "}
                            {formatCountdown(ad.liveUntil, now)}
                        </p>
                        <p className="break-words">{ad.text}</p>
                        {ad.link && (
                            <p className="text-xs">
                                <AdLink link={ad.link} />
                            </p>
                        )}
                    </div>
                )}
                {ad && phase === "contest" && (
                    <p className="text-sm">
                        <span className="font-bold">{ad.advertiser}</span> leads at{" "}
                        <Price raw={ad.bid} className="font-bold" />. If nobody outbids them in{" "}
                        <span className="font-bold tabular-nums">
                            {formatCountdown(ad.contestEndsAt, now)}
                        </span>
                        , their ad runs for an hour.
                    </p>
                )}
                <p className="text-muted-foreground text-sm">
                    {phase === "live"
                        ? `The slot is taken. It opens again in ${formatCountdown(ad!.liveUntil, now)}.`
                        : phase === "contest"
                          ? leading
                              ? "You lead. Someone else has to outbid you."
                              : `Outbid them for ${price === null ? "…" : label(price)}. They get their bid back, and everyone gets another minute.`
                          : `The slot is free. Bidding opens a one minute contest at ${price === null ? "…" : label(price)}. Anyone can outbid at 110%.`}
                </p>

                {!user ? (
                    <p className="text-muted-foreground text-sm">Sign in to advertise.</p>
                ) : phase !== "live" && !leading ? (
                    <form
                        className="flex flex-col gap-3"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (!canBid || price === null) return;
                            advertise.mutate({
                                args: { text: text.trim(), link: linkValue || null },
                                raw: price,
                            });
                        }}
                    >
                        <div className="flex flex-col gap-1">
                            <Label htmlFor="ad-text">Ad</Label>
                            <Textarea
                                id="ad-text"
                                value={text}
                                onChange={(event) => setText(event.target.value)}
                                placeholder="What should people see on this post?"
                                className="min-h-20 resize-none"
                            />
                            <span
                                className={`self-end text-xs tabular-nums ${textBytes > MAX_AD_TEXT ? "text-destructive" : "text-muted-foreground"}`}
                            >
                                {MAX_AD_TEXT - textBytes}
                            </span>
                        </div>
                        <div className="flex flex-col gap-1">
                            <Label htmlFor="ad-link">Link (optional)</Label>
                            <Input
                                id="ad-link"
                                value={link}
                                inputMode="url"
                                placeholder="https://"
                                onChange={(event) => setLink(event.target.value)}
                            />
                            {!linkOk && (
                                <span className="text-destructive text-xs">
                                    Use an http(s) link of up to {MAX_AD_LINK} characters.
                                </span>
                            )}
                        </div>
                        <Button
                            type="submit"
                            className="rounded-full font-bold"
                            disabled={!canBid}
                        >
                            {phase === "contest" ? "Outbid" : "Bid for the slot"}
                            {price !== null && ` · ${label(price)}`}
                        </Button>
                    </form>
                ) : null}
            </DialogContent>
        </Dialog>
    );
}
