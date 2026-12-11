//! The bridge on a test chain against a regtest relay whose blocks the test mines: custody keys
//! from the signing service, a proven deposit, a withdrawal signed by two providers and its
//! confirmed completion, cancellation, and the query service's reads of all of it.
#![allow(non_snake_case)]

#[cfg(test)]
mod tests {
    use crate::Wrapper as Bridge;
    use btcbridge_core::bitcoin::{
        self,
        absolute::LockTime,
        bip32::Xpub,
        block::{Header, Version},
        consensus::encode::serialize_hex,
        hashes::Hash,
        transaction, Address, Amount, BlockHash, CompactTarget, OutPoint, Script, ScriptBuf,
        Sequence, Transaction, TxIn, TxMerkleNode, TxOut, Txid, Witness,
    };
    use btcbridge_core::hex;
    use btcrelay::Wrapper as Relay;
    use psibase::services::tokens::{BalanceFlags, Quantity, Wrapper as Tokens};
    use psibase::*;
    use serde_json::{json, Value};
    use signing::Wrapper as Signing;
    use std::str::FromStr;

    const ALICE: AccountNumber = account!("alice");
    const BOB: AccountNumber = account!("bob");
    const TREASURY: AccountNumber = account!("treasury");
    const PROVIDERS: [AccountNumber; 3] =
        [account!("prov-a"), account!("prov-b"), account!("prov-c")];
    const BRIDGE: AccountNumber = Bridge::SERVICE;
    const RELAY: AccountNumber = Relay::SERVICE;
    /// Chain time at the start of the test; the mined Bitcoin blocks follow it.
    const START: i64 = 1_800_000_000;

    fn seed(provider: usize) -> String {
        signing_core::master_from_seed(&format!("{:02x}", provider + 1).repeat(32)).unwrap()
    }

    /// The Bitcoin side: a regtest chain mined by the test, relayed header by header.
    struct Bitcoin {
        tip: Header,
        height: u32,
    }
    impl Bitcoin {
        fn mine(prev: BlockHash, merkle_root: TxMerkleNode, time: u32) -> Header {
            let mut h = Header {
                version: Version::from_consensus(0x2000_0000),
                prev_blockhash: prev,
                merkle_root,
                time,
                bits: CompactTarget::from_consensus(0x207f_ffff),
                nonce: 0,
            };
            while h.validate_pow(h.target()).is_err() {
                h.nonce += 1;
            }
            h
        }
        /// A relay checkpoint at height 10 with eleven headers of median-time context.
        fn init(chain: &psibase::Chain) -> Result<Self, psibase::Error> {
            let mut prev = BlockHash::all_zeros();
            let mut context = vec![];
            let mut tip = None;
            for n in 0..11 {
                let h = Self::mine(prev, TxMerkleNode::all_zeros(), (START - 2000 + n) as u32);
                prev = h.block_hash();
                context.push(serialize_hex(&h));
                tip = Some(h);
            }
            Relay::push_from(chain, RELAY)
                .init("regtest".into(), 10, context, 1)
                .get()?;
            Ok(Self {
                tip: tip.unwrap(),
                height: 10,
            })
        }
        /// Mines a block holding `tx` alone and relays it. Returns the block hash.
        fn confirm(
            &mut self,
            chain: &psibase::Chain,
            tx: &Transaction,
        ) -> Result<String, psibase::Error> {
            let root = TxMerkleNode::from_byte_array(tx.compute_txid().to_byte_array());
            let h = Self::mine(self.tip.block_hash(), root, self.tip.time + 1);
            Relay::push_from(chain, BOB)
                .headers(vec![serialize_hex(&h)])
                .get()?;
            self.tip = h;
            self.height += 1;
            Ok(h.block_hash().to_string())
        }
    }

    fn policy(xpubs: Vec<String>) -> String {
        json!({
            "network": "regtest",
            "xpubs": xpubs,
            "fee_rate": 2,
            "max_fee_rate": 50,
            "service_fee": 100,
            "min_withdrawal": 1000,
            "min_deposit": 1000,
            "dust": 1000,
            "batch_seconds": 300,
            "batch_size": 1,
            "max_inputs": 8
        })
        .to_string()
    }

