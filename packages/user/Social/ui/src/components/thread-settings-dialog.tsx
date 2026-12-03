import { useQuery } from "@tanstack/react-query";
import { Settings } from "lucide-react";
import { useState } from "react";

import { useFavorPricing } from "@/hooks/use-favor-pricing";
import { useConfig, useRefreshSocial } from "@/hooks/use-social";
import { decimalToRaw, formatTokens, formatMoney, rawToDecimal } from "@/lib/amount";
import { type ThreadFee, fetchThreadFee } from "@/lib/graphql";
import { socialAdmin } from "@/lib/plugin";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { toast } from "@shared/shadcn/ui/sonner";

const AMOUNT = /^(\d+(\.\d*)?|\.\d+)$/;

/**
 * What raw tokens are worth in Favor: in the currency picked in the header,
 * or the pool's own asset while Tokens is picked.
 */
function useFavorQuote(): {
    quote: (raw: bigint) => string | null;
    status: string | null;
} {
    const { data: user } = useCurrentUser();
    const { pricing, error, isLoading } = useFavorPricing({ always: true });

    const quote = (raw: bigint) =>
        pricing
            ? `≈ ${pricing.currency.symbol.toUpperCase()} ${formatMoney(pricing.value(raw))}`
            : null;

    const status = !user
        ? "Sign in to see Favor quotes."
        : error
          ? `Favor quotes are unavailable: ${error}`
          : isLoading
            ? "Getting Favor quotes…"
            : null;
    return { quote, status };
}

function windowLabel(seconds: number): string {
    if (seconds === 7 * 86_400) return "a week";
    if (seconds % 86_400 === 0) return `every ${seconds / 86_400} days`;
    if (seconds % 3_600 === 0) return `every ${seconds / 3_600} hours`;
    return `every ${seconds} seconds`;
}

const percent = (ppm: number) => `${(ppm / 10_000).toLocaleString()}%`;

function FeeRules({ fee }: { fee: ThreadFee }) {
    const period = windowLabel(fee.windowSeconds);
    return (
        <p className="text-muted-foreground">
            The fee rises {percent(fee.increasePpm)} each time the thread gets more than{" "}
            {fee.target} posts {period}, and falls {percent(fee.decreasePpm)} after each{" "}
            {period === "a week" ? "week" : "period"} under that, down to the minimum. A
            post's fee is its opening price. Replies are free and do not count; the first
            bid on a reply pays the reply bid, a platform fee like a posting fee.
        </p>
    );
}

function Amount({
    raw,
    precision,
    quote,
}: {
    raw: bigint;
    precision: number;
    quote: (raw: bigint) => string | null;
}) {
    const favor = quote(raw);
    return (
        <span className="text-right">
            <span className="font-medium tabular-nums">{formatTokens(raw, precision)}</span>
            {favor && <span className="text-muted-foreground block text-xs">{favor}</span>}
        </span>
    );
}

/**
 * One token amount the social account sets on a thread: an input with a live
 * Favor quote and its own Save. `save` proposes the change; `read` picks the
 * setting out of a refetched `ThreadFee` to tell whether it ran.
 */
function SettingForm({
    id,
    label,
    what,
    current,
    precision,
    quote,
    save,
    refetch,
    read,
}: {
    id: string;
    label: string;
    /** For the success message, e.g. "minimum posting fee". */
    what: string;
    current: bigint | undefined;
    precision: number;
    quote: (raw: bigint) => string | null;
    save: (amount: string) => Promise<unknown>;
    refetch: () => Promise<{ data?: ThreadFee | null }>;
    read: (fee: ThreadFee) => bigint;
}) {
    const [value, setValue] = useState("");
    const [pending, setPending] = useState(false);
    const refresh = useRefreshSocial();

    const input = value.trim();
    const valid = AMOUNT.test(input);
    const raw = valid ? decimalToRaw(input, precision) : null;
    const unchanged = raw !== null && current === raw;

    const submit = async () => {
        if (raw === null) return;
        setPending(true);
        try {
            await save(input);
            const { data } = await refetch();
            if (data && read(data) === raw) {
                toast.success(`The ${what} is now ${formatTokens(raw, precision)}`);
                setValue("");
            } else {
                toast.info(
                    "Proposed. It runs when social's owner approves it in the staged transactions.",
                );
            }
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
                event.preventDefault();
                if (valid && !unchanged && !pending) void submit();
            }}
        >
            <Label htmlFor={id}>{label}</Label>
            <div className="flex gap-2">
                <Input
                    id={id}
                    inputMode="decimal"
                    value={value}
                    placeholder={current !== undefined ? rawToDecimal(current, precision) : "0"}
                    onChange={(event) => setValue(event.target.value)}
                />
                <Button type="submit" disabled={!valid || unchanged || pending}>
                    {pending ? "Saving…" : "Save"}
                </Button>
            </div>
            <p className="text-muted-foreground min-h-5 text-sm">
                {raw !== null
                    ? [formatTokens(raw, precision), quote(raw)].filter(Boolean).join(" · ")
                    : input
                      ? "Enter a number of tokens, e.g. 1.5"
                      : `In tokens, up to ${precision} decimal places.`}
            </p>
        </form>
    );
}

