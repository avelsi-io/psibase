import { useQuery } from "@tanstack/react-query";
import { CornerLeftUp } from "lucide-react";
import { Link, useParams } from "react-router-dom";

import { Composer } from "@/components/composer";
import { Feed } from "@/components/feed";
import { PageHeader } from "@/components/page-header";
import { PostCard } from "@/components/post-card";
import { AuctionBar } from "@/components/post-panels";
import { fetchPost } from "@/lib/graphql";

export function PostPage() {
    const { id = "" } = useParams();
    const postId = /^\d+$/.test(id) ? BigInt(id) : null;
    const post = useQuery({
        queryKey: ["social", "post", id],
        enabled: postId !== null,
        queryFn: () => fetchPost(postId!),
        refetchInterval: 15_000,
    });
    const row = post.data;

    return (
        <>
            <PageHeader title={row && row.parent !== 0n ? "Reply" : "Post"} back />
            {post.isLoading ? (
                <p className="text-muted-foreground px-4 py-8 text-center">Loading…</p>
            ) : !row ? (
                <p className="text-muted-foreground px-4 py-8 text-center">Post not found.</p>
            ) : (
                <>
                    <div className="text-muted-foreground flex gap-4 px-4 pt-1 text-[13px]">
                        <Link to={`/t/${row.thread}`} className="hover:underline">
                            #{row.thread}
                        </Link>
                        {row.parent !== 0n && (
                            <Link
                                to={`/p/${row.parent}`}
                                className="flex items-center gap-1 hover:underline"
                            >
                                <CornerLeftUp className="size-3.5" />
                                Replying to a post
                            </Link>
                        )}
                    </div>
                    <PostCard post={row} linked={false} />
                    <AuctionBar post={row} />
                    <Composer thread={row.thread} parent={row.id} />
                    <Feed parent={row.id} emptyText="No replies yet. Be the first." />
                </>
            )}
        </>
    );
}
