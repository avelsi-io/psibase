import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { usePriceLabel } from "@/components/price";
import { usePaidAction } from "@/hooks/use-pay";
import { fetchPostingFee } from "@/lib/graphql";
import { social } from "@/lib/plugin";

import { Avatar } from "@shared/components/avatar";
import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import { Textarea } from "@shared/shadcn/ui/textarea";

const MAX_BODY = 1_000;

const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;

/** Writes a post in `thread`, which pays the posting fee, or a free reply to `parent`. */
export function Composer({
    thread,
    parent,
}: {
    thread: string;
    parent?: bigint;
}) {
    const [body, setBody] = useState("");
    const { data: user } = useCurrentUser();
    const { mutate: login } = useConnectAccount();
    const label = usePriceLabel();
    const isReply = parent !== undefined;
    const fee = useQuery({
        queryKey: ["social", "fee", thread],
        enabled: !isReply,
        queryFn: () => fetchPostingFee(thread),
        refetchInterval: 30_000,
    });
    const send = usePaidAction<string>({
        run: (text, amount, favor) =>
            isReply
                ? social.reply(parent, text)
                : social.post(thread, text, amount, favor),
        loading: parent === undefined ? "Posting" : "Replying",
        success: parent === undefined ? "Posted" : "Replied",
        onSuccess: () => setBody(""),
    });

    if (!user) {
        return (
            <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
                <span className="text-muted-foreground">
                    Sign in to {parent === undefined ? "post" : "reply"}.
                </span>
                <Button
                    className="rounded-full font-bold"
                    onClick={() =>
                        login({ enabled: true, returnPath: location.pathname })
                    }
                >
                    Sign in
                </Button>
            </div>
        );
    }

    const bytes = utf8Bytes(body);
    const tooLong = bytes > MAX_BODY;
    const price = isReply ? 0n : fee.data;
    const canSend = body.trim().length > 0 && !tooLong && price !== undefined;

    return (
        <form
            className="flex gap-3 border-b px-4 py-3"
            onSubmit={(event) => {
                event.preventDefault();
                if (!canSend || send.isPending) return;
                send.mutate({ args: body, raw: price! });
            }}
        >
            <Avatar account={user} className="size-10 shrink-0 border-0 shadow-none" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Textarea
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    placeholder={parent === undefined ? "What's happening?" : "Post your reply"}
                    className="min-h-14 resize-none border-0 bg-transparent px-0 py-2 text-xl shadow-none focus-visible:ring-0 md:text-xl dark:bg-transparent"
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                            event.currentTarget.form?.requestSubmit();
                        }
                    }}
                />
                <div className="flex items-center justify-end gap-3 border-t pt-2">
                    {bytes > MAX_BODY - 100 && (
                        <span
                            className={`text-sm tabular-nums ${tooLong ? "text-destructive" : "text-muted-foreground"}`}
                        >
                            {MAX_BODY - bytes}
                        </span>
                    )}
                    <Button
                        type="submit"
                        className="rounded-full px-4 font-bold"
                        disabled={!canSend || send.isPending}
                    >
                        {isReply ? "Reply" : "Post"}
                        {!isReply && fee.data !== undefined && ` · ${label(fee.data)}`}
                    </Button>
                </div>
            </div>
        </form>
    );
}
