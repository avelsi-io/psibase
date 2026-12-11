// Bitcoin helpers without React or wallet state: custody address derivation, withdrawal figures,
// and the proofs the relay takes. Nothing here is trusted by the chain; the services verify it
// all. These checks only keep the browser from submitting what a wrong or lying Bitcoin source
// returned.
import { HDKey } from "@scure/bip32";
import {
    Address,
    NETWORK,
    OutScript,
    TEST_NETWORK,
    sortedMultisig,
} from "@scure/btc-signer";

export type Network = "bitcoin" | "signet" | "regtest";
export const NETWORKS: Network[] = ["bitcoin", "signet", "regtest"];

export type Fetch = (path: string) => Promise<unknown>;
export type SignetBlock = { header: string; coinbase: string; branch: string[] };
/// The relay accepts at most this many signet headers in one action.
export const SIGNET_BATCH = 16;
/// And at most this many plain headers.
export const HEADER_BATCH = 32;

const MAIN_VERSIONS = { private: 0x0488ade4, public: 0x0488b21e };
const TEST_VERSIONS = { private: 0x04358394, public: 0x043587cf };

/// Extended-key versions and address prefix per bridge network: signet and regtest use tpub
/// roots; signet addresses are `tb1…`, regtest `bcrt1…`.
export function networkParams(network: string) {
    if (network === "bitcoin") return { versions: undefined, net: NETWORK };
    if (network === "signet")
        return { versions: TEST_VERSIONS, net: TEST_NETWORK };
    if (network === "regtest")
        return {
            versions: TEST_VERSIONS,
            net: { ...TEST_NETWORK, bech32: "bcrt" },
        };
    throw Error(`Unsupported Bitcoin network: ${network}`);
}

/// wsh(sortedmulti(2, A/branch/index, B/branch/index, C/branch/index)), derived from the public
/// roots.
export function custodyAddress(
    network: string,
    xpubs: string[],
    branch: number,
    index: number,
): string {
    const { versions, net } = networkParams(network);
    const keys = xpubs.map(
        (key) =>
            HDKey.fromExtendedKey(key, versions)
                .deriveChild(branch)
                .deriveChild(index).publicKey!,
    );
    return sortedMultisig(2, keys, true, net).address!;
}

/// A signing provider's public root, encoded for a bridge network. signhash publishes
/// network-neutral roots (`xpub…`); the bridge policy names them as the network encodes them
/// (`tpub…` on signet and regtest), and the service checks that they are the same key.
export function rootForNetwork(root: string, network: string): string {
    const { versions } = networkParams(network);
    let key: HDKey;
    try {
        key = HDKey.fromExtendedKey(root, MAIN_VERSIONS);
    } catch {
        key = HDKey.fromExtendedKey(root, TEST_VERSIONS);
    }
    if (key.privateKey) throw Error("A public root was expected.");
    return new HDKey({
        versions: versions ?? MAIN_VERSIONS,
        depth: key.depth,
        index: key.index,
        parentFingerprint: key.parentFingerprint,
        chainCode: key.chainCode!,
        publicKey: key.publicKey!,
    }).publicExtendedKey;
}

