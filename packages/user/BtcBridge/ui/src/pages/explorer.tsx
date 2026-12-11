import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";

import { NotReady } from "@/components/not-ready";
import { DepositRows, Pager, RecordTable, Sub, TxId, WithdrawalRows, btc } from "@/components/records";
import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { useObservations } from "@/hooks/use-observations";
import { usePager } from "@/hooks/use-pager";
import { bridge } from "@/lib/api";
import { broadcast } from "@/lib/coordinator";
import { shortHash } from "@/lib/format";
import { batchStage, pendingTxids } from "@/lib/stage";
import type { BatchSummary, LiveSnapshot } from "@/lib/types";

import { CopyButton } from "@shared/components/copy-button";
import { Badge } from "@shared/shadcn/ui/badge";
import { Button } from "@shared/shadcn/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Input } from "@shared/shadcn/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@shared/shadcn/ui/select";
import { TableCell, TableRow } from "@shared/shadcn/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@shared/shadcn/ui/tabs";

const VIEWS = {
    batches: "Transactions",
    withdrawals: "Withdrawals",
    deposits: "Deposits",
    utxos: "Custody outputs",
    addresses: "Deposit addresses",
} as const;
type View = keyof typeof VIEWS;

const FILTERS: Partial<Record<View, { initial: string; options: [string, string][] }>> = {
    batches: {
        initial: "0",
        options: [
            ["0", "Pending"],
            ["1", "Complete"],
            ["all", "All"],
        ],
    },
    utxos: {
        initial: "0",
        options: [
            ["all", "All outputs"],
            ["0", "Available"],
            ["1", "Reserved"],
            ["2", "Spent"],
        ],
    },
};

export function Explorer() {
    const { view } = useParams();
    const { live } = useBridge();
    if (!view || !(view in VIEWS)) return <Navigate to="/explore/batches" replace />;
    if (!live) return <NotReady />;
    return <ExplorerView key={view} view={view as View} live={live} />;
}

