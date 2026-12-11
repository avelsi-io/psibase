import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, TriangleAlert } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useMemo, useState } from "react";

import { useBridge, useSnapshot } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { bridge } from "@/lib/api";
import { custodyAddress } from "@/lib/bitcoin";
import { errorMessage, fmtBtc } from "@/lib/format";
import { submitActions } from "@/lib/plugin";
import type { LiveSnapshot } from "@/lib/types";

import { CopyButton } from "@shared/components/copy-button";
import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { zAccount } from "@shared/lib/schemas/account";
import { Button } from "@shared/shadcn/ui/button";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";

import { Facts } from "./facts";

/// The deposit address of `owner`, newest first in the snapshot, derived again here from the
/// three public roots. A registered address that does not derive is never shown.
function useDepositAddress(live: LiveSnapshot, owner: string, ownSnapshot: LiveSnapshot | undefined) {
    return useMemo(() => {
        const row = (ownSnapshot ?? live).addresses
            .filter((a) => a.owner === owner)
            .sort((a, b) => b.index - a.index)[0];
        if (!row) return { row: undefined, verified: false, error: "" };
        try {
            const derived = custodyAddress(live.policy.network, live.policy.xpubs, 0, row.index);
            return derived === row.address
                ? { row, verified: true, error: "" }
                : { row, verified: false, error: "Deposit address failed independent public derivation." };
        } catch (e) {
            return { row, verified: false, error: errorMessage(e) };
        }
    }, [live, owner, ownSnapshot]);
}

