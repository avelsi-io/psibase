import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { useObservations } from "@/hooks/use-observations";
import { usePager } from "@/hooks/use-pager";
import { bridge } from "@/lib/api";
import { submitActions } from "@/lib/plugin";
import { pendingTxids } from "@/lib/stage";
import type { LiveSnapshot } from "@/lib/types";

import { Tabs, TabsList, TabsTrigger } from "@shared/shadcn/ui/tabs";

import { DepositRows, Pager, RetiredRows, WithdrawalRows } from "./records";

/// The connected account's deposits and withdrawals.
export function Activity({ live }: { live: LiveSnapshot }) {
    const { user } = useBridge();
    const [view, setView] = useState<"withdrawals" | "deposits">("withdrawals");
    const pager = usePager();
    const owner = user ?? "";

    const withdrawals = useQuery({
        queryKey: ["btcbridge", "activity", "withdrawals", owner, pager.cursor],
        enabled: !!owner && view === "withdrawals",
        refetchInterval: 10000,
        queryFn: () => bridge.withdrawals({ owner, cursor: pager.cursor, limit: 10 }),
    });
    const deposits = useQuery({
        queryKey: ["btcbridge", "activity", "deposits", owner, pager.cursor],
        enabled: !!owner && view === "deposits",
        refetchInterval: 10000,
        queryFn: () => bridge.deposits({ owner, cursor: pager.cursor, limit: 10 }),
    });
    const retired = useQuery({
        queryKey: ["btcbridge", "activity", "retired", owner],
        enabled: !!owner && view === "withdrawals" && pager.page === 1,
        retry: false,
        queryFn: () => bridge.retired({ owner, limit: 10 }),
    });
    const obs = useObservations(pendingTxids(withdrawals.data?.rows.map((r) => r.batch) ?? []));

    const cancel = useBridgeMutation(
        (request: number) =>
            submitActions([{ sender: owner, service: "btcbridge", method: "cancel", data: { request } }]),
        { loading: "Cancelling withdrawal", success: "Withdrawal cancelled. The locked BTC is back in your balance." },
    );

    if (!user) return <p className="text-muted-foreground py-6 text-sm">Log in to see your deposits and withdrawals.</p>;

    const current = view === "withdrawals" ? withdrawals : deposits;
    return (
        <div className="flex flex-col gap-3">
            <Tabs
                value={view}
                onValueChange={(v) => {
                    setView(v as typeof view);
                    pager.reset();
                }}
            >
                <TabsList>
                    <TabsTrigger value="withdrawals">Withdrawals</TabsTrigger>
                    <TabsTrigger value="deposits">Deposits</TabsTrigger>
                </TabsList>
            </Tabs>
            {current.isError ? (
                <p className="text-destructive text-sm">{current.error.message}</p>
            ) : view === "withdrawals" ? (
                <WithdrawalRows
                    live={live}
                    rows={withdrawals.data?.rows ?? []}
                    obs={obs}
                    account={user}
                    onCancel={(id) => cancel.mutate(id)}
                    cancelling={cancel.isPending}
                />
            ) : (
                <DepositRows rows={deposits.data?.rows ?? []} />
            )}
            <Pager
                page={pager.page}
                hasPrev={pager.hasPrev}
                hasNext={!!current.data?.next}
                onPrev={pager.prev}
                onNext={() => pager.next(current.data?.next ?? null)}
            />
            {view === "withdrawals" && pager.page === 1 && (
                retired.isError ? (
                    <p className="text-muted-foreground text-xs">
                        This node does not serve the history of cancelled withdrawals. Balances and open requests are
                        unaffected.
                    </p>
                ) : retired.data?.rows.length ? (
                    <div className="flex flex-col gap-2">
                        <h3 className="text-sm font-medium">Cancelled</h3>
                        <RetiredRows rows={retired.data.rows} />
                        <p className="text-muted-foreground text-xs">
                            Cancelled withdrawals are kept as history events, not chain state. A node may prune old
                            events.{retired.data.next ? " Older ones exist." : ""}
                        </p>
                    </div>
                ) : null
            )}
        </div>
    );
}