    fn balance(chain: &psibase::Chain, token: u32, account: AccountNumber) -> u64 {
        Tokens::push(chain)
            .getBalance(token, account)
            .get()
            .unwrap()
            .value
    }

    fn get(chain: &psibase::Chain, target: &str) -> Result<Value, psibase::Error> {
        Ok(chain.get(BRIDGE, target)?.json()?)
    }

    /// Signing service, custody keys, relay and bridge, initialized as a deployment would.
    fn deploy(chain: &psibase::Chain) -> Result<(u32, Bitcoin), psibase::Error> {
        chain.start_block_at(TimePointSec { seconds: START }.microseconds());
        for account in [ALICE, BOB, TREASURY].into_iter().chain(PROVIDERS) {
            chain.new_account(account).unwrap();
        }
        for account in [BOB, TREASURY] {
            Tokens::push_from(chain, account)
                .setUserConf(BalanceFlags::AUTO_DEBIT.index(), true)
                .get()?;
        }
        Signing::push_from(chain, Signing::SERVICE)
            .init("ab".repeat(32), PROVIDERS.to_vec())
            .get()?;
        Bridge::push_from(chain, ALICE)
            .createKeys(PROVIDERS.to_vec())
            .match_error("Custody key setup authority")?;
        let keys = Bridge::push_from(chain, BRIDGE)
            .createKeys(PROVIDERS.to_vec())
            .get()?;
        assert_eq!(keys, vec![1, 2, 3]);
        chain.start_block();
        let mut xpubs = vec![];
        for (n, key) in keys.iter().enumerate() {
            let root = signing_core::public_key(&seed(n), *key).unwrap();
            Signing::push_from(chain, PROVIDERS[(n + 1) % 3])
                .publishKey(*key, root.clone())
                .match_error("Key publication requires designated provider")?;
            Signing::push_from(chain, PROVIDERS[n])
                .publishKey(*key, root.clone())
                .get()?;
            let mut xpub = Xpub::from_str(&root).unwrap();
            xpub.network = bitcoin::NetworkKind::Test;
            xpubs.push(xpub.to_string());
        }
        let btc = Bitcoin::init(chain)?;
        let token = Bridge::push_from(chain, BRIDGE)
            .init(policy(xpubs.clone()), TREASURY)
            .get()?;
        Bridge::push_from(chain, BRIDGE)
            .init(policy(xpubs), TREASURY)
            .match_error("Bridge already initialized")?;
        Bridge::push_from(chain, BRIDGE)
            .setDepFees(10, 5000)
            .get()?;
        Ok((token, btc))
    }

