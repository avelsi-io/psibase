import { Link2, Megaphone, MessageCircle, MoreHorizontal } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { BidButton } from "@/components/bid-button";
import { AdLine, AuctionStatus } from "@/components/post-ad";
import { AdDialog } from "@/components/post-panels";

import { RelativeTime } from "@/components/relative-time";
import type { Post } from "@/lib/graphql";

import { Avatar } from "@shared/components/avatar";
import { cn } from "@shared/lib/utils";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@shared/shadcn/ui/dropdown-menu";
import { toast } from "@shared/shadcn/ui/sonner";

/** The ⋯ menu on a post. Advertising opens the ad dialog. */
function PostMenu({ post, onAdvertise }: { post: Post; onAdvertise: () => void }) {
    const copyLink = async () => {
        const url = new URL(`/p/${post.id}`, location.origin).toString();
        try {
            await navigator.clipboard.writeText(url);
            toast.success("Link copied");
        } catch {
            toast.error("Could not copy the link");
        }
    };
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <button
                    type="button"
                    aria-label="More"
                    className="text-muted-foreground hover:bg-primary/10 hover:text-primary -my-1.5 -mr-2 rounded-full p-1.5 transition-colors"
                    onClick={(event) => event.stopPropagation()}
                >
                    <MoreHorizontal className="size-[18px]" />
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="end"
                className="min-w-52 rounded-xl"
                onClick={(event) => event.stopPropagation()}
            >
                <DropdownMenuItem onSelect={onAdvertise} className="gap-3 py-2.5 font-medium">
                    <Megaphone />
                    Advertise
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={copyLink} className="gap-3 py-2.5 font-medium">
                    <Link2 />
                    Copy link
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export function PostCard({
    post,
    showThread = false,
    linked = true,
}: {
    post: Post;
    showThread?: boolean;
    /** Clicking the card opens the post. */
    linked?: boolean;
}) {
    const navigate = useNavigate();
    const [advertising, setAdvertising] = useState(false);
    const open = () => linked && navigate(`/p/${post.id}`);

    return (
        <>
            <article
                className={cn(
                    "flex gap-3 border-b px-4 pt-3 pb-2",
                    linked && "hover:bg-muted/30 cursor-pointer transition-colors",
                )}
                onClick={open}
            >
                <Avatar account={post.author} className="size-10 shrink-0 border-0 shadow-none" />
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1 text-[15px]">
                        <span className="truncate font-bold">{post.author}</span>
                        <span className="text-muted-foreground shrink-0">·</span>
                        <span className="shrink-0">
                            <RelativeTime ms={post.createdAt} />
                        </span>
                        {showThread && (
                            <Link
                                to={`/t/${post.thread}`}
                                className="text-muted-foreground min-w-0 truncate text-sm hover:underline"
                                onClick={(event) => event.stopPropagation()}
                            >
                                · #{post.thread}
                            </Link>
                        )}
                        <span className="ml-auto pl-2">
                            <PostMenu post={post} onAdvertise={() => setAdvertising(true)} />
                        </span>
                    </div>
                    <p className="text-[15px] leading-5 break-words whitespace-pre-wrap">
                        {post.body}
                    </p>
                    <AdLine post={post} />
                    <div className="text-muted-foreground mt-2 flex items-center gap-3 text-[13px]">
                        <Link
                            to={`/p/${post.id}`}
                            aria-label={`${post.replies} replies`}
                            className="hover:text-primary group flex shrink-0 items-center gap-1 transition-colors"
                            onClick={(event) => event.stopPropagation()}
                        >
                            <span className="group-hover:bg-primary/10 -m-2 rounded-full p-2">
                                <MessageCircle className="size-[18px]" />
                            </span>
                            {post.replies > 0 && post.replies}
                        </Link>
                        {/* The price is on the bid button (the next bid), or there once
                            bidding is over. */}
                        <span className="min-w-0 truncate">
                            {post.auctionOpen && post.bids > 0 && (
                                <span className="hidden sm:inline">held by {post.holder} · </span>
                            )}
                            <AuctionStatus post={post} />
                        </span>
                        <div className="ml-auto shrink-0">
                            <BidButton post={post} />
                        </div>
                    </div>
                </div>
            </article>
            {/* Outside the article, so clicks in the dialog do not open the post.
                Mounted only while open: each one runs a clock. */}
            {advertising && (
                <AdDialog post={post} open={advertising} onOpenChange={setAdvertising} />
            )}
        </>
    );
}
