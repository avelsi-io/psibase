import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { type DepositCandidate, feeAmounts, findDeposit, submitDeposit } from "@/lib/coordinator";
import { fmtBtc } from "@/lib/format";
import type { LiveSnapshot } from "@/lib/types";

import { Button } from "@shared/shadcn/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Input } from "@shared/shadcn/ui/input";

/// Already sent Bitcoin? Find the payment by transaction ID and publish its proof.
export function DepositRecovery({ live }: { live: LiveSnapshot }) {
    const { user, coordinator } = useBridge();
    const [txid, setTxid] = useState("");
    const [candidate, setCandidate] = useState<DepositCandidate | null>(null);

    const find = useMutation({
        mutationFn: (id: string) => findDeposit(coordinator(), live, id),
        onSuccess: setCandidate,
        onError: () => setCandidate(null),
    });
    const submit = useBridgeMutation(
        async (d: DepositCandidate) => {
            await submitDeposit(coordinator(), d.txid, d.fees);
            setCandidate(await findDeposit(coordinator(), live, d.txid));
        },
        {
            loading: "Relaying headers and submitting the proof",
            success: "Deposit proof accepted. The recipient's credit and the publisher reward are recorded.",
        },
    );

    const d = candidate;
    const required = live.relay.required;
    const closed = (height: number) => height > 0 && height <= (live.window?.frontier ?? 0);
    const unclaimed = d?.outputs.filter((o) => !o.known && o.value >= live.policy.min_deposit) ?? [];
    const ready = !!d && d.reported >= required;
    const status = !d
        ? ""
        : d.outputs.every((o) => o.known)
          ? "Deposit already credited"
          : d.outputs.some((o) => !o.known) && closed(d.height)
            ? "Reported too late: this block's reporting window has closed, it cannot be credited"
            : ready
              ? "Confirmed: ready for its proof"
              : "Waiting for Bitcoin confirmations";

    return (
        <Card>
            <CardHeader>
                <CardTitle>Already sent Bitcoin?</CardTitle>
                <CardDescription>
                    Paste the Bitcoin transaction ID. Your browser finds the outputs to registered deposit addresses,
                    fetches the transaction and its Merkle proof, relays missing headers and submits the proof once it
                    has {required} confirmations.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                <form
                    className="flex gap-2"
                    onSubmit={(e) => {
                        e.preventDefault();
                        find.mutate(txid);
                    }}
                >
                    <Input
                        placeholder="64-character Bitcoin transaction ID"
                        value={txid}
                        onChange={(e) => setTxid(e.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                        maxLength={64}
                    />
                    <Button type="submit" disabled={find.isPending}>
                        {find.isPending ? "Checking…" : "Find deposit"}
                    </Button>
                </form>
                {find.isError && <p className="text-destructive text-sm">{find.error.message}</p>}
                {d && (
                    <div className="flex flex-col gap-3 rounded-lg border p-4 text-sm" data-testid="deposit-review">
                        <p className="font-medium">{status}</p>
                        <p className="text-muted-foreground">
                            {d.reported}/{required} confirmations reported by the Bitcoin source. The bridge verifies
                            the block and Merkle proof itself.
                        </p>
                        {d.outputs.map((o) => {
                            const f = feeAmounts(o.value, d.fees);
                            return (
                                <div key={o.vout} className="border-t pt-2">
                                    <p>
                                        Output {o.vout} → <strong>{o.binding.owner}</strong>: {fmtBtc(o.value)} BTC deposited ·{" "}
                                        {fmtBtc(o.receipt?.credited ?? f.net)} BTC credited
                                    </p>
                                    <p className="text-muted-foreground text-xs">
                                        {o.known
                                            ? `Already accepted${o.receipt?.publisher ? ` · proof published by ${o.receipt.publisher}` : ""}`
                                            : o.value < live.policy.min_deposit
                                              ? "Below the minimum deposit"
                                              : `Deposit fee ${fmtBtc(f.fee)} BTC · first publisher reward ${fmtBtc(f.bounty)} BTC`}
                                    </p>
                                </div>
                            );
                        })}
                        {unclaimed.length > 0 && !closed(d.height) && (
                            <Button
                                className="self-start"
                                disabled={!user || !ready || submit.isPending}
                                onClick={() => submit.mutate(d)}
                            >
                                {!user
                                    ? "Log in to publish the proof"
                                    : ready
                                      ? "Verify and submit proof"
                                      : `Wait for ${required} confirmations`}
                            </Button>
                        )}
                        <p className="text-muted-foreground text-xs">
                            The registered recipient always receives the credit. The first valid proof earns the
                            publisher reward{user ? ` for ${user}` : ""}; another publisher may claim it first.
                        </p>
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
