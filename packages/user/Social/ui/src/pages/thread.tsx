import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router-dom";

import { Composer } from "@/components/composer";
import { Feed } from "@/components/feed";
import { PageHeader } from "@/components/page-header";
import { ThreadSettingsDialog } from "@/components/thread-settings-dialog";
import { fetchThread } from "@/lib/graphql";

export function ThreadPage() {
    const { thread: name = "" } = useParams();
    const thread = useQuery({
        queryKey: ["social", "thread", name],
        queryFn: () => fetchThread(name),
    });

    if (thread.isLoading) {
        return (
            <>
                <PageHeader title={`#${name}`} back />
                <p className="text-muted-foreground px-4 py-8 text-center">Loading…</p>
            </>
        );
    }
    if (!thread.data) {
        return (
            <>
                <PageHeader title={`#${name}`} back />
                <p className="text-muted-foreground px-4 py-8 text-center">
                    There is no thread called {name}.
                </p>
            </>
        );
    }

    return (
        <>
            <PageHeader
                title={thread.data.title}
                subtitle={`#${thread.data.name} · ${thread.data.postCount.toString()} posts`}
                back
                actions={<ThreadSettingsDialog thread={thread.data.name} />}
            />
            <div className="border-b px-4 pb-3">
                <p className="text-muted-foreground text-sm">Started by {thread.data.creator}</p>
                {thread.data.description && (
                    <p className="mt-2 text-[15px] break-words whitespace-pre-wrap">
                        {thread.data.description}
                    </p>
                )}
            </div>
            <Composer thread={thread.data.name} />
            <Feed thread={thread.data.name} emptyText="No posts in this thread yet." />
        </>
    );
}
