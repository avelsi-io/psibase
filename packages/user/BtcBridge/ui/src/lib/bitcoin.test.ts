// Proof assembly and withdrawal figures against the fixtures and figures the Rust core tests use.
import { HDKey } from "@scure/bip32";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import {
    type CustodyOutput,
    admitWithdrawal,
    assembleSignetBlock,
    budgetedVsize,
    coinbaseBranch,
    contextStart,
    custodyAddress,
    fetchCheckpointContext,
    fetchSignetBlock,
    feeMargin,
    fromHex,
    headerFromEsplora,
    headerHash,
    leastFeeShare,
    mostPayableAlone,
    mostReceivable,
    networkParams,
    quoteAlone,
    rootForNetwork,
    rootFromBranch,
    scriptLength,
    toHex,
    txid,
} from "./bitcoin";

type FixtureBlock = {
    height: number;
    hash: string;
    header: string;
    coinbase: string;
    coinbase_txid: string;
    branch: string[];
    tx_count: number;
};
const fixture: { blocks: FixtureBlock[] } = JSON.parse(
    readFileSync(
        new URL(
            "../../../core/tests/fixtures/signet-blocks-bip325.json",
            import.meta.url,
        ),
        "utf8",
    ),
);
const listed: { height: number; txids: string[] } = JSON.parse(
    readFileSync(
        new URL("../test/fixtures/signet-332639-txids.json", import.meta.url),
        "utf8",
    ),
);
const merkleRoot = (header: string) => toHex(fromHex(header).subarray(36, 68));
const block = (height: number) => fixture.blocks.find((b) => b.height === height)!;