// What a withdrawal costs and what the bridge can pay, by the rules of the core library
// (`build_plan`, `budgeted_weight`, `least_fee_share`). Estimates for the form; the service
// decides.
export type WithdrawalPolicy = {
    network: string;
    fee_rate: number;
    service_fee: number;
    min_withdrawal: number;
    dust: number;
    batch_size: number;
    max_inputs: number;
};
export type CustodyOutput = {
    txid: string;
    vout: number;
    value: number;
    height: number;
    status: number;
};
/// Weight units budgeted for one custody input: 41 bytes and a 2-of-3 witness (105 vB).
const INPUT_WEIGHT = 41 * 4 + 256;
/// Length of the output script an address pays to; 34 (the longest standard one) if it does not
/// parse yet.
export function scriptLength(network: string, address: string): number {
    try {
        return OutScript.encode(
            Address(networkParams(network).net).decode(address.trim()),
        ).length;
    } catch {
        return 34;
    }
}
/// Whether an address is valid on the bridge's network.
export function isAddress(network: string, address: string): boolean {
    try {
        Address(networkParams(network).net).decode(address.trim());
        return true;
    } catch {
        return false;
    }
}
/// Virtual size of a batch as the bridge budgets it: custody inputs, the payments, and change.
export function budgetedVsize(inputs: number, paymentScripts: number[]): number {
    const outputs = paymentScripts.reduce((n, len) => n + 9 + len, 0) + 43;
    return Math.ceil((4 * (10 + outputs) + 2 + INPUT_WEIGHT * inputs) / 4);
}
/// The least network fee a request can ever be charged: a full batch, one input, shared equally.
export function leastFeeShare(policy: WithdrawalPolicy, script: number): number {
    const requests = Math.max(1, policy.batch_size),
        scripts = Array(requests).fill(22);
    scripts[0] = script;
    return Math.floor((budgetedVsize(1, scripts) * policy.fee_rate) / requests);
}
function available(
    policy: WithdrawalPolicy,
    outputs: CustodyOutput[],
): CustodyOutput[] {
    return outputs
        .filter((o) => o.status === 0)
        .sort(
            (a, b) =>
                a.height - b.height ||
                (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0) ||
                a.vout - b.vout,
        )
        .slice(0, policy.max_inputs);
}
/// A request paid alone: the inputs the bridge would spend (oldest first, as it selects them),
/// the fee, and the change. `null` when the available outputs cannot pay it: the bridge always
/// keeps at least `dust` as change.
export function quoteAlone(
    policy: WithdrawalPolicy,
    outputs: CustodyOutput[],
    script: number,
    amount: number,
): { inputs: number; fee: number; change: number } | null {
    let value = 0,
        n = 0;
    for (const o of available(policy, outputs)) {
        value += o.value;
        n++;
        const fee = budgetedVsize(n, [script]) * policy.fee_rate;
        if (value >= amount + fee + policy.dust)
            return { inputs: n, fee, change: value - amount - fee };
    }
    return null;
}
/// The largest amount the available outputs could pay alone.
export function mostPayableAlone(
    policy: WithdrawalPolicy,
    outputs: CustodyOutput[],
    script: number,
): number {
    let value = 0,
        n = 0,
        most = 0;
    for (const o of available(policy, outputs)) {
        value += o.value;
        n++;
        most = Math.max(
            most,
            value - budgetedVsize(n, [script]) * policy.fee_rate - policy.dust,
        );
    }
    return most;
}
/// The service's admission rule (core `admit_withdrawal`): a withdrawal is accepted only if a
/// batch of it alone, now, would pay it within its fee allowance. The figures are the service's.
export type Admission =
    | { ok: true; fee: number }
    | { ok: false; reason: "amount"; most: number; fee: number }
    | { ok: false; reason: "allowance"; least: number };
export function admitWithdrawal(
    policy: WithdrawalPolicy,
    outputs: CustodyOutput[],
    script: number,
    amount: number,
    allowance: number,
): Admission {
    const quote = quoteAlone(policy, outputs, script, amount);
    if (quote)
        return quote.fee <= allowance
            ? { ok: true, fee: quote.fee }
            : { ok: false, reason: "allowance", least: quote.fee };
    const most = mostPayableAlone(policy, outputs, script);
    if (most < Math.max(policy.min_withdrawal, 1000))
        return { ok: false, reason: "amount", most: 0, fee: 0 };
    return {
        ok: false,
        reason: "amount",
        most,
        fee: quoteAlone(policy, outputs, script, most)!.fee,
    };
}
/// Added to the fee a withdrawal costs alone to make the default allowance: the cost of one more
/// custody input (105 vB). Between the request and its batch another batch may take the output
/// this one would have spent, and the batch then needs a further, smaller one. What is not used
/// is returned when the batch completes.
export const feeMargin = (policy: WithdrawalPolicy) =>
    Math.ceil((INPUT_WEIGHT * policy.fee_rate) / 4);
/// The most the recipient can receive now: what the available outputs can pay alone, and what
/// the balance covers once the allowance (fee alone + margin, or the user's own) and bridge fee
/// are added.
export function mostReceivable(
    policy: WithdrawalPolicy,
    outputs: CustodyOutput[],
    script: number,
    balance: number,
    ownAllowance: number | null = null,
): number {
    let value = 0,
        n = 0,
        most = 0;
    for (const o of available(policy, outputs)) {
        value += o.value;
        n++;
        const fee = budgetedVsize(n, [script]) * policy.fee_rate;
        if (ownAllowance !== null && ownAllowance < fee) break;
        most = Math.max(
            most,
            Math.min(
                value - fee - policy.dust,
                balance -
                    policy.service_fee -
                    (ownAllowance ?? fee + feeMargin(policy)),
            ),
        );
    }
    return most >= Math.max(policy.min_withdrawal, 1000) ? most : 0;
}