export function DepositPanel({ live }: { live: LiveSnapshot }) {
    const { user, source } = useBridge();
    const { mutate: login } = useConnectAccount();
    const [recipientInput, setRecipientInput] = useState("");
    const recipient = recipientInput.trim().replace(/^@/, "") || user || "";
    const recipientValid = zAccount.safeParse(recipient).success;
    const other = !!recipient && recipient !== user;
    const otherSnapshot = useSnapshot(other && recipientValid ? recipient : null, other && recipientValid);
    const otherLive = otherSnapshot.data?.config ? (otherSnapshot.data as LiveSnapshot) : undefined;
    const { row, verified, error } = useDepositAddress(live, recipient, other ? otherLive : undefined);

    const newAddress = useBridgeMutation(
        async () => {
            await submitActions([{ sender: user!, service: "btcbridge", method: "newAddress", data: {} }]);
        },
        { loading: "Creating a deposit address", success: "Deposit address created" },
    );

    // Payments the Bitcoin source sees to this address that the bridge has not credited yet.
    const watch = useQuery({
        queryKey: ["btcbridge", "watch", row?.address, source.url],
        enabled: !!row && verified && !!source.url,
        refetchInterval: 15000,
        queryFn: async () => {
            const outputs = (await source.esplora(`/address/${row!.address}/utxo`)) as {
                txid: string;
                vout: number;
                value: number;
                status: { confirmed: boolean; block_height?: number };
            }[];
            const tip = Number(await source.esplora("/blocks/tip/height"));
            const pending = [];
            for (const o of outputs) {
                if (await bridge.outpoint(o.txid, o.vout)) continue;
                pending.push({
                    ...o,
                    confirmations: o.status.confirmed ? Math.max(0, tip - (o.status.block_height ?? tip) + 1) : 0,
                });
            }
            return pending;
        },
    });

    const p = live.policy,
        fees = live.deposit_fee_terms,
        reportDays = Math.max(1, Math.round((p.report_blocks ?? 1000) / 144));

    if (!user)
        return (
            <div className="flex flex-col items-start gap-3 py-6">
                <p className="text-muted-foreground text-sm">
                    Log in to get your personal Bitcoin deposit address. BTC you send there is credited to your
                    account as the bridge&apos;s BTC token.
                </p>
                <Button onClick={() => login()}>Log in</Button>
            </div>
        );

    return (
        <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
                <Label htmlFor="recipient">Deposit for</Label>
                <Input
                    id="recipient"
                    placeholder={`${user} (your account)`}
                    value={recipientInput}
                    onChange={(e) => setRecipientInput(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                />
                <p className="text-muted-foreground text-xs">
                    Leave empty for your own account, or enter another account to show its deposit address.
                    {other && recipientValid && " BTC sent to it is credited to that account. Check the name before sending."}
                </p>
                {other && !recipientValid && <p className="text-destructive text-xs">Not a valid account name.</p>}
            </div>

            {other && recipientValid && otherSnapshot.isPending ? (
                <p className="text-muted-foreground text-sm">Loading the deposit address of {recipient}…</p>
            ) : !row ? (
                <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed p-4">
                    <p className="text-sm">
                        {other
                            ? `${recipient} has no deposit address yet. They create it themselves in BTC Bridge.`
                            : "You have no deposit address yet. It is derived from the three custody keys and bound to your account."}
                    </p>
                    {!other && (
                        <Button onClick={() => newAddress.mutate()} disabled={newAddress.isPending}>
                            Create deposit address
                        </Button>
                    )}
                </div>
            ) : error ? (
                <div className="text-destructive flex items-center gap-2 text-sm">
                    <TriangleAlert className="size-4" /> {error} Do not send to it.
                </div>
            ) : (
                <div className="flex flex-col gap-4 sm:flex-row">
                    <div className="rounded-md bg-white p-2 self-start">
                        <QRCodeSVG value={`bitcoin:${row.address}`} size={136} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <Label>{other ? `Bitcoin deposit address of ${recipient}` : "Your Bitcoin deposit address"}</Label>
                        <div className="flex items-center gap-1">
                            <code className="bg-muted rounded px-2 py-1.5 font-mono text-sm break-all" data-testid="deposit-address">
                                {row.address}
                            </code>
                            <CopyButton text={row.address} ariaLabel="Copy deposit address" />
                        </div>
                        <p className="flex items-center gap-1 text-xs text-emerald-500">
                            <CheckCircle2 className="size-3.5" /> Derived in this browser from all three custody keys
                            (address #{row.index})
                        </p>
                        {!other && (
                            <Button
                                variant="outline"
                                size="sm"
                                className="self-start"
                                onClick={() => newAddress.mutate()}
                                disabled={newAddress.isPending}
                            >
                                New address
                            </Button>
                        )}
                    </div>
                </div>
            )}

            {row && verified && (
                <p className="text-muted-foreground text-sm" data-testid="deposit-progress">
                    {!source.url
                        ? "Set a Bitcoin data source in Settings to watch for payments to this address."
                        : watch.isError
                          ? "The Bitcoin source is unavailable. Check Settings, or use transaction recovery below."
                          : watch.data?.length
                            ? watch.data
                                  .map(
                                      (o) =>
                                          `Payment of ${fmtBtc(o.value)} BTC detected · ${o.confirmations}/${live.relay.required} confirmations`,
                                  )
                                  .join(". ") + ". Once confirmed, it is credited when a proof is reported."
                            : "Waiting for a Bitcoin payment to this address."}
                </p>
            )}

            <Facts
                rows={[
                    ["Credited after", `${live.relay.required} Bitcoin confirmations`],
                    ["Minimum deposit", `${fmtBtc(p.min_deposit)} BTC`],
                    [
                        "Deposit fee",
                        `${fees.fee_bps / 100}% · the first proof publisher receives ${fees.publisher_bps / 100}% of it`,
                    ],
                ]}
            />
            <p className="text-muted-foreground text-xs leading-relaxed">
                A deposit is credited once a proof of it is reported to the bridge. Relayers normally do this within
                minutes of the payment confirming; if not, report it yourself below within about {reportDays} days (
                {p.report_blocks ?? 1000} Bitcoin blocks). A deposit reported later is not credited.
            </p>
        </div>
    );
}
