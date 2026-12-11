import { useMemo, useState } from "react";

import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import {
    type Admission,
    admitWithdrawal,
    feeMargin,
    isAddress,
    mostReceivable,
    quoteAlone,
    scriptLength,
} from "@/lib/bitcoin";
import { fmtBtc, tryParseBtc } from "@/lib/format";
import { type BridgeAction, submitActions } from "@/lib/plugin";
import type { LiveSnapshot } from "@/lib/types";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { Button } from "@shared/shadcn/ui/button";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";

import { Facts } from "./facts";

type Review = {
    amount: number | null;
    allowance: number;
    own: number | null;
    most: number;
    admission: Admission | null;
    refusal: string;
};

/// What the form would send and whether the service would take it; `refusal` is empty if it
/// would. Every figure comes from the current policy and custody outputs, by the service's rules.
function review(s: LiveSnapshot, address: string, amountText: string, maxFeeText: string): Review {
    const p = s.policy,
        fmt = fmtBtc,
        outputs = s.utxos,
        script = scriptLength(p.network, address),
        amount = amountText.trim() ? tryParseBtc(amountText) : null,
        own = maxFeeText.trim() ? tryParseBtc(maxFeeText) : null,
        balance = s.wallet ? s.wallet.balance + s.wallet.incoming : 0,
        most = mostReceivable(p, outputs, script, balance, own);
    if (maxFeeText.trim() && own === null)
        return { amount, allowance: 0, own, most, admission: null, refusal: "Enter the maximum network fee in BTC, or leave it empty." };
    if (amount === null)
        return {
            amount,
            allowance: own ?? 0,
            own,
            most,
            admission: null,
            refusal: amountText.trim() ? "Enter an amount in BTC, for example 0.0005, with at most eight decimals." : "",
        };
    const alone = quoteAlone(p, outputs, script, amount),
        allowance = own ?? (alone ? alone.fee + feeMargin(p) : 0),
        admission = admitWithdrawal(p, outputs, script, amount, allowance);
    let refusal = "";
    if (address.trim() && !isAddress(p.network, address))
        refusal = `Not a ${p.network === "bitcoin" ? "Bitcoin" : p.network} address.`;
    else if (amount < p.min_withdrawal) refusal = `The smallest withdrawal is ${fmt(p.min_withdrawal)} BTC.`;
    else if (!admission.ok && admission.reason === "amount")
        refusal = admission.most
            ? `The bridge can pay at most ${fmt(admission.most)} BTC to this address now, with a network fee of ${fmt(admission.fee)} BTC: it pays the fee from its Bitcoin outputs and keeps ${fmt(p.dust)} BTC as change. Enter ${fmt(Math.min(admission.most, most || admission.most))} BTC or less, or wait for more deposits.`
            : "The bridge's confirmed Bitcoin outputs cannot pay a withdrawal now. Wait for more deposits.";
    else if (!admission.ok)
        refusal = `The network fee for this withdrawal is ${fmt(admission.least)} BTC; the maximum network fee is below it. Raise it to at least ${fmt(admission.least)} BTC, or leave it empty.`;
    else if (amount + allowance + p.service_fee > balance)
        refusal = `This withdrawal takes ${fmt(amount + allowance + p.service_fee)} BTC from your balance: ${fmt(amount)} to the recipient, up to ${fmt(allowance)} network fee and the ${fmt(p.service_fee)} bridge fee. You have ${fmt(balance)} BTC${most ? `; the most the recipient can receive is ${fmt(most)} BTC` : ""}.`;
    return { amount, allowance, own, most, admission, refusal };
}