describe("signet proofs", () => {
    test("coinbase transaction IDs and branches match the Rust fixtures", async () => {
        expect(fixture.blocks.length).toBe(7);
        for (const b of fixture.blocks) {
            expect(await txid(fromHex(b.coinbase))).toBe(b.coinbase_txid);
            expect(toHex(await rootFromBranch(b.coinbase_txid, b.branch))).toBe(
                merkleRoot(b.header),
            );
        }
    });

    test("the branch computed from transaction IDs is the one the service is given", async () => {
        // Single-transaction blocks: the fixture has every transaction ID.
        for (const b of fixture.blocks.filter((b) => b.tx_count === 1)) {
            expect(
                await assembleSignetBlock(b.hash, b.header, [b.coinbase_txid], b.coinbase),
            ).toEqual({ header: b.header, coinbase: b.coinbase, branch: [] });
        }
        // A block with thirteen transactions: the full list from the Bitcoin source gives the
        // branch in the Rust fixture, byte for byte.
        const b = block(listed.height);
        expect(listed.txids.length).toBe(b.tx_count);
        expect(
            await assembleSignetBlock(b.hash, b.header, listed.txids, b.coinbase),
        ).toEqual({ header: b.header, coinbase: b.coinbase, branch: b.branch });
        expect(b.branch.length).toBe(4);
        // One transaction changed or dropped no longer matches the header.
        const changed = [...listed.txids];
        changed[5] = changed[6];
        await expect(
            assembleSignetBlock(b.hash, b.header, changed, b.coinbase),
        ).rejects.toThrow(/do not match the block header/);
        await expect(
            assembleSignetBlock(b.hash, b.header, listed.txids.slice(0, 12), b.coinbase),
        ).rejects.toThrow(/do not match the block header/);
        // Odd counts duplicate the last node, as Bitcoin does.
        const ids = ["11", "22", "33"].map((x) => x.repeat(32));
        const three = await coinbaseBranch(ids),
            four = await coinbaseBranch([...ids, ids[2]]);
        expect(three.branch).toEqual(four.branch);
        expect(toHex(three.root)).toBe(toHex(four.root));
        expect(three.branch[0]).toBe(ids[1]);
        expect(toHex(await rootFromBranch(ids[0], three.branch))).toBe(
            toHex(three.root),
        );
    });

    test("data that does not belong together is refused, not submitted", async () => {
        const one = block(332466),
            other = block(1);
        const refuse = (...args: Parameters<typeof assembleSignetBlock>) =>
            expect(assembleSignetBlock(...args)).rejects.toThrow(
                /Bitcoin source returned|exceeds/,
            );
        await refuse(other.hash, one.header, [one.coinbase_txid], one.coinbase); // header of another block
        await refuse(one.hash, one.header, [other.coinbase_txid], other.coinbase); // transactions of another block
        await refuse(one.hash, one.header, [one.coinbase_txid], other.coinbase); // coinbase of another block
        await refuse(one.hash, one.header, [one.coinbase_txid, one.coinbase_txid], one.coinbase);
        await refuse(one.hash, one.header, [], one.coinbase);
        await refuse(one.hash, one.header, ["zz"], one.coinbase);
        await refuse(one.hash, one.header.slice(2), [one.coinbase_txid], one.coinbase);
        await refuse(one.hash, one.header, [one.coinbase_txid], one.coinbase.slice(0, -2));
        await refuse(one.hash, one.header, [one.coinbase_txid], one.coinbase + "00");
        await refuse(one.hash, one.header, [one.coinbase_txid], "zz");
        await refuse(one.hash, one.header, [one.coinbase_txid], "00".repeat(400001));
        await expect(txid(fromHex("0200000001"))).rejects.toThrow(/truncated/);
        await expect(txid(fromHex("02000000ffffffffffffffffff"))).rejects.toThrow(
            /malformed|truncated/,
        );
    });

    test("one block is four requests, in a fixed order", async () => {
        const b = block(332466),
            asked: string[] = [];
        const answers: Record<string, unknown> = {
            [`/block-height/${b.height}`]: b.hash,
            [`/block/${b.hash}/header`]: b.header,
            [`/block/${b.hash}/txids`]: [b.coinbase_txid],
            [`/tx/${b.coinbase_txid}/hex`]: b.coinbase,
        };
        const source = async (path: string) => {
            asked.push(path);
            return answers[path];
        };
        expect(await fetchSignetBlock(source, b.height)).toEqual({
            header: b.header,
            coinbase: b.coinbase,
            branch: [],
        });
        expect(asked).toEqual(Object.keys(answers));
        for (const lie of [{}, [], "not a hash", null, 42]) {
            await expect(fetchSignetBlock(async () => lie, b.height)).rejects.toThrow(
                /Bitcoin source returned/,
            );
        }
        await expect(
            fetchSignetBlock(
                async (path) =>
                    path.startsWith("/block-height")
                        ? b.hash
                        : path.endsWith("/header")
                          ? b.header
                          : { error: "x" },
                b.height,
            ),
        ).rejects.toThrow(/invalid transaction list/);
    });
});

