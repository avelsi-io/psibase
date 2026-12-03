import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import { STICKY_TOP } from "@/components/page-header";
import { PostCard } from "@/components/post-card";
import { XTabs } from "@/components/x-tabs";
import { type Sort, fetchPosts, fetchReplies } from "@/lib/graphql";

import { cn } from "@shared/lib/utils";
import { Button } from "@shared/shadcn/ui/button";

const ROOT_TABS: { value: Sort; label: string }[] = [
    { value: "TRENDING", label: "Trending" },
    { value: "LATEST", label: "Latest" },
    { value: "FINISHED", label: "All time" },
];

const REPLY_TABS: { value: Sort; label: string }[] = [
    { value: "TRENDING", label: "Top" },
    { value: "LATEST", label: "Latest" },
];

/**
 * Root posts (everywhere, or in `thread`) or the replies to `parent`. Root
 * feeds have Trending (open auctions), Latest and All time (closed auctions,
 * by their final price); replies have Top (by price) and Latest.
 *
 * With `header`, the header and tabs stick to the top together, as on X's
 * home timeline. Without one the tabs scroll with the page, for pages that
 * have a sticky header of their own.
 */
export function Feed({
    thread,
    parent,
    emptyText,
    header,
}: {
    thread?: string;
    parent?: bigint;
    emptyText: string;
    header?: React.ReactNode;
}) {
    const [sort, setSort] = useState<Sort>("TRENDING");
    const posts = useInfiniteQuery({
        queryKey: ["social", "feed", thread ?? null, parent?.toString() ?? null, sort],
        initialPageParam: null as string | null,
        queryFn: ({ pageParam }) =>
            parent !== undefined
                ? fetchReplies({ parent, sort, after: pageParam })
                : fetchPosts({ thread, sort, after: pageParam }),
        getNextPageParam: (page) => (page.hasNextPage ? page.endCursor : null),
        refetchInterval: 15_000,
    });
    const items = posts.data?.pages.flatMap((page) => page.items) ?? [];
    const tabs = (
        <XTabs
            value={sort}
            onChange={setSort}
            tabs={parent === undefined ? ROOT_TABS : REPLY_TABS}
        />
    );

    return (
        <div>
            {header ? (
                <div className={cn(STICKY_TOP, "bg-background/85 backdrop-blur-md")}>
                    {header}
                    {tabs}
                </div>
            ) : (
                tabs
            )}
            {posts.isLoading ? (
                <p className="text-muted-foreground px-4 py-8 text-center">Loading…</p>
            ) : posts.error ? (
                <p className="text-destructive px-4 py-8 text-center">
                    {posts.error.message}
                </p>
            ) : items.length === 0 ? (
                <div className="px-8 py-12 text-center">
                    <p className="text-[31px] leading-9 font-extrabold">
                        {sort === "FINISHED"
                            ? "No winners yet"
                            : sort === "TRENDING" && parent === undefined
                              ? "Nothing up for auction"
                              : "Nothing here yet"}
                    </p>
                    <p className="text-muted-foreground mt-2">
                        {sort === "FINISHED"
                            ? "Posts land here once their week-long auction closes, ranked by the price they went for."
                            : sort === "TRENDING" && parent === undefined
                              ? "Every new post is up for auction for a week. Post something to start one."
                              : emptyText}
                    </p>
                </div>
            ) : (
                <>
                    {items.map((post) => (
                        <PostCard
                            key={post.id.toString()}
                            post={post}
                            showThread={thread === undefined && parent === undefined}
                        />
                    ))}
                    {posts.hasNextPage && (
                        <div className="flex justify-center p-4">
                            <Button
                                variant="ghost"
                                className="rounded-full"
                                disabled={posts.isFetchingNextPage}
                                onClick={() => posts.fetchNextPage()}
                            >
                                {posts.isFetchingNextPage ? "Loading…" : "Show more"}
                            </Button>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
