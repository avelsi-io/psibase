import type { Observation } from "./coordinator";
import type { Batch, BatchSummary, LiveSnapshot, TransactionSummary, WithdrawalRequest } from "./types";

export type Observations = Map<string, Observation>;

/// Where a pending batch is in its pipeline. Bitcoin source observations are advisory.
export function batchStage(
    s: LiveSnapshot,
    b: Batch,
    t: TransactionSummary,
    revisions: { revision: number; txid: string }[],
    obs: Observations,
): string {
    if (b.status === 1) return "Complete";
    if (s.commit_num < t.authorized_block) return "Waiting for Psibase finality";
    const confirmed = revisions.find((r) => obs.get(r.txid)?.kind === "confirmed");
    const status = obs.get(confirmed?.txid ?? t.txid);
    if (status?.kind === "confirmed")
        return (
            (status.confirmations >= s.relay.required
                ? "Confirmed · awaiting proof"
                : `Bitcoin confirmations · ${status.confirmations}/${s.relay.required}`) +
            (confirmed && confirmed.revision !== t.revision ? ` · revision ${confirmed.revision}` : "")
        );
    if (status?.kind === "mempool") return "Broadcast · seen in Bitcoin mempool";
    if (t.ready && status?.kind === "unavailable") return "Fully signed · Bitcoin source unavailable";
    if (t.ready)
        return status?.kind === "missing" ? "Fully signed · ready to broadcast" : "Fully signed · broadcast not yet observed";
    if (t.published_signers.length >= 2) return "Signatures published · waiting for collection";
    return `Gathering signatures · ${t.gathered.length}/2 collected`;
}

export function withdrawalStage(
    s: LiveSnapshot,
    w: WithdrawalRequest,
    b: BatchSummary | null,
    obs: Observations,
): string {
    switch (w.status) {
        case 0:
            return `Queued · batching every ${s.policy.batch_seconds / 60} min or ${s.policy.batch_size} requests`;
        case 2:
            return "Complete";
        case 3:
            return "Cancelled";
        case 4:
            return "Fee cap too low · cancel and retry";
        case 5:
            return "Waiting for the bridge's reserve · paid when deposits arrive";
    }
    return b ? batchStage(s, b.batch, b.transaction, b.revisions, obs) : "Committed · inspecting batch";
}

/// Withdrawals the owner may still cancel: queued, fee cap too low, or waiting for the reserve.
export const cancellable = (w: WithdrawalRequest) => w.status === 0 || w.status === 4 || w.status === 5;

/// The transaction IDs of pending batches worth asking the Bitcoin source about.
export const pendingTxids = (rows: (BatchSummary | null | undefined)[]) =>
    [
        ...new Set(
            rows
                .filter((b): b is BatchSummary => !!b && b.batch.status === 0)
                .flatMap((b) => (b.revisions.length ? b.revisions : [b.transaction]).map((r) => r.txid)),
        ),
    ].slice(0, 10);
