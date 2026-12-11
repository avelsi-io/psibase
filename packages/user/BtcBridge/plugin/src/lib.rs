//! Native wallet boundary. No private keys or arbitrary action API. User actions are sent by the
//! connected account; administration is only proposed on behalf of the service accounts.
#[allow(warnings)]
mod bindings;
use bindings::exports::btcbridge::plugin::admin::Guest as Admin;
use bindings::exports::btcbridge::plugin::api::Guest;
use bindings::host::types::types::Error;
use bindings::transact::plugin::api::{add_action_to_transaction, set_propose_latch};
use btcbridge::action_structs as actions;
use psibase::fracpack::Pack;
use serde::Deserialize;
use serde_json::Value;
psibase::define_trust! {
    descriptions { Low => "", Medium => "", High => "Create Bitcoin deposit addresses, authorize BTC withdrawals, cancel your queued withdrawals, and relay Bitcoin proofs using your connected Psibase account", }
    functions { High => [submit], }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    sender: String,
    service: String,
    method: String,
    data: Value,
}
fn error(message: impl ToString) -> Error {
    Error {
        code: 1,
        producer: bindings::host::types::types::PluginId {
            service: "btcbridge".into(),
            plugin: "plugin".into(),
        },
        message: message.to_string(),
    }
}
fn decimal(n: u64) -> String {
    format!("{}.{:08}", n / 100_000_000, n % 100_000_000)
}
struct Plugin;
impl Guest for Plugin {
    fn submit(actions: String) -> Result<(), Error> {
        trust::assert_authorized(trust::FunctionName::submit)?;
        let user = bindings::host::accounts::api::get_current_user()
            .ok_or_else(|| error("Connect a Psibase account"))?;
        let actions: Vec<Action> = serde_json::from_str(&actions).map_err(error)?;
        if actions.is_empty() || actions.len() > 8 {
            return Err(error("Invalid action count"));
        }
        // Transact selects and signs
        // the current account; the caller cannot override its sender or signing authority.
        for a in actions {
            if a.sender != user {
                return Err(error("Connected account changed"));
            }
            if a.service == "btcrelay" && a.method == "headers" {
                let args: btcrelay::action_structs::headers =
                    serde_json::from_value(a.data).map_err(error)?;
                bindings::btcrelay::plugin::api::headers(&args.headers)?;
                continue;
            }
            if a.service == "btcrelay" && a.method == "signetHeaders" {
                let args: btcrelay::action_structs::signetHeaders =
                    serde_json::from_value(a.data).map_err(error)?;
                let blocks: Vec<_> = args
                    .blocks
                    .into_iter()
                    .map(|b| bindings::btcrelay::plugin::api::SignetBlock {
                        header: b.header,
                        coinbase: b.coinbase,
                        branch: b.branch,
                    })
                    .collect();
                bindings::btcrelay::plugin::api::signet_headers(&blocks)?;
                continue;
            }
            if a.service == "tokens" {
                let token = a.data["token_id"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(|| error("Invalid token"))?;
                let amount = a.data["amount"]["value"]
                    .as_u64()
                    .ok_or_else(|| error("Invalid amount"))?;
                let memo = a.data["memo"].as_str().unwrap_or_default();
                let snapshot = bindings::host::http::api::get_json("/snapshot")?;
                if snapshot.len() > 2_000_000 {
                    return Err(error("Bridge snapshot exceeds limit"));
                }
                let snapshot: Value = serde_json::from_str(&snapshot).map_err(error)?;
                if snapshot["config"]["token"].as_u64() != Some(u64::from(token)) {
                    return Err(error("Only the bridge BTC token is supported"));
                }
                match a.method.as_str() {
                    "debit" if a.data["creditor"] == "btcbridge" => {
                        bindings::tokens::plugin::user::debit(
                            token,
                            "btcbridge",
                            &decimal(amount),
                            memo,
                        )?
                    }
                    "credit" if a.data["debitor"] == "btcbridge" => {
                        let receiver = a.data["debitor"]
                            .as_str()
                            .ok_or_else(|| error("Missing recipient"))?;
                        bindings::tokens::plugin::user::credit(
                            token,
                            receiver,
                            &decimal(amount),
                            memo,
                        )?;
                    }
                    _ => return Err(error("Unsupported token action")),
                }
                continue;
            }
            if a.service != "btcbridge" {
                return Err(error("Unsupported service"));
            }
            macro_rules! pack { ($($name:ident),* $(,)?) => { match a.method.as_str() {
                $(stringify!($name) => serde_json::from_value::<btcbridge::action_structs::$name>(a.data).map_err(error)?.packed(),)*
                _ => return Err(error("Unsupported bridge action")),
            } }; }
            let packed = pack!(
                newAddress,
                withdraw,
                cancel,
                makeBatch,
                requestSigs,
                gather,
                complete,
                deposit,
                bump,
                reportSpend
            );
            add_action_to_transaction(&a.method, &packed)?;
        }
        Ok(())
    }
}
/// Only the BTC Bridge app may administer, and only by proposal: the propose latch makes
/// `account` the sender of what follows, inside a staged transaction from the connected account.
fn propose_as(account: &str) -> Result<(), Error> {
    if bindings::host::client::api::get_sender() != "btcbridge" {
        return Err(error("Bridge administration is only available from BTC Bridge"));
    }
    bindings::host::accounts::api::get_current_user()
        .ok_or_else(|| error("Connect a Psibase account"))?;
    set_propose_latch(Some(account))
}
fn propose(method: &str, packed: &[u8]) -> Result<(), Error> {
    propose_as("btcbridge")?;
    add_action_to_transaction(method, packed)
}
impl Admin for Plugin {
    fn init_signing(deployment: String, providers: Vec<String>) -> Result<(), Error> {
        propose_as("signhash")?;
        bindings::signing::plugin::admin::init(&deployment, &providers)
    }
    fn create_keys(providers: Vec<String>) -> Result<(), Error> {
        let providers = providers
            .iter()
            .map(|p| p.parse())
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| error("Invalid provider account"))?;
        propose(
            actions::createKeys::ACTION_NAME,
            &actions::createKeys { providers }.packed(),
        )
    }
    fn init(policy_json: String, treasury: String) -> Result<(), Error> {
        let treasury = treasury
            .parse()
            .map_err(|_| error("Invalid treasury account"))?;
        propose(
            actions::init::ACTION_NAME,
            &actions::init {
                policy_json,
                treasury,
            }
            .packed(),
        )
    }
    fn set_dep_fees(fee_bps: u16, publisher_bps: u16) -> Result<(), Error> {
        propose(
            actions::setDepFees::ACTION_NAME,
            &actions::setDepFees {
                fee_bps,
                publisher_bps,
            }
            .packed(),
        )
    }
    fn set_test_mins(min_deposit: u64, min_withdrawal: u64) -> Result<(), Error> {
        propose(
            actions::setTestMins::ACTION_NAME,
            &actions::setTestMins {
                min_deposit,
                min_withdrawal,
            }
            .packed(),
        )
    }
    fn set_report_blocks(report_blocks: u32) -> Result<(), Error> {
        propose(
            actions::setReportBlocks::ACTION_NAME,
            &actions::setReportBlocks { report_blocks }.packed(),
        )
    }
    fn init_relay(
        network: String,
        checkpoint_height: u32,
        context: Vec<String>,
        required: u32,
    ) -> Result<(), Error> {
        propose_as("btcrelay")?;
        bindings::btcrelay::plugin::admin::init(&network, checkpoint_height, &context, required)
    }
    fn set_required(required: u32) -> Result<(), Error> {
        propose_as("btcrelay")?;
        bindings::btcrelay::plugin::admin::set_required(required)
    }
}
bindings::export!(Plugin with_types_in bindings);