const HEX = /^(?:[0-9a-f]{2})*$/;
export function fromHex(hex: string, what = "value"): Uint8Array {
    if (typeof hex !== "string" || !HEX.test(hex))
        throw Error(`Bitcoin source returned an invalid ${what}.`);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++)
        out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
    return out;
}
export const toHex = (b: Uint8Array) =>
    Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
const reversed = (b: Uint8Array) => Uint8Array.from(b).reverse();
async function sha256(b: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(
        await crypto.subtle.digest("SHA-256", b as BufferSource),
    );
}
export async function sha256d(b: Uint8Array): Promise<Uint8Array> {
    return sha256(await sha256(b));
}
function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}
/// The block hash of a raw 80-byte header, in the usual (reversed) hex.
export async function headerHash(header: string): Promise<string> {
    const raw = fromHex(header, "block header");
    if (raw.length !== 80) throw Error("Bitcoin source returned an invalid block header.");
    return toHex(reversed(await sha256d(raw)));
}

/// The Merkle branch of the first transaction (the coinbase) from a block's transaction IDs,
/// leaf to root, in transaction-ID hex, and the root in the byte order of a block header.
export async function coinbaseBranch(
    txids: string[],
): Promise<{ branch: string[]; root: Uint8Array }> {
    if (!Array.isArray(txids) || !txids.length || txids.length > 1_000_000)
        throw Error("Bitcoin source returned an invalid transaction list.");
    let nodes: Uint8Array[] = txids.map((t) => {
        const b = fromHex(t, "transaction ID");
        if (b.length !== 32)
            throw Error("Bitcoin source returned an invalid transaction ID.");
        return reversed(b);
    });
    const branch: string[] = [];
    while (nodes.length > 1) {
        if (nodes.length % 2) nodes.push(nodes[nodes.length - 1]);
        branch.push(toHex(reversed(nodes[1])));
        const next: Uint8Array[] = [];
        for (let i = 0; i < nodes.length; i += 2)
            next.push(await sha256d(concat(nodes[i], nodes[i + 1])));
        nodes = next;
    }
    return { branch, root: nodes[0] };
}
/// Fold a transaction ID up a branch as leaf 0; the result is in header byte order.
export async function rootFromBranch(
    txid: string,
    branch: string[],
): Promise<Uint8Array> {
    let node: Uint8Array = reversed(fromHex(txid, "transaction ID"));
    for (const sibling of branch)
        node = await sha256d(
            concat(node, reversed(fromHex(sibling, "Merkle branch"))),
        );
    return node;
}

/// Transaction ID of a raw transaction in either serialization (witness data is not part of it).
export async function txid(raw: Uint8Array): Promise<string> {
    let at = 0;
    const need = (n: number) => {
        if (at + n > raw.length)
            throw Error("Bitcoin source returned a truncated transaction.");
    };
    const skip = (n: number) => {
        need(n);
        at += n;
    };
    const size = () => {
        need(1);
        const first = raw[at++];
        if (first < 0xfd) return first;
        const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
        need(width);
        let n = 0;
        for (let i = width - 1; i >= 0; i--) n = n * 256 + raw[at + i];
        at += width;
        if (n > raw.length)
            throw Error("Bitcoin source returned a malformed transaction.");
        return n;
    };
    skip(4);
    const witness = raw.length > 6 && raw[4] === 0 && raw[5] !== 0;
    if (witness) skip(2);
    const body = at;
    const inputs = size();
    for (let i = 0; i < inputs; i++) {
        skip(36);
        skip(size());
        skip(4);
    }
    const outputs = size();
    for (let i = 0; i < outputs; i++) {
        skip(8);
        skip(size());
    }
    const end = at;
    if (witness)
        for (let i = 0; i < inputs; i++) {
            const items = size();
            for (let j = 0; j < items; j++) skip(size());
        }
    skip(4);
    if (at !== raw.length)
        throw Error("Bitcoin source returned a malformed transaction.");
    const stripped = witness
        ? concat(
              raw.subarray(0, 4),
              raw.subarray(body, end),
              raw.subarray(raw.length - 4),
          )
        : raw;
    return toHex(reversed(await sha256d(stripped)));
}

