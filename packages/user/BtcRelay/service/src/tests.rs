//! The relay's header actions on a test chain, with real default-signet blocks and the forgeries
//! of the core library's fixtures.
#![allow(non_snake_case)]

#[cfg(test)]
mod tests {
    use crate::{SignetBlock, Wrapper as Relay};
    use psibase::*;
    use serde_json::Value;

    const ALICE: AccountNumber = account!("alice");
    const RELAY: AccountNumber = Relay::SERVICE;

    fn fixture(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }
    fn signet_headers() -> Value {
        fixture(include_str!(
            "../../../BtcBridge/core/tests/fixtures/signet-retarget-332640.json"
        ))
    }
    fn signet_blocks() -> Value {
        fixture(include_str!(
            "../../../BtcBridge/core/tests/fixtures/signet-blocks-bip325.json"
        ))
    }
    fn mainnet_headers() -> Value {
        fixture(include_str!(
            "../../../BtcBridge/core/tests/fixtures/mainnet-retarget-32256.json"
        ))
    }
    fn text(v: &Value) -> String {
        v.as_str().unwrap().to_string()
    }
    /// Raw headers of `fixture` from `from` to `to`, inclusive.
    fn headers(fixture: &Value, from: u64, to: u64) -> Vec<String> {
        let rows: Vec<_> = fixture["headers"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|h| (from..=to).contains(&h["height"].as_u64().unwrap()))
            .map(|h| text(&h["header"]))
            .collect();
        assert_eq!(rows.len() as u64, to - from + 1, "fixture gap");
        rows
    }
    fn header_hash(fixture: &Value, height: u64) -> String {
        fixture["headers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|h| h["height"].as_u64() == Some(height))
            .map(|h| text(&h["hash"]))
            .unwrap()
    }
    fn block(height: u64) -> (SignetBlock, String) {
        let b = signet_blocks()["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["height"].as_u64() == Some(height))
            .unwrap()
            .clone();
        (
            SignetBlock {
                header: text(&b["header"]),
                coinbase: text(&b["coinbase"]),
                branch: b["branch"].as_array().unwrap().iter().map(text).collect(),
            },
            text(&b["hash"]),
        )
    }
    fn header_time(raw: &str) -> i64 {
        let bytes = btcbridge_core::hex::decode(raw).unwrap();
        u32::from_le_bytes(bytes[68..72].try_into().unwrap()) as i64
    }

    /// A signet relay whose checkpoint is block 332640, the first of its difficulty epoch, with
    /// eleven headers of median-time context, and a chain clock ten minutes after block 332641.
    fn signet_relay(chain: &psibase::Chain) -> Result<(), psibase::Error> {
        let (next, _) = block(332_641);
        chain.start_block_at(
            TimePointSec {
                seconds: header_time(&next.header) + 600,
            }
            .microseconds(),
        );
        chain.new_account(ALICE).unwrap();
        Relay::push_from(chain, RELAY)
            .init(
                "signet".into(),
                332_640,
                headers(&signet_headers(), 332_629, 332_640),
                1,
            )
            .get()?;
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn signet_relay_accepts_signed_blocks_only(
        chain: psibase::Chain,
    ) -> Result<(), psibase::Error> {
        signet_relay(&chain)?;
        let state = Relay::push(&chain).getState().get()?;
        assert_eq!((state.network.as_str(), state.height), ("signet", 332_640));
        assert_eq!(state.tip, header_hash(&signet_headers(), 332_640));

        let (real, real_hash) = block(332_641);

        // A header alone proves only signet's tiny proof of work.
        Relay::push_from(&chain, ALICE)
            .headers(vec![real.header.clone()])
            .match_error("Signet headers need their block-signature proof: use signetHeaders")?;

        // Block 332641 with its time moved by a second and the nonce re-ground: valid work, the
        // real coinbase and branch, and a signature that no longer covers it.
        let forged = &signet_blocks()["forged"];
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![SignetBlock {
                header: text(&forged["time_changed"]["header"]),
                ..real.clone()
            }])
            .match_error("Invalid signet block signature")?;

        // Another block's coinbase is not in this header's Merkle tree.
        let (other, _) = block(332_644);
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![SignetBlock {
                header: real.header.clone(),
                ..other
            }])
            .match_error("Coinbase proof does not match header")?;

        // Nothing above was stored.
        assert_eq!(Relay::push(&chain).getState().get()?.height, 332_640);

        // The real block, signed by one of the default signet's two keys.
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![real.clone()])
            .get()?;
        let state = Relay::push(&chain).getState().get()?;
        assert_eq!(
            (state.tip.clone(), state.height),
            (real_hash.clone(), 332_641)
        );

        // Resubmitting a stored header is a no-op.
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![real])
            .get()?;

