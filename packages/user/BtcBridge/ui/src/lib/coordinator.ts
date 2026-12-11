// The public coordination anyone can do from a browser, normally done by relayers: relay Bitcoin
// headers, publish deposit and payment proofs, request and collect custody signatures, and
// broadcast signed withdrawals. Every proof is verified again by the services; the Bitcoin source
// is never trusted.
import { Transaction } from "@scure/btc-signer";

import { bridge } from "./api";
import {
    HEADER_BATCH,
    SIGNET_BATCH,
    custodyAddress,
    fetchSignetBlock,
    fromHex,
    toHex,
} from "./bitcoin";
import { type Esplora, isNotFound } from "./esplora";
import { type BridgeAction, submitActions } from "./plugin";
import type {
    DepositAddress,
    DepositReceipt,
    FeeTerms,
    LiveSnapshot,
    Utxo,
} from "./types";

export type Coordinator = {
    account: string;
    esplora: Esplora;
    /// A fresh snapshot of the bridge for the connected account.
    load: () => Promise<LiveSnapshot>;
    progress?: (message: string) => void;
};

/// Signet headers travel with their coinbase proof: four requests per block. One sync relays at
/// most this many.
const SIGNET_SYNC_LIMIT = 4 * SIGNET_BATCH;
const HEADER_SYNC_LIMIT = 8 * HEADER_BATCH;

const action = (
    c: Coordinator,
    service: string,
    method: string,
    data: unknown,
): BridgeAction => ({ sender: c.account, service, method, data });

function requireAccount(c: Coordinator) {
    if (!c.account) throw Error("Log in to send transactions.");
}

/// Relay the headers the relay is missing, from the last block it shares with the Bitcoin source.
/// Returns how many headers are still behind.
export async function syncHeaders(c: Coordinator): Promise<number> {
    requireAccount(c);
    const s = await c.load();
    const remote = Number(await c.esplora("/blocks/tip/height"));
    if (!Number.isSafeInteger(remote))
        throw Error("Bitcoin source returned an invalid tip height.");
    let common = Math.min(remote, s.relay.height);
    for (let tries = 0; ; tries++) {
        const theirs = String(await c.esplora(`/block-height/${common}`));
        const ours = await bridge.header(common);
        if (theirs === ours?.id) break;
        if (common <= s.relay.checkpoint_height || tries >= 128)
            throw Error("Bitcoin source disagrees beyond the supported fork window.");
        common--;
    }
    if (s.relay.network === "signet") {
        // The relay takes a signet header only with its coinbase transaction and Merkle branch
        // (BIP 325 block signature).
        const last = Math.min(remote, common + SIGNET_SYNC_LIMIT);
        for (let h = common + 1; h <= last; ) {
            const blocks = [];
            for (; h <= last && blocks.length < SIGNET_BATCH; h++)
                blocks.push(await fetchSignetBlock(c.esplora, h));
            c.progress?.(`Relaying signet headers through ${h - 1} of ${remote}`);
            await submitActions([action(c, "btcrelay", "signetHeaders", { blocks })]);
        }
        return remote - last;
    }
    const last = Math.min(remote, common + HEADER_SYNC_LIMIT);
    for (let h = common + 1; h <= last; ) {
        const headers: string[] = [];
        for (; h <= last && headers.length < HEADER_BATCH; h++) {
            const hash = await c.esplora(`/block-height/${h}`);
            headers.push(String(await c.esplora(`/block/${hash}/header`)));
        }
        c.progress?.(`Relaying Bitcoin headers through ${h - 1} of ${remote}`);
        await submitActions([action(c, "btcrelay", "headers", { headers })]);
    }
    return remote - last;
}

type TxStatus = {
    confirmed: boolean;
    block_height?: number;
    block_hash?: string;
};
type ProofArgs = {
    raw: string;
    block: string;
    siblings: string[];
    position: number;
};

/// The Merkle proof of a confirmed transaction, once it has the relay's confirmation depth.
export async function transactionProof(
    c: Coordinator,
    s: LiveSnapshot,
    txid: string,
): Promise<{ status: TxStatus; args: ProofArgs } | null> {
    const info = (await c.esplora(`/tx/${txid}`)) as { status: TxStatus };
    if (!info.status.confirmed) return null;
    const proof = (await c.esplora(`/tx/${txid}/merkle-proof`)) as {
        block_height: number;
        merkle: string[];
        pos: number;
    };
    const block =
        info.status.block_hash ??
        String(await c.esplora(`/block-height/${proof.block_height}`));
    if (s.relay.height - proof.block_height + 1 < s.relay.required) return null;
    return {
        status: info.status,
        args: {
            raw: String(await c.esplora(`/tx/${txid}/hex`)),
            block: String(block),
            siblings: proof.merkle,
            position: proof.pos,
        },
    };
}