    fn deposit_tx(script: &str, value: u64, salt: u8) -> Transaction {
        Transaction {
            version: transaction::Version::TWO,
            lock_time: LockTime::ZERO,
            input: vec![TxIn {
                previous_output: OutPoint {
                    txid: Txid::from_byte_array([salt; 32]),
                    vout: 0,
                },
                script_sig: ScriptBuf::new(),
                sequence: Sequence::MAX,
                witness: Witness::new(),
            }],
            output: vec![TxOut {
                value: Amount::from_sat(value),
                script_pubkey: ScriptBuf::from_bytes(hex::decode(script).unwrap()),
            }],
        }
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn deposit_withdraw_and_complete(chain: psibase::Chain) -> Result<(), psibase::Error> {
        let (token, mut btc) = deploy(&chain)?;

        // Alice registers a deposit address; it is bound to her, whoever reports the deposit.
        let address = Bridge::push_from(&chain, ALICE).newAddress().get()?;
        assert_eq!((address.owner, address.index), (ALICE, 0));
        let found = get(
            &chain,
            &format!("/deposit-address?script={}", address.script),
        )?;
        assert_eq!(found["address"], address.address);

        // Bob reports Alice's confirmed deposit and earns half of the 0.1% fee.
        let tx = deposit_tx(&address.script, 100_000, 7);
        let block = btc.confirm(&chain, &tx)?;
        let raw = serialize_hex(&tx);
        Bridge::push_from(&chain, BOB)
            .deposit(raw.clone(), block.clone(), vec![], 0, 0)
            .get()?;
        Bridge::push_from(&chain, BOB)
            .deposit(raw, block, vec![], 0, 0)
            .match_error("Bitcoin output already processed")?;
        assert_eq!(balance(&chain, token, BOB), 50);
        assert_eq!(balance(&chain, token, TREASURY), 50);

        // Alice has manual debit: her credit waits in the bridge's shared balance.
        assert_eq!(balance(&chain, token, ALICE), 0);
        let snapshot = get(&chain, "/snapshot?owner=alice")?;
        assert_eq!(
            snapshot["wallet"],
            json!({"balance": 0, "incoming": 99_900})
        );
        assert_eq!(snapshot["config"]["token"], token);
        assert_eq!(snapshot["relay"]["network"], "regtest");
        Tokens::push_from(&chain, ALICE)
            .debit(token, BRIDGE, 99_900.into(), "deposit".into())
            .get()?;
        assert_eq!(balance(&chain, token, ALICE), 99_900);

        // The receipt is an event.
        let receipts = get(&chain, "/explorer/deposits?owner=alice")?;
        assert_eq!(receipts["rows"].as_array().unwrap().len(), 1);

        // A withdrawal the reserve could not pay alone is refused with the figure that works.
        let destination =
            Address::p2wsh(Script::from_bytes(&[0x51]), bitcoin::Network::Regtest).to_string();
        Bridge::push_from(&chain, ALICE)
            .withdraw(destination.clone(), 99_000, 1_000)
            .match_error("The bridge can pay at most")?;

        // Alice credits the amount, the fee allowance and the service fee, then withdraws.
        let locked = 50_000 + 1_000 + 100;
        Tokens::push_from(&chain, ALICE)
            .credit(token, BRIDGE, Quantity::from(locked), "withdraw".into())
            .get()?;
        let request = Bridge::push_from(&chain, ALICE)
            .withdraw(destination.clone(), 50_000, 1_000)
            .get()?;
        assert_eq!(request, 1);
        assert_eq!(balance(&chain, token, ALICE), 99_900 - locked);

        let batch = Bridge::push_from(&chain, BOB).makeBatch().get()?;
        assert_eq!(batch, 1);
        Bridge::push_from(&chain, ALICE)
            .cancel(request)
            .match_error("Committed withdrawals cannot be cancelled")?;

        // Two of the three providers sign; anyone relays the requests and gathers the answers.
        for signer in 0..2u8 {
            Bridge::push_from(&chain, BOB)
                .requestSigs(batch, 0, signer, 16)
                .get()?;
        }
        chain.start_block();
        for signer in 0..2usize {
            let pending = chain
                .get(
                    Signing::SERVICE,
                    &format!("/snapshot?provider={}", PROVIDERS[signer]),
                )?
                .json::<Value>()?;
            let requests = pending["requests"].as_array().unwrap();
            assert_eq!(requests.len(), 1);
            let r = &requests[0];
            let path: Vec<u32> = serde_json::from_value(r["path"].clone()).unwrap();
            assert_eq!(path, vec![0, 0]);
            let signature = signing_core::sign(
                &seed(signer),
                r["key"].as_u64().unwrap() as u32,
                &path,
                r["hash"].as_str().unwrap(),
            )
            .unwrap();
            Signing::push_from(&chain, PROVIDERS[signer])
                .publishSig(r["id"].as_u64().unwrap(), signature)
                .get()?;
        }
        for signer in 0..2u8 {
            Bridge::push_from(&chain, BOB)
                .gather(batch, 0, signer)
                .get()?;
        }

        // The signed transaction is public; once confirmed, its proof completes the batch.
        let detail = get(&chain, "/explorer/batch?id=1")?;
        let signed = detail["raw"].as_str().unwrap().to_string();
        assert!(!signed.is_empty());
        let tx: Transaction = bitcoin::consensus::encode::deserialize_hex(&signed).unwrap();
        assert_eq!(tx.output[0].value.to_sat(), 50_000);
        let fee = detail["transaction"]["fee"].as_u64().unwrap();
        let block = btc.confirm(&chain, &tx)?;
        Bridge::push_from(&chain, BOB)
            .complete(signed, block, vec![], 0)
            .get()?;

        // The unused allowance returns to Alice, waiting for her debit; the treasury receives the
        // service fee.
        assert_eq!(balance(&chain, token, ALICE), 99_900 - locked);
        assert_eq!(
            get(&chain, "/snapshot?owner=alice")?["wallet"]["incoming"],
            1_000 - fee
        );
        assert_eq!(balance(&chain, token, TREASURY), 50 + 100);
        let withdrawals = get(&chain, "/explorer/withdrawals?owner=alice")?;
        assert_eq!(withdrawals["rows"][0]["withdrawal"]["status"], 2);
        // The change output is the reserve now.
        let utxos = get(&chain, "/explorer/utxos?status=0")?;
        assert_eq!(utxos["rows"].as_array().unwrap().len(), 1);
        assert_eq!(utxos["rows"][0]["utxo"]["branch"], 1);
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn cancel_refunds_and_retires(chain: psibase::Chain) -> Result<(), psibase::Error> {
        let (token, mut btc) = deploy(&chain)?;
        Tokens::push_from(&chain, ALICE)
            .setUserConf(BalanceFlags::AUTO_DEBIT.index(), true)
            .get()?;
        let address = Bridge::push_from(&chain, ALICE).newAddress().get()?;
        let tx = deposit_tx(&address.script, 100_000, 9);
        let block = btc.confirm(&chain, &tx)?;
        Bridge::push_from(&chain, ALICE)
            .deposit(serialize_hex(&tx), block, vec![], 0, 0)
            .get()?;
        // Alice reported her own deposit: she is also the publisher.
        assert_eq!(balance(&chain, token, ALICE), 99_950);

        let destination =
            Address::p2wsh(Script::from_bytes(&[0x51]), bitcoin::Network::Regtest).to_string();
        Tokens::push_from(&chain, ALICE)
            .credit(token, BRIDGE, Quantity::from(11_100u64), "withdraw".into())
            .get()?;
        let request = Bridge::push_from(&chain, ALICE)
            .withdraw(destination, 10_000, 1_000)
            .get()?;
        Bridge::push_from(&chain, BOB)
            .cancel(request)
            .match_error("Withdrawal owner authority")?;
        Bridge::push_from(&chain, ALICE).cancel(request).get()?;
        assert_eq!(balance(&chain, token, ALICE), 99_950);

        let retired = get(&chain, "/explorer/retired?owner=alice")?;
        let rows = retired["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["reason"], "cancelled");
        let open = get(&chain, "/explorer/withdrawals?owner=alice")?;
        assert!(open["rows"].as_array().unwrap().is_empty());
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn test_network_policy_changes(chain: psibase::Chain) -> Result<(), psibase::Error> {
        deploy(&chain)?;
        Bridge::push_from(&chain, ALICE)
            .setTestMins(2_000, 2_000)
            .match_error("Bridge policy authority")?;
        Bridge::push_from(&chain, BRIDGE)
            .setTestMins(2_000, 3_000)
            .get()?;
        Bridge::push_from(&chain, BRIDGE)
            .setReportBlocks(2_000)
            .get()?;
        let policy = get(&chain, "/snapshot")?["policy"].clone();
        assert_eq!(
            (
                &policy["min_deposit"],
                &policy["min_withdrawal"],
                &policy["report_blocks"]
            ),
            (&json!(2_000), &json!(3_000), &json!(2_000))
        );
        Ok(())
    }
}