        // A child of the real block that reuses its coinbase, and so its signature, passes every
        // header rule and is refused for its signature.
        let (parent, _) = block(332_641);
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![SignetBlock {
                header: text(&forged["child_reusing_solution"]["header"]),
                coinbase: parent.coinbase,
                branch: vec![],
            }])
            .match_error("Invalid signet block signature")?;

        // One confirmation is required: the tip is confirmed and live.
        let row = Relay::push(&chain).check(real_hash).get()?;
        assert_eq!(row.height, 332_641);
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn signet_submission_limits(chain: psibase::Chain) -> Result<(), psibase::Error> {
        signet_relay(&chain)?;
        let (real, _) = block(332_641);
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![real; 17])
            .match_error("Header submission limit")?;
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![])
            .match_error("Header submission limit")?;
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn confirmation_depth_policy(chain: psibase::Chain) -> Result<(), psibase::Error> {
        signet_relay(&chain)?;
        Relay::push_from(&chain, ALICE)
            .setRequired(6)
            .match_error("Relay confirmation policy authority")?;
        Relay::push_from(&chain, RELAY)
            .setRequired(145)
            .match_error("Confirmation policy range")?;
        // On signet the depth may be raised and lowered.
        Relay::push_from(&chain, RELAY).setRequired(6).get()?;
        Relay::push_from(&chain, RELAY).setRequired(2).get()?;
        assert_eq!(Relay::push(&chain).getState().get()?.required, 2);
        Ok(())
    }

    #[psibase::test_case(packages("BtcBridge"))]
    fn initialization_authority_and_networks(chain: psibase::Chain) -> Result<(), psibase::Error> {
        chain.new_account(ALICE).unwrap();
        let mainnet = mainnet_headers();
        // Block 32256 starts a difficulty epoch; eleven earlier headers give median time.
        let context = headers(&mainnet, 32_245, 32_256);
        Relay::push_from(&chain, ALICE)
            .init("bitcoin".into(), 32_256, context.clone(), 6)
            .match_error("Relay initialization authority")?;
        Relay::push_from(&chain, RELAY)
            .init("testnet".into(), 32_256, context.clone(), 6)
            .match_error("Only bitcoin, signet and isolated regtest are supported")?;
        // The epoch's first header is required on a retargeting network.
        Relay::push_from(&chain, RELAY)
            .init(
                "bitcoin".into(),
                32_255,
                headers(&mainnet, 32_245, 32_255),
                6,
            )
            .match_error("Checkpoint lacks timestamp/difficulty context")?;
        Relay::push_from(&chain, RELAY)
            .init("bitcoin".into(), 32_256, context.clone(), 6)
            .get()?;
        Relay::push_from(&chain, RELAY)
            .init("bitcoin".into(), 32_256, context, 6)
            .match_error("Relay already initialized")?;

        // A mainnet relay takes plain headers and refuses the signet action.
        let (signet, _) = block(332_641);
        Relay::push_from(&chain, ALICE)
            .signetHeaders(vec![signet])
            .match_error("Not a signet relay")?;
        // Mainnet's depth may only be raised.
        Relay::push_from(&chain, RELAY)
            .setRequired(5)
            .match_error("Confirmation depth cannot be lowered on mainnet")?;
        Relay::push_from(&chain, RELAY).setRequired(7).get()?;
        Ok(())
    }
}
