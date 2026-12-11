import type * as React from "react";
import { Link } from "react-router-dom";

import { fmtBtc, shortHash, when } from "@/lib/format";
import { type Observations, cancellable, withdrawalStage } from "@/lib/stage";
import type { BatchSummary, DepositReceipt, LiveSnapshot, RetiredRequest, WithdrawalRequest } from "@/lib/types";

import { CopyButton } from "@shared/components/copy-button";
import { Badge } from "@shared/shadcn/ui/badge";
import { Button } from "@shared/shadcn/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@shared/shadcn/ui/table";

export function RecordTable({ head, children, empty }: { head: string[]; children: React.ReactNode[]; empty?: string }) {
    return (
        <Table>
            <TableHeader>
                <TableRow>
                    {head.map((h, n) => (
                        <TableHead key={n}>{h}</TableHead>
                    ))}
                </TableRow>
            </TableHeader>
            <TableBody>
                {children.length ? (
                    children
                ) : (
                    <TableRow>
                        <TableCell colSpan={head.length} className="text-muted-foreground py-6 text-center">
                            {empty ?? "No matching records."}
                        </TableCell>
                    </TableRow>
                )}
            </TableBody>
        </Table>
    );
}

export const Sub = ({ children }: { children: React.ReactNode }) => (
    <div className="text-muted-foreground text-xs">{children}</div>
);

export function TxId({ txid }: { txid: string }) {
    if (!txid) return <span className="text-muted-foreground">—</span>;
    return (
        <span className="inline-flex items-center gap-1 font-mono text-xs" title={txid}>
            {shortHash(txid)}
            <CopyButton text={txid} ariaLabel="Copy transaction ID" />
        </span>
    );
}

export const btc = (sats: number | string) => `${fmtBtc(sats)} BTC`;

export function WithdrawalRows({
    live,
    rows,
    obs,
    account,
    onCancel,
    cancelling,
}: {
    live: LiveSnapshot;
    rows: { withdrawal: WithdrawalRequest; batch: BatchSummary | null }[];
    obs: Observations;
    account?: string | null;
    onCancel?: (id: number) => void;
    cancelling?: boolean;
}) {
    return (
        <RecordTable head={["Withdrawal", "Amount received", "State", "Bitcoin destination", "Transaction", ""]}>
            {rows.map(({ withdrawal: w, batch: b }) => (
                <TableRow key={w.id}>
                    <TableCell>
                        #{w.id}
                        <Sub>{w.owner}</Sub>
                    </TableCell>
                    <TableCell>
                        {btc(w.amount)}
                        <Sub>
                            {w.status === 2
                                ? `Network fee ${btc(w.paid_fee)} · returned ${btc(w.max_fee - w.paid_fee)}`
                                : `Fee cap ${btc(w.max_fee)}`}
                        </Sub>
                    </TableCell>
                    <TableCell className="whitespace-normal">
                        <Badge variant={w.status === 2 ? "default" : "secondary"}>{withdrawalStage(live, w, b, obs)}</Badge>
                        {w.batch > 0 && (
                            <Sub>
                                <Link className="underline" to={`/explore/batch/${w.batch}`}>
                                    Inspect batch #{w.batch}
                                </Link>
                            </Sub>
                        )}
                    </TableCell>
                    <TableCell className="max-w-48 font-mono text-xs break-all whitespace-normal">{w.address}</TableCell>
                    <TableCell>
                        <TxId txid={w.txid || b?.transaction.txid || ""} />
                    </TableCell>
                    <TableCell>
                        {onCancel && cancellable(w) && w.owner === account && (
                            <Button size="sm" variant="outline" disabled={cancelling} onClick={() => onCancel(w.id)}>
                                Cancel
                            </Button>
                        )}
                    </TableCell>
                </TableRow>
            ))}
        </RecordTable>
    );
}

export function DepositRows({ rows }: { rows: DepositReceipt[] }) {
    return (
        <RecordTable head={["Bitcoin transaction", "Recipient", "Deposited / credited", "Fee / reward", "Proof publisher"]}>
            {rows.map((d) => (
                <TableRow key={d.id}>
                    <TableCell>
                        <TxId txid={d.txid} />
                        <Sub>
                            Output {d.vout} · block {d.height}
                        </Sub>
                    </TableCell>
                    <TableCell>
                        {d.owner}
                        <Sub>{Number(d.credited_at) ? when(d.credited_at) : "Earlier deposit"}</Sub>
                    </TableCell>
                    <TableCell>
                        {btc(d.value)}
                        <Sub>Credited {btc(d.credited)}</Sub>
                    </TableCell>
                    <TableCell>
                        {btc(d.fee)}
                        <Sub>Publisher reward {btc(d.bounty)}</Sub>
                    </TableCell>
                    <TableCell>
                        {d.publisher ?? "Not recorded"}
                        <Sub>{d.legacy ? "Earlier deposit · no reward" : `${d.fee_bps / 100}% deposit fee`}</Sub>
                    </TableCell>
                </TableRow>
            ))}
        </RecordTable>
    );
}

/// Cancelled withdrawals are not chain state: they come from the node's event log, which a node
/// may prune.
export function RetiredRows({ rows }: { rows: RetiredRequest[] }) {
    return (
        <RecordTable head={["Withdrawal", "Amount", "Bitcoin destination", "Cancelled"]}>
            {rows.map((r) => (
                <TableRow key={String(r.id)}>
                    <TableCell>
                        #{String(r.id)}
                        <Sub>{r.owner}</Sub>
                    </TableCell>
                    <TableCell>
                        {btc(r.amount)}
                        <Sub>
                            Fee allowance {btc(r.max_fee)} · bridge fee {btc(r.service_fee)}, all returned
                        </Sub>
                    </TableCell>
                    <TableCell className="max-w-48 font-mono text-xs break-all whitespace-normal">{r.address}</TableCell>
                    <TableCell>{when(r.retired)}</TableCell>
                </TableRow>
            ))}
        </RecordTable>
    );
}

export function Pager({
    page,
    hasPrev,
    hasNext,
    onPrev,
    onNext,
}: {
    page: number;
    hasPrev: boolean;
    hasNext: boolean;
    onPrev: () => void;
    onNext: () => void;
}) {
    return (
        <div className="flex items-center justify-end gap-2 text-sm">
            <span className="text-muted-foreground">Page {page}</span>
            <Button size="sm" variant="outline" disabled={!hasPrev} onClick={onPrev}>
                Previous
            </Button>
            <Button size="sm" variant="outline" disabled={!hasNext} onClick={onNext}>
                Next
            </Button>
        </div>
    );
}
