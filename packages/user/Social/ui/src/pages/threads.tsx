import { useQuery } from "@tanstack/react-query";
import { Hash } from "lucide-react";
import { Link } from "react-router-dom";

import { CreateThreadDialog } from "@/components/create-thread-dialog";
import { PageHeader } from "@/components/page-header";
import { fetchThreads } from "@/lib/graphql";

export function ThreadsPage() {
    const threads = useQuery({ queryKey: ["social", "threads"], queryFn: fetchThreads });

    return (
        <>
            <PageHeader
                title="Threads"
                subtitle="Anyone can start one, anyone can post in one"
                actions={<CreateThreadDialog />}
            />
            {threads.isLoading ? (
                <p className="text-muted-foreground px-4 py-8 text-center">Loading…</p>
            ) : threads.error ? (
                <p className="text-destructive px-4 py-8 text-center">{threads.error.message}</p>
            ) : threads.data?.length === 0 ? (
                <div className="px-8 py-12 text-center">
                    <p className="text-[31px] leading-9 font-extrabold">No threads yet</p>
                    <p className="text-muted-foreground mt-2">Start the first one.</p>
                </div>
            ) : (
                threads.data?.map((thread) => (
                    <Link
                        key={thread.name}
                        to={`/t/${thread.name}`}
                        className="hover:bg-muted/40 flex gap-3 border-b px-4 py-3 transition-colors"
                    >
                        <div className="bg-muted flex size-10 shrink-0 items-center justify-center rounded-full">
                            <Hash className="size-5" />
                        </div>
                        <div className="min-w-0 flex-1">
                            <div className="flex items-baseline justify-between gap-3">
                                <span className="truncate font-bold">{thread.title}</span>
                                <span className="text-muted-foreground shrink-0 text-sm">
                                    {thread.postCount.toString()} posts
                                </span>
                            </div>
                            <p className="text-muted-foreground text-sm">#{thread.name}</p>
                            {thread.description && (
                                <p className="mt-1 text-[15px] break-words whitespace-pre-wrap">
                                    {thread.description}
                                </p>
                            )}
                        </div>
                    </Link>
                ))
            )}
        </>
    );
}