/// Check that a header, the block's transaction IDs and the raw coinbase belong together, and
/// build what `btcrelay.signetHeaders` takes for one block. `hash` is the block the caller asked
/// for.
export async function assembleSignetBlock(
    hash: string,
    header: string,
    txids: string[],
    coinbase: string,
): Promise<SignetBlock> {
    const raw = fromHex(header, "block header");
    if (raw.length !== 80 || toHex(reversed(await sha256d(raw))) !== hash)
        throw Error("Bitcoin source returned a header for another block.");
    const coinbaseBytes = fromHex(coinbase, "coinbase transaction");
    if (coinbaseBytes.length > 400_000)
        throw Error("Coinbase transaction exceeds the relay limit.");
    const { branch, root } = await coinbaseBranch(txids);
    if (branch.length > 32 || toHex(root) !== toHex(raw.subarray(36, 68)))
        throw Error(
            "Bitcoin source returned transactions that do not match the block header.",
        );
    if ((await txid(coinbaseBytes)) !== txids[0])
        throw Error(
            "Bitcoin source returned a coinbase that does not match the block.",
        );
    return { header, coinbase, branch };
}
/// Four requests for one block: its hash, raw header, transaction IDs and raw coinbase. The
/// branch is computed here and checked against the header, so `/tx/:txid/merkle-proof` is not
/// needed.
export async function fetchSignetBlock(
    bitcoin: Fetch,
    height: number,
): Promise<SignetBlock> {
    const hash = String(await bitcoin(`/block-height/${height}`));
    if (!/^[0-9a-f]{64}$/.test(hash))
        throw Error("Bitcoin source returned an invalid block hash.");
    const header = String(await bitcoin(`/block/${hash}/header`));
    const txids = await bitcoin(`/block/${hash}/txids`);
    if (!Array.isArray(txids) || !txids.every((t) => typeof t === "string"))
        throw Error("Bitcoin source returned an invalid transaction list.");
    if (!/^[0-9a-f]{64}$/.test(txids[0] ?? ""))
        throw Error("Bitcoin source returned an invalid transaction ID.");
    const coinbase = String(await bitcoin(`/tx/${txids[0]}/hex`));
    return assembleSignetBlock(hash, header, txids as string[], coinbase);
}

/// A block as Esplora's `/blocks/:height` lists it.
export type EsploraBlock = {
    id: string;
    height: number;
    version: number;
    timestamp: number;
    bits: number;
    nonce: number;
    merkle_root: string;
    previousblockhash?: string | null;
};
function u32le(n: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, n >>> 0, true);
    return out;
}
/// The raw header of a block Esplora lists, checked against the block's ID.
export async function headerFromEsplora(block: EsploraBlock): Promise<string> {
    const prev = block.previousblockhash ?? "00".repeat(32);
    const header = toHex(
        concat(
            u32le(block.version),
            reversed(fromHex(prev, "block hash")),
            reversed(fromHex(block.merkle_root, "Merkle root")),
            u32le(block.timestamp),
            u32le(block.bits),
            u32le(block.nonce),
        ),
    );
    if ((await headerHash(header)) !== block.id)
        throw Error("Bitcoin source returned a block that does not match its ID.");
    return header;
}
/// The first height of the context the relay needs to start at `checkpoint` (core
/// `context_start`): the eleven timestamps before it and, where difficulty retargets, the start
/// of its difficulty epoch.
export function contextStart(network: string, checkpoint: number): number {
    const times = Math.max(0, checkpoint - 10);
    return network === "regtest"
        ? times
        : Math.min(Math.floor(checkpoint / 2016) * 2016, times);
}
/// The raw headers from `contextStart` through `checkpoint`, linked, ten per request.
export async function fetchCheckpointContext(
    bitcoin: Fetch,
    network: string,
    checkpoint: number,
    progress?: (done: number, total: number) => void,
): Promise<string[]> {
    const start = contextStart(network, checkpoint);
    const total = checkpoint - start + 1;
    if (total > 2027) throw Error("Checkpoint context exceeds the relay limit.");
    const headers = new Map<number, string>();
    for (let h = checkpoint; h >= start; h -= 10) {
        const blocks = await bitcoin(`/blocks/${h}`);
        if (!Array.isArray(blocks) || !blocks.length)
            throw Error("Bitcoin source returned an invalid block list.");
        for (const b of blocks as EsploraBlock[])
            if (b.height >= start && b.height <= h)
                headers.set(b.height, await headerFromEsplora(b));
        progress?.(Math.min(total, checkpoint - h + 10), total);
    }
    const context: string[] = [];
    for (let h = start; h <= checkpoint; h++) {
        const header = headers.get(h);
        if (!header) throw Error(`Bitcoin source did not return block ${h}.`);
        if (context.length) {
            const parent = toHex(fromHex(header).subarray(4, 36).reverse());
            if (parent !== (await headerHash(context[context.length - 1])))
                throw Error("Bitcoin source returned headers that are not linked.");
        }
        context.push(header);
    }
    return context;
}
