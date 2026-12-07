import { useEffect, useState } from "react";

import {
    useQuotePath,
    useRunPayAuth,
    type PathQuote,
} from "@/hooks/use-favor-mutations";
import { displayAmount, formatRawAmount, humanToRaw } from "@/lib/amount";
import type { PayAuth } from "@/lib/graphql";
import { dueCount } from "@/lib/pay-auth";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@shared/shadcn/ui/dialog";

export function PayAuthCollectDialog({
    row,
    nowSec,
    symbolOf,
    precisionOf,
    label = (account) => account,
    onOpenChange,
}: {
    row: PayAuth | null;
    nowSec: number;
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
    /** Shows a contact's nickname. Defaults to the account name. */
    label?: (account: string) => string;
    onOpenChange: (open: boolean) => void;
}) {
    const open = row !== null;
    const { data: user } = useCurrentUser();
    const quotePath = useQuotePath();
    const run = useRunPayAuth();
    const [quote, setQuote] = useState<PathQuote | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [stoppedAfter, setStoppedAfter] = useState<number | null>(null);

    const unpaid = row ? dueCount(row, nowSec) : 0;
    // The payer's run sends what delivers the amount, fees included, up to
    // max spend, so it needs an exact-out quote. The payee's run sends
    // exactly the amount, and the path's fees come out of what arrives.
    const asPayer = row !== null && user === row.payer;
    const precision = row ? precisionOf(row.assetId) : 0;
    const symbol = row ? symbolOf(row.assetId) : "";
    const maxSpendRaw = row ? humanToRaw(row.maxSpend, precision) : 0n;
    const maxSpendLabel = row ? `${displayAmount(row.maxSpend)} ${symbol}` : "";
    const sendLabel = (q: PathQuote) =>
        `${formatRawAmount(q.amountIn, precision)} ${symbol}`;
    const overMaxSpend = (q: PathQuote) =>
        asPayer && BigInt(q.amountIn) > maxSpendRaw;
    const overMaxSpendMessage = (q: PathQuote) =>
        `This path costs ${sendLabel(q)}, above your ${maxSpendLabel} max spend.`;

    useEffect(() => {
        // The quote mode depends on who is signed in.
        if (!row || !user) {
            setQuote(null);
            setError(null);
            setStoppedAfter(null);
            return;
        }
        let cancelled = false;
        setQuote(null);
        setError(null);
        setStoppedAfter(null);
        quotePath.mutate(
            {
                fromAccount: row.payer,
                toAccount: row.payee,
                amount: displayAmount(row.amount),
                fromAsset: row.assetId,
                toAsset: row.assetId,
                exactOut: asPayer,
            },
            {
                onSuccess: (next) => {
                    if (!cancelled) setQuote(next);
                },
                onError: (e: Error) => {
                    if (!cancelled) setError(e.message);
                },
            },
        );
        return () => {
            cancelled = true;
        };
        // quotePath.mutate is stable enough for one quote per row
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [row?.id, row?.amount, row?.assetId, row?.payer, row?.payee, user]);

    const collect = async () => {
        if (!row || !quote || unpaid < 1) return;
        setError(null);
        setStoppedAfter(null);
        let paid = 0;
        try {
            for (let i = 0; i < unpaid; i++) {
                const next = await quotePath.mutateAsync({
                    fromAccount: row.payer,
                    toAccount: row.payee,
                    amount: displayAmount(row.amount),
                    fromAsset: row.assetId,
                    toAsset: row.assetId,
                    exactOut: asPayer,
                });
                if (overMaxSpend(next)) {
                    throw new Error(overMaxSpendMessage(next));
                }
                await run.mutateAsync({ id: row.id, route: next.route });
                paid += 1;
            }
            onOpenChange(false);
        } catch (e) {
            setStoppedAfter(paid);
            setError(e instanceof Error ? e.message : "Payment failed");
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>Collect repeating payment</DialogTitle>
                    <DialogDescription>
                        {row
                            ? `${displayAmount(row.amount)} ${symbolOf(row.assetId)} from ${label(row.payer)} to ${label(row.payee)}.`
                            : "Collect a due period."}
                    </DialogDescription>
                </DialogHeader>
                {row && unpaid > 1 ? (
                    <p className="text-muted-foreground text-sm">
                        {unpaid} periods are due. Collect pays them one at a
                        time and stops if a payment fails.
                    </p>
                ) : null}
                {quote && row && overMaxSpend(quote) ? (
                    <p className="text-destructive text-sm">
                        {overMaxSpendMessage(quote)}
                    </p>
                ) : quote && row ? (
                    <p className="text-muted-foreground text-sm">
                        {quote.amountOut === quote.amountIn
                            ? "No fees on this path."
                            : asPayer
                              ? `You send ${sendLabel(quote)}, fees included, within your ${maxSpendLabel} max spend.`
                              : `You receive ${formatRawAmount(quote.amountOut, precision)} ${symbol} after path fees.`}{" "}
                        A new quote is sealed for each period.
                    </p>
                ) : null}
                {quotePath.isPending && !quote && !error ? (
                    <p className="text-muted-foreground text-sm">
                        Finding a path…
                    </p>
                ) : null}
                {error ? (
                    <p className="text-destructive text-sm">{error}</p>
                ) : null}
                {stoppedAfter !== null && stoppedAfter > 0 ? (
                    <p className="text-sm">
                        {stoppedAfter}{" "}
                        {stoppedAfter === 1 ? "payment" : "payments"} already
                        went through.
                    </p>
                ) : null}
                <DialogFooter>
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => onOpenChange(false)}
                    >
                        Close
                    </Button>
                    <Button
                        type="button"
                        disabled={
                            !quote ||
                            overMaxSpend(quote) ||
                            unpaid < 1 ||
                            run.isPending ||
                            !row
                        }
                        onClick={() => void collect()}
                    >
                        {run.isPending
                            ? "Collecting…"
                            : unpaid > 1
                              ? `Collect ${unpaid}`
                              : "Collect"}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