/**
 * A thread's price settings: the minimum fee for a root post, and the first
 * bid on a reply (replies themselves are free). Changes are proposed on
 * behalf of the social account and run once social's owner approves them. On
 * a dev chain, signing in as the producer runs them straight away.
 */
export function ThreadSettingsDialog({ thread }: { thread: string }) {
    const [open, setOpen] = useState(false);
    const { data: user } = useCurrentUser();
    const { mutate: login } = useConnectAccount();
    const { data: config } = useConfig();
    const precision = config?.precision ?? 4;
    const { quote, status } = useFavorQuote();

    const fee = useQuery({
        queryKey: ["social", "thread-fee", thread],
        enabled: open,
        queryFn: () => fetchThreadFee(thread),
    });

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <Button size="icon" variant="ghost" aria-label="Thread settings">
                    <Settings />
                </Button>
            </DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Thread settings</DialogTitle>
                    <DialogDescription>
                        Changes are proposed on behalf of the social account and run when
                        social's owner approves them. On a dev chain, sign in as the
                        producer and they run straight away.
                    </DialogDescription>
                </DialogHeader>

                {fee.isLoading ? (
                    <p className="text-muted-foreground text-sm">Loading…</p>
                ) : !fee.data ? (
                    <p className="text-destructive text-sm">
                        {fee.error?.message ?? `There is no thread called ${thread}.`}
                    </p>
                ) : (
                    <div className="flex flex-col gap-2 text-sm">
                        <div className="flex items-start justify-between gap-4">
                            <span className="text-muted-foreground">Next post pays</span>
                            <Amount raw={fee.data.current} precision={precision} quote={quote} />
                        </div>
                        <div className="flex items-start justify-between gap-4">
                            <span className="text-muted-foreground">Minimum posting fee</span>
                            <Amount raw={fee.data.minimum} precision={precision} quote={quote} />
                        </div>
                        <div className="flex items-start justify-between gap-4">
                            <span className="text-muted-foreground">First bid on a reply</span>
                            <Amount
                                raw={fee.data.replyBid > 0n ? fee.data.replyBid : 1n}
                                precision={precision}
                                quote={quote}
                            />
                        </div>
                        <FeeRules fee={fee.data} />
                    </div>
                )}

                {status && <div className="text-muted-foreground text-sm">{status}</div>}

                {user ? (
                    <div className="flex flex-col gap-4">
                        <SettingForm
                            id="min-fee"
                            label="Minimum posting fee"
                            what={`minimum posting fee in ${thread}`}
                            current={fee.data?.minimum}
                            precision={precision}
                            quote={quote}
                            save={(amount) => socialAdmin.setMinFee(thread, amount)}
                            refetch={() => fee.refetch()}
                            read={(f) => f.minimum}
                        />
                        <SettingForm
                            id="reply-bid"
                            label="First bid on a reply"
                            what={`first bid on a reply in ${thread}`}
                            current={fee.data?.replyBid}
                            precision={precision}
                            quote={quote}
                            save={(amount) => socialAdmin.setReplyBid(thread, amount)}
                            refetch={() => fee.refetch()}
                            read={(f) => f.replyBid}
                        />
                    </div>
                ) : (
                    <DialogFooter>
                        <Button
                            onClick={() =>
                                login({ enabled: true, returnPath: location.pathname })
                            }
                        >
                            Sign in
                        </Button>
                    </DialogFooter>
                )}
            </DialogContent>
        </Dialog>
    );
}