export type DepositOutput = {
    vout: number;
    value: number;
    binding: DepositAddress;
    known: Utxo | null;
    receipt: DepositReceipt | null;
};
export type DepositCandidate = {
    txid: string;
    raw: string;
    proof: { merkle: string[]; pos: number } | null;
    block: string;
    height: number;
    /// Confirmations the Bitcoin source reports.
    reported: number;
    outputs: DepositOutput[];
    fees: FeeTerms;
};

export function feeAmounts(value: number, fees: FeeTerms) {
    const fee = Number((BigInt(value) * BigInt(fees.fee_bps)) / 10000n);
    const bounty = Number((BigInt(fee) * BigInt(fees.publisher_bps)) / 10000n);
    return { fee, bounty, net: value - fee };
}

function transactionBytes(hex: string) {
    if (!/^(?:[a-f0-9]{2})+$/i.test(hex) || hex.length > 2_000_000)
        throw Error("Bitcoin source returned an invalid or oversized transaction.");
    return fromHex(hex.toLowerCase(), "transaction");
}

/// What a Bitcoin transaction paid to registered deposit addresses, with each address derived
/// again here from the three public roots.
export async function findDeposit(
    c: Coordinator,
    s: LiveSnapshot,
    txid: string,
): Promise<DepositCandidate> {
    txid = txid.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid))
        throw Error("Paste a 64-character Bitcoin transaction ID.");
    const [info, raw, bridgeTx] = await Promise.all([
        c.esplora(`/tx/${txid}`) as Promise<{ status: TxStatus }>,
        c.esplora(`/tx/${txid}/hex`),
        bridge.transaction(txid),
    ]);
    if (bridgeTx)
        throw Error(`This is bridge withdrawal batch #${bridgeTx.batch}, not a new deposit.`);
    const transaction = Transaction.fromRaw(transactionBytes(String(raw)), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
    });
    if (transaction.id !== txid)
        throw Error("Bitcoin transaction bytes do not match the requested transaction ID.");
    let proof: DepositCandidate["proof"] = null,
        block = "",
        height = 0,
        reported = 0;
    if (info.status?.confirmed) {
        const p = (await c.esplora(`/tx/${txid}/merkle-proof`)) as {
            block_height: number;
            merkle: string[];
            pos: number;
        };
        proof = { merkle: p.merkle, pos: p.pos };
        height = Number(p.block_height);
        block = String(info.status.block_hash ?? (await c.esplora(`/block-height/${height}`)));
        const tip = Number(await c.esplora("/blocks/tip/height"));
        if (!Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(tip) || tip < height)
            throw Error("Bitcoin source returned an invalid block height.");
        reported = tip - height + 1;
    }
    const outputs: DepositOutput[] = [];
    for (let vout = 0; vout < transaction.outputsLength; vout++) {
        const output = transaction.getOutput(vout);
        if (!output.script || output.amount === undefined) continue;
        const script = toHex(output.script);
        if (script.length !== 68 || !script.startsWith("0020")) continue;
        const binding = await bridge.depositAddress(script);
        if (!binding) continue;
        if (custodyAddress(s.policy.network, s.policy.xpubs, 0, binding.index) !== binding.address)
            throw Error("Registered deposit address failed independent public derivation.");
        const known = await bridge.outpoint(txid, vout);
        const receipt = known ? await bridge.deposit(txid, vout) : null;
        const value = Number(output.amount);
        if (!Number.isSafeInteger(value) || value <= 0) throw Error("Invalid Bitcoin output amount.");
        outputs.push({ vout, value, binding, known, receipt });
    }
    if (!outputs.length)
        throw Error("This transaction has no outputs to a registered BTC Bridge deposit address.");
    return { txid, raw: String(raw), proof, block, height, reported, outputs, fees: { ...s.deposit_fee_terms } };
}

const ALREADY = /already processed|not a new deposit|Bridge-originated/i;

