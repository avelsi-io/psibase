import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router-dom";

import { Facts } from "@/components/facts";
import { NotReady } from "@/components/not-ready";
import { RecordTable, Sub, TxId, btc } from "@/components/records";
import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { useObservations } from "@/hooks/use-observations";
import { bridge } from "@/lib/api";
import { broadcast, collect, completeTransaction } from "@/lib/coordinator";
import { shortHash, when } from "@/lib/format";
import { batchStage } from "@/lib/stage";
import type { LiveSnapshot } from "@/lib/types";

import { Badge } from "@shared/shadcn/ui/badge";
import { Button } from "@shared/shadcn/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { TableCell, TableRow } from "@shared/shadcn/ui/table";
import { Textarea } from "@shared/shadcn/ui/textarea";

export function BatchPage() {
    const { live } = useBridge();
    const id = Number(useParams().id);
    if (!live) return <NotReady />;
    return <BatchDetailView id={id} live={live} />;
}

function BatchDetailView({ id, live }: { id: number; live: LiveSnapshot }) {
    const { user, coordinator, source } = useBridge();
    const detail = useQuery({
        queryKey: ["btcbridge", "batch", id],
        queryFn: () => bridge.batch(id),
        retry: false,
        refetchInterval: 10000,
    });
    const d = detail.data;
    const obs = useObservations(d ? d.revisions.map((r) => r.txid) : []);

    const send = useBridgeMutation(() => broadcast(coordinator(), id), {
        loading: "Broadcasting the signed transaction",
        success: (txid: string) => `Submitted to the Bitcoin source: ${shortHash(txid)}`,
    });
    const gather = useBridgeMutation(() => collect(coordinator(), id), {
        loading: "Submitting signature requests and responses",
        success: "Submitted. Signing providers publish signatures independently.",
    });
    const complete = useBridgeMutation((txid: string) => completeTransaction(coordinator(), txid), {
        loading: "Relaying headers and verifying the payment proof",
        success: "Payment proved on Psibase. The batch is complete.",
    });

    const back = (
        <Button asChild variant="ghost" size="sm" className="self-start">
            <Link to="/explore/batches">
                <ArrowLeft /> Transactions
            </Link>
        </Button>
    );
    if (detail.isError)
        return (
            <div className="flex flex-col gap-3">
                {back}
                <p className="text-destructive text-sm">{detail.error.message}</p>
            </div>
        );
    if (!d)
        return (
            <div className="flex flex-col gap-3">
                {back}
                <p className="text-muted-foreground text-sm">Loading batch #{id}…</p>
            </div>
        );

    const t = d.transaction,
        b = d.batch,
        required = live.relay.required,
        finished = b.status === 1,
        confirmedRevision = d.revisions.find((r) => obs.get(r.txid)?.kind === "confirmed"),
        proofTxid = confirmedRevision?.txid ?? t.txid,
        status = obs.get(proofTxid),
        confirmations = status?.kind === "confirmed" ? status.confirmations : 0,
        completeProviders = d.providers.filter((p) => p.signed === p.total && p.total > 0).length,
        needsRequests = d.providers.some((p) => p.requested < p.total),
        needsGather = d.providers.some((p) => p.signed === p.total && !p.gathered);
    const overall =
        !finished && confirmedRevision
            ? batchStage(live, b, t, d.revisions, obs)
            : !finished && live.commit_num < t.authorized_block
              ? "Waiting for Psibase finality"
              : !t.ready && !finished
                ? completeProviders >= 2
                    ? "Signatures published · ready to assemble"
                    : `Waiting for signatures · ${completeProviders}/2 complete signer responses`
                : batchStage(live, b, t, d.revisions, obs);

    return (
        <div className="flex flex-col gap-4">
            {back}
            <Card>
                <CardHeader>
                    <CardDescription>Withdrawal transaction</CardDescription>
                    <CardTitle className="flex flex-wrap items-center gap-3">
                        Batch #{b.id} · revision {t.revision}
                        <Badge variant={finished ? "default" : "secondary"} data-testid="batch-stage">
                            {overall}
                        </Badge>
                    </CardTitle>
                    <CardDescription>
                        {finished
                            ? "Bitcoin payment proved on Psibase."
                            : `Two of three providers must sign every input. Publication, collection, broadcast and the ${required}-confirmation proof are separate steps anyone can take.`}
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    {confirmedRevision && confirmedRevision.revision !== t.revision && (
                        <p className="text-muted-foreground text-sm">
                            The Bitcoin source reports revision {confirmedRevision.revision} confirmed. Its proof can
                            settle this batch; the newer revision does not need more signatures.
                        </p>
                    )}
                    {!finished && (
                        <div className="flex flex-wrap gap-2">
                            {!confirmedRevision && t.ready && (
                                <Button disabled={!source.url || send.isPending} onClick={() => send.mutate()}>
                                    Broadcast BTC now
                                </Button>
                            )}
                            {!confirmedRevision && (needsRequests || needsGather) && (
                                <Button variant="outline" disabled={!user || gather.isPending} onClick={() => gather.mutate()}>
                                    {needsRequests ? "Publish signature requests" : "Collect published signatures"}
                                </Button>
                            )}
                            {status?.kind === "confirmed" && (
                                <Button
                                    variant="outline"
                                    disabled={!user || confirmations < required || complete.isPending}
                                    onClick={() => complete.mutate(proofTxid)}
                                >
                                    {confirmations >= required
                                        ? "Verify confirmation proof"
                                        : `Wait for ${required} confirmations (${confirmations})`}
                                </Button>
                            )}
                            <Button variant="ghost" onClick={() => detail.refetch()}>
                                Refresh
                            </Button>
                        </div>
                    )}
                    <Facts
                        rows={[
                            ["Bitcoin txid", <TxId txid={t.txid} />],
                            ["Miner fee", `${btc(t.fee)} · ${t.fee_rate} sat/vB policy`],
                            ["Change retained in custody", btc(t.change)],
                            ["Inputs / outputs", `${t.input_count} / ${t.output_count}`],
                            ["Created", when(b.created)],
                        ]}
                    />
                    <div className="grid gap-3 sm:grid-cols-3">
                        {d.providers.map((p) => (
                            <div key={p.signer} className="rounded-lg border p-3 text-sm">
                                <div className="font-medium">
                                    Signer {p.signer + 1} · {p.provider}
                                </div>
                                <div>
                                    {p.signed}/{p.total} input signatures published
                                </div>
                                <Sub>
                                    {p.gathered
                                        ? "Collected by the bridge"
                                        : p.signed === p.total
                                          ? "Ready to collect"
                                          : p.requested < p.total
                                            ? "Signature requests still need publication"
                                            : "Waiting for the signing provider"}
                                </Sub>
                            </div>
                        ))}
                    </div>
                    <p className="text-muted-foreground text-xs">
                        Bitcoin source observations are advisory. Only a valid proof against the relay&apos;s confirmed
                        chain completes a withdrawal; a broadcast response is not settlement.
                    </p>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Reserved inputs</CardTitle>
                </CardHeader>
                <CardContent>
                    <RecordTable head={["Input", "Value", "Public derivation", "Signature progress"]}>
                        {d.inputs.map(({ input: i, signatures }, n) => (
                            <TableRow key={n}>
                                <TableCell>
                                    {n} · <TxId txid={i.txid} />
                                    <Sub>Output {i.vout}</Sub>
                                </TableCell>
                                <TableCell>{btc(i.value)}</TableCell>
                                <TableCell>
                                    Branch {i.branch} / index {i.index}
                                </TableCell>
                                <TableCell>
                                    {[0, 1, 2].map((s) => {
                                        const sig = signatures.find((r) => r.signer === s);
                                        return (
                                            <Sub key={s}>
                                                Signer {s + 1}:{" "}
                                                {sig?.published ? "Signature published" : sig ? "Requested" : "Not requested"}
                                                {sig ? ` · request #${sig.request}` : ""}
                                            </Sub>
                                        );
                                    })}
                                </TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Withdrawals in this batch</CardTitle>
                </CardHeader>
                <CardContent>
                    <RecordTable head={["Request", "Amount received", "Bitcoin destination", "Network fee charged"]}>
                        {d.withdrawals.map((w) => (
                            <TableRow key={w.id}>
                                <TableCell>
                                    #{w.id} · {w.owner}
                                </TableCell>
                                <TableCell>{btc(w.amount)}</TableCell>
                                <TableCell className="font-mono text-xs break-all whitespace-normal">{w.address}</TableCell>
                                <TableCell>{finished ? btc(w.paid_fee) : `Within ${btc(w.max_fee)} cap`}</TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Revisions and bytes</CardTitle>
                    <CardDescription>
                        A previously registered revision can still settle this batch. Broadcasting always uses the
                        latest authorized revision.
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    <RecordTable head={["Revision", "Transaction", "Miner fee", "Signing"]}>
                        {d.revisions.map((r) => (
                            <TableRow key={r.revision}>
                                <TableCell>
                                    {r.revision}
                                    {r.revision === b.current_revision ? " · current" : ""}
                                </TableCell>
                                <TableCell>
                                    <TxId txid={r.txid} />
                                </TableCell>
                                <TableCell>{btc(r.fee)}</TableCell>
                                <TableCell>{r.ready ? "Fully signed" : "Collecting signatures"}</TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                    <details className="text-sm">
                        <summary className="text-muted-foreground cursor-pointer">Transaction bytes</summary>
                        <div className="mt-2 flex flex-col gap-2">
                            <label className="text-xs">Fully signed Bitcoin transaction</label>
                            <Textarea
                                readOnly
                                rows={4}
                                className="font-mono text-xs"
                                value={
                                    d.raw ||
                                    (finished
                                        ? "Confirmed on Bitcoin; signed bytes were not assembled on Psibase."
                                        : "Not fully signed yet")
                                }
                            />
                            <label className="text-xs">Deterministic unsigned transaction</label>
                            <Textarea readOnly rows={4} className="font-mono text-xs" value={d.unsigned} />
                        </div>
                    </details>
                </CardContent>
            </Card>
        </div>
    );
}
