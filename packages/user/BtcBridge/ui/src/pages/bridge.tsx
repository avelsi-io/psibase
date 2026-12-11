import type { ReactNode } from "react";

import { Activity } from "@/components/activity";
import { DepositPanel } from "@/components/deposit-panel";
import { DepositRecovery } from "@/components/deposit-recovery";
import { Btc, Facts } from "@/components/facts";
import { NotReady } from "@/components/not-ready";
import { RelayCard } from "@/components/relay-card";
import { WithdrawForm } from "@/components/withdraw-form";
import { useBridge } from "@/hooks/use-bridge";
import { fmtBtc, when } from "@/lib/format";
import type { LiveSnapshot } from "@/lib/types";

import { Alert, AlertDescription, AlertTitle } from "@shared/shadcn/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@shared/shadcn/ui/tabs";

const supplyOf = (s: LiveSnapshot) => {
    const value = (v: number | { value: number } | undefined) => Number(typeof v === "object" ? v.value : (v ?? 0));
    return s.token ? value(s.token.issued_supply) - value(s.token.burned_supply) : 0;
};

function Stat({ label, children, detail }: { label: string; children: ReactNode; detail?: string }) {
    return (
        <Card className="gap-1 py-4">
            <CardHeader className="px-4">
                <CardDescription>{label}</CardDescription>
                <CardTitle className="text-xl tabular-nums">{children}</CardTitle>
            </CardHeader>
            {detail && <CardContent className="text-muted-foreground px-4 text-xs">{detail}</CardContent>}
        </Card>
    );
}

export function Bridge() {
    const { live, user } = useBridge();
    if (!live) return <NotReady />;
    const balance = live.wallet ? live.wallet.balance + live.wallet.incoming : 0;
    const p = live.policy,
        fees = live.deposit_fee_policy;

    return (
        <div className="flex flex-col gap-4">
            {p.network !== "bitcoin" && (
                <Alert variant="warning">
                    <AlertTitle>{p.network === "signet" ? "Bitcoin signet" : "Isolated test network"}</AlertTitle>
                    <AlertDescription>
                        {p.network === "signet"
                            ? "A public test network. These coins have no value. Send signet coins from your own wallet; never send real bitcoin to these addresses."
                            : "These BTC have no real-world value. Funding and mining are managed outside this app."}
                    </AlertDescription>
                </Alert>
            )}
            {(live.config.paused || live.relay.paused) && (
                <Alert variant="destructive">
                    <AlertTitle>Bridge paused</AlertTitle>
                    <AlertDescription>{live.config.reason || live.relay.reason}</AlertDescription>
                </Alert>
            )}

            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Stat label="Your balance" detail={user ? `Token #${live.config.token}` : undefined}>
                    {user ? <Btc sats={balance} /> : "Not logged in"}
                </Stat>
                <Stat label="Bitcoin in custody">
                    <Btc sats={live.config.reserve} />
                </Stat>
                <Stat label="BTC on Psibase">
                    <Btc sats={supplyOf(live)} />
                </Stat>
                <Stat label="Relay height" detail={`${live.relay.required} confirmations required`}>
                    {live.relay.height.toLocaleString()}
                </Stat>
            </div>

            <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <div className="flex flex-col gap-4">
                    <Card>
                        <CardContent>
                            <Tabs defaultValue="deposit">
                                <TabsList className="mb-4">
                                    <TabsTrigger value="deposit">Deposit</TabsTrigger>
                                    <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
                                </TabsList>
                                <TabsContent value="deposit">
                                    <DepositPanel live={live} />
                                </TabsContent>
                                <TabsContent value="withdraw">
                                    <WithdrawForm live={live} />
                                </TabsContent>
                            </Tabs>
                        </CardContent>
                    </Card>
                    <DepositRecovery live={live} />
                    <Card>
                        <CardHeader>
                            <CardTitle>Your activity</CardTitle>
                        </CardHeader>
                        <CardContent>
                            <Activity live={live} />
                        </CardContent>
                    </Card>
                </div>
                <div className="flex flex-col gap-4">
                    <RelayCard live={live} />
                    <Card>
                        <CardHeader>
                            <CardTitle>Custody policy</CardTitle>
                            <CardDescription>
                                Every deposit address is a 2-of-3 multisig of three independent custody keys.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col gap-3">
                            <Facts
                                rows={[
                                    ["Threshold", "2 of 3"],
                                    ["Fee rate", `${p.fee_rate} sat/vB (max ${p.max_fee_rate})`],
                                    ["Bridge fee", `${fmtBtc(p.service_fee)} BTC per withdrawal`],
                                    ["Batching", `Every ${p.batch_seconds / 60} min or ${p.batch_size} requests`],
                                    ["Deposit reporting window", `${p.report_blocks ?? 1000} blocks`],
                                    [
                                        "Deposit fee",
                                        `${live.deposit_fee_terms.fee_bps / 100}% · publisher share ${live.deposit_fee_terms.publisher_bps / 100}%`,
                                    ],
                                    ...(fees?.pending
                                        ? ([
                                              [
                                                  "Announced fee",
                                                  `${fees.pending.fee_bps / 100}% from ${when(fees.activates_at)}`,
                                              ],
                                          ] as [string, string][])
                                        : []),
                                ]}
                            />
                            <details className="text-sm">
                                <summary className="text-muted-foreground cursor-pointer">Extended public keys</summary>
                                <ul className="mt-2 flex flex-col gap-2">
                                    {p.xpubs.map((x, n) => (
                                        <li key={n} className="font-mono text-xs break-all">
                                            {n + 1}. {x}
                                        </li>
                                    ))}
                                </ul>
                            </details>
                        </CardContent>
                    </Card>
                </div>
            </div>
        </div>
    );
}