async function depositProofs(c: Coordinator, s: LiveSnapshot, d: DepositCandidate) {
    const eligible = d.outputs.filter((o) => !o.known && o.value >= s.policy.min_deposit);
    for (const output of eligible) {
        try {
            await submitActions([
                action(c, "btcbridge", "deposit", {
                    raw: d.raw,
                    block: d.block,
                    siblings: d.proof!.merkle,
                    position: d.proof!.pos,
                    vout: output.vout,
                }),
            ]);
        } catch (error) {
            if (!ALREADY.test(String((error as Error).message))) throw error;
        }
    }
    return eligible;
}

/// Relay missing headers, check the deposit's block is canonical and deep enough, then submit
/// one proof per unclaimed output. Refuses if the deposit fee terms changed since `quoted`.
export async function submitDeposit(c: Coordinator, txid: string, quoted: FeeTerms) {
    requireAccount(c);
    let s = await c.load();
    const d = await findDeposit(c, s, txid);
    if (JSON.stringify(quoted) !== JSON.stringify(d.fees))
        throw Error("The deposit fee policy changed. Review the updated credit and reward before submitting again.");
    if (d.reported < s.relay.required)
        throw Error(`Wait for ${s.relay.required} Bitcoin confirmations.`);
    await syncHeaders(c);
    s = await c.load();
    const canonical = await bridge.header(d.height);
    if (canonical?.id !== d.block || s.relay.height - d.height + 1 < s.relay.required)
        throw Error("The deposit block is not confirmed in the canonical relay chain. No Merkle proof was submitted.");
    const eligible = await depositProofs(c, s, d);
    if (!eligible.length) throw Error("All eligible outputs have already been credited.");
}

/// Publish a confirmed withdrawal's payment proof.
export async function completeTransaction(c: Coordinator, txid: string) {
    requireAccount(c);
    await syncHeaders(c);
    const s = await c.load();
    const p = await transactionProof(c, s, txid);
    if (!p) throw Error(`Wait for ${s.relay.required} confirmed Bitcoin blocks.`);
    const canonical = await bridge.header(p.status.block_height!);
    if (canonical?.id !== p.args.block) throw Error("Transaction block is not canonical in the relay.");
    await submitActions([action(c, "btcbridge", "complete", p.args)]);
}

/// Send a batch's fully signed transaction, as Psibase stores it, to the Bitcoin source. Needs no
/// account.
export async function broadcast(c: Coordinator, batch: number): Promise<string> {
    const d = await bridge.batch(batch);
    if (d.batch.status !== 0) throw Error("This batch is already complete.");
    if (!d.raw || !d.transaction.ready) throw Error("Every input needs two signatures before broadcast.");
    try {
        const response = await c.esplora("/tx", {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: d.raw,
        });
        if (String(response).trim().toLowerCase() !== d.transaction.txid)
            throw Error("Bitcoin source returned a different transaction ID.");
    } catch (error) {
        if (!/already.*(known|mempool|chain)|already exists/i.test((error as Error).message)) throw error;
    }
    return d.transaction.txid;
}

/// Publish signature requests for a batch's current revision, or collect published signatures.
export async function collect(c: Coordinator, batch: number) {
    requireAccount(c);
    const d = await bridge.batch(batch);
    if (d.batch.status !== 0) return;
    const actions: BridgeAction[] = [];
    for (const p of d.providers) {
        if (p.gathered) continue;
        const rev = d.batch.current_revision;
        if (p.requested < p.total)
            actions.push(action(c, "btcbridge", "requestSigs", { batch, rev, signer: p.signer, max_requests: 16 }));
        else if (p.signed === p.total)
            actions.push(action(c, "btcbridge", "gather", { batch, rev, signer: p.signer }));
    }
    for (const a of actions) await submitActions([a]);
    return actions.length;
}

/// What the Bitcoin source says about a transaction. Advisory only.
export type Observation =
    | { kind: "confirmed"; height: number; confirmations: number }
    | { kind: "mempool" }
    | { kind: "missing" }
    | { kind: "unavailable" };
export async function observe(esplora: Esplora, txid: string): Promise<Observation> {
    try {
        const info = (await esplora(`/tx/${txid}`)) as { status: TxStatus };
        if (!info.status.confirmed) return { kind: "mempool" };
        const tip = Number(await esplora("/blocks/tip/height"));
        const height = info.status.block_height ?? 0;
        return { kind: "confirmed", height, confirmations: Math.max(0, tip - height + 1) };
    } catch (error) {
        return isNotFound(error) ? { kind: "missing" } : { kind: "unavailable" };
    }
}