export function WithdrawForm({ live }: { live: LiveSnapshot }) {
    const { user } = useBridge();
    const { mutate: login } = useConnectAccount();
    const [address, setAddress] = useState("");
    const [amount, setAmount] = useState("");
    const [maxFee, setMaxFee] = useState("");
    const [showWhy, setShowWhy] = useState(false);
    const r = useMemo(() => review(live, address, amount, maxFee), [live, address, amount, maxFee]);
    const p = live.policy;
    const fee = r.admission?.ok ? r.admission.fee : null;

    const withdraw = useBridgeMutation(
        async () => {
            if (!address.trim()) throw Error("Enter the Bitcoin address to pay.");
            if (r.amount === null) throw Error("Enter the amount the recipient receives.");
            if (r.refusal) throw Error(r.refusal);
            const wallet = live.wallet ?? { balance: 0, incoming: 0 },
                locked = r.amount + r.allowance + p.service_fee,
                claim = Math.max(0, Math.min(wallet.incoming, locked - wallet.balance)),
                token_id = live.config.token,
                actions: BridgeAction[] = [];
            if (claim)
                actions.push({
                    sender: user!,
                    service: "tokens",
                    method: "debit",
                    data: { token_id, creditor: "btcbridge", amount: { value: claim }, memo: "Receive bridge BTC" },
                });
            actions.push(
                {
                    sender: user!,
                    service: "tokens",
                    method: "credit",
                    data: { token_id, debitor: "btcbridge", amount: { value: locked }, memo: "Authorize Bitcoin withdrawal" },
                },
                {
                    sender: user!,
                    service: "btcbridge",
                    method: "withdraw",
                    data: { address: address.trim(), amount: r.amount, max_fee: r.allowance },
                },
            );
            await submitActions(actions);
            setAmount("");
            setMaxFee("");
        },
        { loading: "Requesting withdrawal", success: "Withdrawal queued. Funds are locked until payment or cancellation." },
    );

    return (
        <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
                e.preventDefault();
                withdraw.mutate();
            }}
            noValidate
        >
            <div className="flex flex-col gap-2">
                <Label htmlFor="withdraw-address">Bitcoin address</Label>
                <Input
                    id="withdraw-address"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder={p.network === "bitcoin" ? "bc1…" : p.network === "regtest" ? "bcrt1…" : "tb1…"}
                    spellCheck={false}
                    autoComplete="off"
                />
            </div>
            <div className="flex flex-col gap-2">
                <Label htmlFor="withdraw-amount">Recipient receives (BTC)</Label>
                <div className="flex gap-2">
                    <Input
                        id="withdraw-amount"
                        value={amount}
                        onChange={(e) => setAmount(e.target.value)}
                        placeholder={`at least ${fmtBtc(p.min_withdrawal)}`}
                        inputMode="decimal"
                        autoComplete="off"
                    />
                    <Button
                        type="button"
                        variant="outline"
                        disabled={!user || !r.most}
                        onClick={() => setAmount(fmtBtc(r.most))}
                    >
                        Max
                    </Button>
                </div>
                <p className="text-muted-foreground text-xs">
                    {user ? (
                        <>
                            Most the recipient can receive now: {fmtBtc(r.most)} BTC.{" "}
                            {!r.most && (
                                <button type="button" className="underline" onClick={() => setShowWhy((v) => !v)}>
                                    Why not?
                                </button>
                            )}
                        </>
                    ) : (
                        "Log in to see what you can withdraw."
                    )}
                </p>
                {showWhy && !r.most && user && (
                    <p className="text-muted-foreground bg-muted rounded p-2 text-xs">
                        A withdrawal needs at least {fmtBtc(p.min_withdrawal)} BTC for the recipient, paid from the
                        bridge&apos;s confirmed Bitcoin outputs with a network fee at {p.fee_rate} sat/vB and{" "}
                        {fmtBtc(p.dust)} BTC kept as change. Your balance must also cover that fee, a margin of{" "}
                        {fmtBtc(feeMargin(p))} BTC and the {fmtBtc(p.service_fee)} BTC bridge fee. Your balance is{" "}
                        {fmtBtc(live.wallet ? live.wallet.balance + live.wallet.incoming : 0)} BTC and the bridge holds{" "}
                        {live.utxos.filter((o) => o.status === 0).length} spendable outputs.
                    </p>
                )}
            </div>
            <details className="text-sm">
                <summary className="text-muted-foreground cursor-pointer">Advanced: maximum network fee</summary>
                <div className="mt-2 flex flex-col gap-2">
                    <Input
                        aria-label="Maximum network fee (BTC)"
                        value={maxFee}
                        onChange={(e) => setMaxFee(e.target.value)}
                        placeholder={r.amount !== null && r.own === null && r.allowance ? fmtBtc(r.allowance) : "Fee alone + margin"}
                        inputMode="decimal"
                    />
                    <p className="text-muted-foreground text-xs">
                        Empty uses the fee of this withdrawal alone plus {fmtBtc(feeMargin(p))} BTC margin. What is not
                        spent is returned when the batch completes.
                    </p>
                </div>
            </details>
            <Facts
                rows={[
                    ["Recipient receives", r.amount === null ? "The amount you enter" : `${fmtBtc(r.amount)} BTC`],
                    ["Network fee", fee === null ? `At ${p.fee_rate} sat/vB` : `${fmtBtc(fee)} BTC now, less if batched`],
                    ["Bridge fee", `${fmtBtc(p.service_fee)} BTC`],
                    [
                        "Locked from your balance",
                        r.amount === null || !r.allowance
                            ? "Amount + network fee + bridge fee"
                            : `${fmtBtc(r.amount + r.allowance + p.service_fee)} BTC`,
                    ],
                    ["Returned after payment", fee === null ? "The unused network fee" : `${fmtBtc(r.allowance - fee)} BTC or more`],
                    ["Paid out", `Within ${p.batch_seconds / 60} min, or once ${p.batch_size} requests are waiting`],
                ]}
            />
            {r.refusal && user && (
                <p className="text-destructive text-sm" role="alert" data-testid="withdraw-refusal">
                    {r.refusal}
                </p>
            )}
            {user ? (
                <Button type="submit" disabled={withdraw.isPending || !!r.refusal || r.amount === null || !address.trim()}>
                    Request withdrawal
                </Button>
            ) : (
                <Button type="button" onClick={() => login()}>
                    Log in to withdraw
                </Button>
            )}
        </form>
    );
}