describe("custody keys", () => {
    // The same three keys the Rust test `signet_custody_addresses_and_destinations` derives from.
    const roots = (versions?: { private: number; public: number }) =>
        [1, 2, 3].map(
            (i) =>
                HDKey.fromMasterSeed(new Uint8Array(32).fill(i), versions)
                    .publicExtendedKey,
        );

    test("signet custody addresses are tb1 wsh addresses from tpub roots", () => {
        const tpubs = roots(networkParams("signet").versions);
        expect(tpubs.every((k) => k.startsWith("tpub"))).toBe(true);
        const signet = custodyAddress("signet", tpubs, 0, 7),
            regtest = custodyAddress("regtest", tpubs, 0, 7);
        expect(signet).toMatch(/^tb1q[02-9ac-hj-np-z]{58}$/);
        expect(regtest).toMatch(/^bcrt1q/);
        // Asserted with the same literal in core/tests/signet.rs: the browser and the service agree.
        expect(signet).toBe(
            "tb1qwcmue3lw5fxdgkhtmq3erqycpcn4slt4apd9fjry9ly3scjcha8q5nlgxe",
        );
        expect(custodyAddress("bitcoin", roots(), 0, 7)).toMatch(
            /^bc1q[02-9ac-hj-np-z]{58}$/,
        );
        expect(custodyAddress("signet", tpubs, 1, 7)).not.toBe(signet);
        expect(() => custodyAddress("signet", roots(), 0, 7)).toThrow();
        expect(() => custodyAddress("testnet4", tpubs, 0, 7)).toThrow(/Unsupported/);
    });

    test("signhash's neutral roots become the policy's keys for each network", () => {
        const xpubs = roots(),
            tpubs = roots(networkParams("signet").versions);
        expect(xpubs.map((k) => rootForNetwork(k, "signet"))).toEqual(tpubs);
        expect(xpubs.map((k) => rootForNetwork(k, "regtest"))).toEqual(tpubs);
        expect(xpubs.map((k) => rootForNetwork(k, "bitcoin"))).toEqual(xpubs);
        expect(tpubs.map((k) => rootForNetwork(k, "bitcoin"))).toEqual(xpubs);
        // A derived (non-root) key keeps its depth, index and parent.
        const child = HDKey.fromExtendedKey(xpubs[0]).deriveChild(5);
        const converted = HDKey.fromExtendedKey(
            rootForNetwork(child.publicExtendedKey, "signet"),
            networkParams("signet").versions,
        );
        expect([converted.depth, converted.index, converted.parentFingerprint]).toEqual([
            1,
            5,
            child.parentFingerprint,
        ]);
        const secret = HDKey.fromMasterSeed(new Uint8Array(32).fill(9)).privateExtendedKey;
        expect(() => rootForNetwork(secret, "signet")).toThrow(/public root/);
    });
});

describe("relay checkpoints", () => {
    /// A header as Esplora's `/blocks/:height` lists it.
    const listedAs = (id: string, height: number, header: string) => {
        const raw = fromHex(header),
            view = new DataView(raw.buffer);
        return {
            id,
            height,
            version: view.getInt32(0, true),
            previousblockhash: height ? toHex(raw.slice(4, 36).reverse()) : null,
            merkle_root: toHex(raw.slice(36, 68).reverse()),
            timestamp: view.getUint32(68, true),
            bits: view.getUint32(72, true),
            nonce: view.getUint32(76, true),
        };
    };

    test("headers rebuilt from Esplora's block list hash to the block", async () => {
        for (const b of fixture.blocks) {
            const listedBlock = listedAs(b.hash, b.height, b.header);
            expect(await headerFromEsplora(listedBlock)).toBe(b.header);
            await expect(
                headerFromEsplora({ ...listedBlock, nonce: listedBlock.nonce + 1 }),
            ).rejects.toThrow(/does not match/);
        }
    });

    test("the context starts at the epoch start or eleven blocks back", () => {
        expect(contextStart("signet", 332640 + 11)).toBe(332640);
        expect(contextStart("signet", 332640 + 2000)).toBe(332640);
        expect(contextStart("signet", 332640 + 5)).toBe(332635);
        expect(contextStart("bitcoin", 2016 * 10 + 3)).toBe(2016 * 10 - 7);
        expect(contextStart("bitcoin", 2016 * 10 + 10)).toBe(2016 * 10);
        expect(contextStart("regtest", 0)).toBe(0);
        expect(contextStart("regtest", 500)).toBe(490);
    });

    test("context is fetched ten blocks per request and must be linked", async () => {
        // A chain of fake headers: hashes and links are checked here, proof of work by the relay.
        const chain: { id: string; header: string; height: number }[] = [];
        let prev = "00".repeat(32);
        for (let height = 0; height < 25; height++) {
            const header =
                "04000000" +
                toHex(fromHex(prev).reverse()) +
                "ab".repeat(32) +
                toHex(new Uint8Array(new Uint32Array([1_700_000_000 + height, 0x207fffff, height]).buffer));
            prev = await headerHash(header);
            chain.push({ id: prev, header, height });
        }
        const asked: string[] = [];
        const listing = async (path: string) => {
            asked.push(path);
            const top = Number(path.split("/").pop());
            return chain
                .filter((c) => c.height <= top && c.height > top - 10)
                .reverse()
                .map((c) => listedAs(c.id, c.height, c.header));
        };
        const context = await fetchCheckpointContext(listing, "regtest", 24);
        expect(context).toEqual(chain.slice(14, 25).map((c) => c.header));
        expect(asked).toEqual(["/blocks/24", "/blocks/14"]);
        expect(await fetchCheckpointContext(listing, "regtest", 0)).toEqual([chain[0].header]);
        await expect(
            fetchCheckpointContext(async () => [], "regtest", 24),
        ).rejects.toThrow(/invalid block list/);
    });
});