/// One round of public coordination: relay headers, publish deposit proofs for a page of deposit
/// addresses, move pending batches through signing, broadcast and settle them, and form a batch
/// when one is due. What one round does not finish, the next continues.
export async function participate(c: Coordinator, cursor: string | null): Promise<string | null> {
    requireAccount(c);
    await syncHeaders(c);
    let s = await c.load();
    const page = await bridge.addresses({ limit: 10, cursor });
    const scan = new Map<string, DepositAddress>();
    for (const a of [...s.addresses.slice(0, 10), ...page.rows]) scan.set(a.address, a);
    for (const a of scan.values()) {
        const outputs = (await c.esplora(`/address/${a.address}/utxo`)) as { txid: string }[];
        for (const txid of new Set(outputs.map((u) => u.txid))) {
            try {
                const d = await findDeposit(c, s, txid);
                if (d.reported < s.relay.required || !d.proof) continue;
                const canonical = await bridge.header(d.height);
                if (canonical?.id !== d.block || s.relay.height - d.height + 1 < s.relay.required) continue;
                await depositProofs(c, s, d);
            } catch (error) {
                if (!/bridge withdrawal batch|already processed/i.test((error as Error).message)) throw error;
            }
        }
    }
    s = await c.load();
    const mined = new Set<number>();
    for (const b of s.batches.filter((b) => b.status === 0)) {
        for (const r of s.revisions.filter((r) => r.batch === b.id)) {
            const status = await observe(c.esplora, JSON.parse(r.plan).txid);
            if (status.kind === "confirmed") mined.add(b.id);
        }
        if (mined.has(b.id)) continue;
        const rev = s.revisions.find((r) => r.batch === b.id && r.revision === b.current_revision);
        if (!rev || rev.raw) continue;
        const plan = JSON.parse(rev.plan) as { inputs: unknown[] };
        for (let signer = 0; signer < 3; signer++) {
            const done = s.signatures.some(
                (x) => x.batch === b.id && x.revision === b.current_revision && x.signer === signer,
            );
            if (done) continue;
            const links = s.signing_links.filter(
                (l) => l.batch === b.id && l.revision === b.current_revision && l.signer === signer,
            );
            if (links.length < plan.inputs.length)
                await submitActions([
                    action(c, "btcbridge", "requestSigs", { batch: b.id, rev: b.current_revision, signer, max_requests: 16 }),
                ]);
            else if (links.every((l) => s.hash_requests.some((r) => r.id === l.request && r.signature)))
                await submitActions([action(c, "btcbridge", "gather", { batch: b.id, rev: b.current_revision, signer })]);
        }
    }
    for (const revision of s.revisions) {
        const b = s.batches.find((b) => b.id === revision.batch);
        if (b?.status !== 0) continue;
        const plan = JSON.parse(revision.plan) as { txid: string };
        if (revision.revision === b.current_revision && revision.raw && !mined.has(b.id)) {
            try {
                await broadcast(c, b.id);
            } catch (e) {
                if (!/already|mempool|conflict|missing.*input|spent/i.test((e as Error).message)) throw e;
            }
        }
        let proof;
        try {
            proof = await transactionProof(c, s, plan.txid);
        } catch (e) {
            if (isNotFound(e)) continue;
            throw e;
        }
        if (proof) await submitActions([action(c, "btcbridge", "complete", proof.args)]);
    }
    s = await c.load();
    const queued = s.requests.filter((r) => r.status === 0).sort((a, b) => a.id - b.id);
    const free = s.utxos.filter((u) => u.status === 0).reduce((n, u) => n + u.value, 0);
    // A request waiting for the reserve rejoins the queue inside makeBatch.
    const retry = s.requests.some((r) => r.status === 5 && r.amount + s.policy.dust < free);
    const due =
        queued.length &&
        (queued.length >= s.policy.batch_size || s.now >= queued[0].created + s.policy.batch_seconds);
    if (retry || due) {
        try {
            await submitActions([action(c, "btcbridge", "makeBatch", {})]);
        } catch (e) {
            if (!/Insufficient confirmed UTXOs|fee cap|Open batch limit|No pending withdrawals|not due/i.test((e as Error).message))
                throw e;
        }
    }
    return page.next;
}