function ExplorerView({ view, live }: { view: View; live: LiveSnapshot }) {
    const navigate = useNavigate();
    const { user } = useBridge();
    const pager = usePager();
    const [filter, setFilter] = useState(FILTERS[view]?.initial ?? "");
    const [ownerInput, setOwnerInput] = useState("");
    const [owner, setOwner] = useState("");
    const hasOwner = view === "withdrawals" || view === "deposits" || view === "addresses";

    const list = useQuery({
        queryKey: ["btcbridge", "explorer", view, filter, owner, pager.cursor],
        placeholderData: keepPreviousData,
        refetchInterval: 10000,
        queryFn: async () => {
            const p = { cursor: pager.cursor, ...(owner ? { owner } : {}), ...(filter ? { status: filter } : {}) };
            switch (view) {
                case "batches":
                    return { view, page: await bridge.batches(p) };
                case "withdrawals":
                    return { view, page: await bridge.withdrawals(p) };
                case "deposits":
                    return { view, page: await bridge.deposits(p) };
                case "utxos":
                    return { view, page: await bridge.utxos(p) };
                case "addresses":
                    return { view, page: await bridge.addresses(p) };
            }
        },
    });
    const data = list.data;
    const batchesOf = (): (BatchSummary | null)[] =>
        data?.view === "batches"
            ? data.page.rows
            : data?.view === "withdrawals"
              ? data.page.rows.map((r) => r.batch)
              : [];
    const obs = useObservations(pendingTxids(batchesOf()));

    return (
        <Card>
            <CardHeader>
                <CardTitle>Explorer</CardTitle>
                <CardDescription>
                    Everything the bridge holds and owes, read from Psibase. Bitcoin source observations are advisory.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                <Tabs value={view} onValueChange={(v) => navigate(`/explore/${v}`)}>
                    <TabsList className="flex-wrap">
                        {Object.entries(VIEWS).map(([v, label]) => (
                            <TabsTrigger key={v} value={v}>
                                {label}
                            </TabsTrigger>
                        ))}
                    </TabsList>
                </Tabs>
                <div className="flex flex-wrap items-center gap-2">
                    {FILTERS[view] && (
                        <Select
                            value={filter}
                            onValueChange={(v) => {
                                setFilter(v);
                                pager.reset();
                            }}
                        >
                            <SelectTrigger className="w-40" aria-label="Status">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {FILTERS[view].options.map(([value, label]) => (
                                    <SelectItem key={value} value={value}>
                                        {label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    )}
                    {hasOwner && (
                        <form
                            className="flex gap-2"
                            onSubmit={(e) => {
                                e.preventDefault();
                                setOwner(ownerInput.trim().replace(/^@/, ""));
                                pager.reset();
                            }}
                        >
                            <Input
                                className="w-48"
                                placeholder="Filter by account"
                                value={ownerInput}
                                onChange={(e) => setOwnerInput(e.target.value)}
                            />
                            <Button type="submit" variant="outline">
                                Filter
                            </Button>
                        </form>
                    )}
                </div>
                {list.isError && <p className="text-destructive text-sm">{list.error.message}</p>}
                {data?.view === "batches" && <BatchList live={live} rows={data.page.rows} obs={obs} />}
                {data?.view === "withdrawals" && (
                    <WithdrawalRows live={live} rows={data.page.rows} obs={obs} account={user} />
                )}
                {data?.view === "deposits" && <DepositRows rows={data.page.rows} />}
                {data?.view === "utxos" && (
                    <RecordTable head={["Outpoint", "Amount", "State", "Deposit account / derivation", "Bitcoin block"]}>
                        {data.page.rows.map(({ utxo: u, address: a }) => (
                            <TableRow key={u.id}>
                                <TableCell>
                                    <TxId txid={u.txid} />
                                    <Sub>Output {u.vout}</Sub>
                                </TableCell>
                                <TableCell>{btc(u.value)}</TableCell>
                                <TableCell>
                                    <Badge variant="secondary">{["Available", "Reserved", "Spent"][u.status]}</Badge>
                                    {u.batch > 0 && (
                                        <Sub>
                                            <Link className="underline" to={`/explore/batch/${u.batch}`}>
                                                Batch #{u.batch}
                                            </Link>
                                        </Sub>
                                    )}
                                </TableCell>
                                <TableCell>
                                    {a ? a.owner : "Bridge change"}
                                    <Sub>
                                        Branch {u.branch} / index {u.index}
                                    </Sub>
                                </TableCell>
                                <TableCell>
                                    {u.height}
                                    <Sub>
                                        <span className="font-mono" title={u.block}>
                                            {shortHash(u.block)}
                                        </span>
                                    </Sub>
                                </TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                )}
                {data?.view === "addresses" && (
                    <RecordTable head={["Index", "Psibase recipient", "Bitcoin deposit address", "Output script"]}>
                        {data.page.rows.map((a) => (
                            <TableRow key={a.index}>
                                <TableCell>{a.index}</TableCell>
                                <TableCell>{a.owner}</TableCell>
                                <TableCell className="whitespace-normal">
                                    <span className="inline-flex items-center gap-1 font-mono text-xs break-all">
                                        {a.address}
                                        <CopyButton text={a.address} ariaLabel="Copy deposit address" />
                                    </span>
                                </TableCell>
                                <TableCell className="max-w-64 font-mono text-xs break-all whitespace-normal">
                                    {a.script}
                                </TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                )}
                <Pager
                    page={pager.page}
                    hasPrev={pager.hasPrev}
                    hasNext={!!data?.page.next}
                    onPrev={pager.prev}
                    onNext={() => pager.next(data?.page.next ?? null)}
                />
            </CardContent>
        </Card>
    );
}

function BatchList({
    live,
    rows,
    obs,
}: {
    live: LiveSnapshot;
    rows: BatchSummary[];
    obs: ReturnType<typeof useObservations>;
}) {
    const { coordinator, source } = useBridge();
    const send = useBridgeMutation((id: number) => broadcast(coordinator(), id), {
        loading: "Broadcasting the signed transaction",
        success: (txid: string) => `Submitted to the Bitcoin source: ${shortHash(txid)}`,
    });
    if (!rows.length)
        return (
            <p className="text-muted-foreground py-6 text-center text-sm">
                No transactions. Queued withdrawals form a batch when the time or request threshold is reached.
            </p>
        );
    return (
        <div className="grid gap-3 md:grid-cols-2">
            {rows.map(({ batch: b, transaction: t, revisions }) => (
                <Card key={b.id} className="gap-3 py-4">
                    <CardHeader className="px-4">
                        <CardTitle className="flex items-center justify-between gap-2 text-base">
                            <span>
                                Batch #{b.id} <span className="text-muted-foreground text-xs">revision {b.current_revision}</span>
                            </span>
                            <Badge variant={b.status === 1 ? "default" : "secondary"}>
                                {batchStage(live, b, t, revisions, obs)}
                            </Badge>
                        </CardTitle>
                        <CardDescription>
                            {b.requests.length} withdrawals · {t.input_count} inputs · miner fee {btc(t.fee)}
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="flex flex-wrap items-center gap-2 px-4">
                        <TxId txid={t.txid} />
                        <Button asChild size="sm" variant="outline" className="ml-auto">
                            <Link to={`/explore/batch/${b.id}`}>Inspect</Link>
                        </Button>
                        {b.status === 0 && t.ready && (
                            <Button size="sm" disabled={!source.url || send.isPending} onClick={() => send.mutate(b.id)}>
                                Broadcast
                            </Button>
                        )}
                    </CardContent>
                </Card>
            ))}
        </div>
    );
}