describe("withdrawal figures", () => {
    // The live signet policy: 2 sat/vB, dust 1,000, batches of two.
    const policy = {
        network: "signet",
        fee_rate: 2,
        service_fee: 100,
        min_withdrawal: 1000,
        dust: 1000,
        batch_size: 2,
        max_inputs: 64,
    };
    const out = (n: number, value: number, status = 0): CustodyOutput => ({
        txid: String(n).repeat(64),
        vout: 0,
        value,
        height: 100 + n,
        status,
    });

    test("equal the core library's (core/tests/policy.rs)", () => {
        const p2wpkh = scriptLength("signet", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx");
        const p2tr = scriptLength(
            "signet",
            "tb1pd5lycwpxag9suvpwcuu974xj7tzf57jyqk3pr2c98e022r5s2zkqzg6xd2",
        );
        expect([p2wpkh, p2tr]).toEqual([22, 34]);
        expect(scriptLength("signet", "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn")).toBe(25);
        expect(scriptLength("signet", "not an address yet")).toBe(34);
        expect(scriptLength("signet", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")).toBe(34); // another network: not parsed
        // One request, one input: 190 vB (380 sat) to P2WPKH, 202 vB (404 sat) to P2TR; two requests share 221 vB.
        expect([budgetedVsize(1, [22]), budgetedVsize(1, [34]), budgetedVsize(1, [22, 22])]).toEqual([
            190, 202, 221,
        ]);
        expect([leastFeeShare(policy, 22), leastFeeShare(policy, 34)]).toEqual([221, 233]);
        for (const inputs of [2, 3, 5])
            expect(budgetedVsize(inputs, [34, 22])).toBe(
                Math.ceil((4 * (10 + 43 + 31 + 43) + 2 + 420 * inputs) / 4),
            );
        // A reserve of one 10,000 sat output: at most 8,620 to P2WPKH and 8,596 to P2TR; 1,000 works.
        const reserve = [out(1, 10000)];
        expect([mostPayableAlone(policy, reserve, 22), mostPayableAlone(policy, reserve, 34)]).toEqual([
            8620, 8596,
        ]);
        expect(quoteAlone(policy, reserve, 22, 8620)).toEqual({ inputs: 1, fee: 380, change: 1000 });
        expect(quoteAlone(policy, reserve, 22, 8621)).toBe(null);
        expect(quoteAlone(policy, reserve, 22, 1000)).toEqual({ inputs: 1, fee: 380, change: 8620 });
        // Reserved and spent outputs do not count; older outputs are spent first; max_inputs bounds it.
        expect(mostPayableAlone(policy, [out(1, 10000, 1), out(2, 10000, 2)], 22)).toBe(0);
        const three = [out(3, 3000), out(1, 3000), out(2, 3000)];
        expect(quoteAlone(policy, three, 22, 4000)).toEqual({ inputs: 2, fee: 590, change: 1410 });
        expect(quoteAlone(policy, three, 22, 4500)).toEqual({ inputs: 3, fee: 800, change: 3700 });
        expect(mostPayableAlone({ ...policy, max_inputs: 1 }, three, 22)).toBe(3000 - 380 - 1000);
    });

    test("admission and Max give the service's figures (core/tests/admission.rs)", () => {
        const reserve = [out(1, 10000)];
        // The owner's two requests, each with a 100 sat allowance, against one 10,000 sat output.
        expect(admitWithdrawal(policy, reserve, 22, 9000, 100)).toEqual({
            ok: false,
            reason: "amount",
            most: 8620,
            fee: 380,
        });
        expect(admitWithdrawal(policy, reserve, 22, 8000, 100)).toEqual({
            ok: false,
            reason: "allowance",
            least: 380,
        });
        expect(admitWithdrawal(policy, reserve, 22, 8620, 380)).toEqual({ ok: true, fee: 380 });
        // One satoshi each side; taproot.
        expect(admitWithdrawal(policy, reserve, 22, 8621, 380).ok).toBe(false);
        expect(admitWithdrawal(policy, reserve, 22, 8620, 379).ok).toBe(false);
        expect(admitWithdrawal(policy, reserve, 34, 8597, 404)).toEqual({
            ok: false,
            reason: "amount",
            most: 8596,
            fee: 404,
        });
        expect(admitWithdrawal(policy, reserve, 34, 8596, 403)).toEqual({
            ok: false,
            reason: "allowance",
            least: 404,
        });
        // Several outputs and the input limit.
        const small = [1, 2, 3, 4, 5].map((n) => out(n, 3000));
        expect(admitWithdrawal(policy, small, 22, 4000, 589)).toEqual({
            ok: false,
            reason: "allowance",
            least: 590,
        });
        expect(admitWithdrawal(policy, small, 22, 12781, 5000)).toEqual({
            ok: false,
            reason: "amount",
            most: 12780,
            fee: 1220,
        });
        expect(admitWithdrawal({ ...policy, max_inputs: 3 }, small, 22, 7201, 5000)).toEqual({
            ok: false,
            reason: "amount",
            most: 7200,
            fee: 800,
        });
        expect(admitWithdrawal(policy, [out(1, 2379)], 22, 1000, 1000)).toEqual({
            ok: false,
            reason: "amount",
            most: 0,
            fee: 0,
        });
        expect(admitWithdrawal(policy, [out(1, 2380)], 22, 1000, 380)).toEqual({ ok: true, fee: 380 });
        // The margin is one more input: 105 vB.
        expect(feeMargin(policy)).toBe(210);
        // Max, balance 9,990 and one 10,000 sat output: the reserve is the limit (8,620); it takes
        // 8,620 + 590 + 100 = 9,310 from the balance and at least 210 comes back.
        expect(mostReceivable(policy, reserve, 22, 9990)).toBe(8620);
        expect(mostReceivable(policy, reserve, 34, 9990)).toBe(8596);
        // With a larger reserve the balance is the limit: 9,990 - 100 - (380 + 210).
        const roomy = [out(1, 100000)];
        expect(mostReceivable(policy, roomy, 22, 9990)).toBe(9300);
        expect(admitWithdrawal(policy, roomy, 22, 9300, 590)).toEqual({ ok: true, fee: 380 });
        // The user's own allowance replaces fee + margin; one below the fee alone allows nothing.
        expect(mostReceivable(policy, roomy, 22, 9990, 380)).toBe(9510);
        expect(mostReceivable(policy, roomy, 22, 9990, 379)).toBe(0);
        // Too little balance or reserve for the smallest withdrawal: nothing.
        expect(mostReceivable(policy, roomy, 22, 1689)).toBe(0);
        expect(mostReceivable(policy, roomy, 22, 1690)).toBe(1000);
        expect(mostReceivable(policy, [], 22, 9990)).toBe(0);
        // What Max gives is always admitted with the default allowance.
        for (const [outputs, balance] of [
            [reserve, 9990],
            [roomy, 9990],
            [small, 20000],
            [small, 5000],
        ] as const) {
            const most = mostReceivable(policy, [...outputs], 22, balance);
            if (!most) continue;
            const alone = admitWithdrawal(policy, [...outputs], 22, most, 1e9);
            expect(alone.ok).toBe(true);
            if (!alone.ok) continue;
            expect(admitWithdrawal(policy, [...outputs], 22, most, alone.fee + feeMargin(policy)).ok).toBe(
                true,
            );
            expect(most + alone.fee + feeMargin(policy) + policy.service_fee).toBeLessThanOrEqual(balance);
        }
    });
});
