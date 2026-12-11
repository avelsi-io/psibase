#[allow(warnings)]
mod bindings;
use bindings::exports::btcrelay::plugin::admin::Guest as Admin;
use bindings::exports::btcrelay::plugin::api::{Guest, SignetBlock};
use bindings::host::types::types::{Error, PluginId};
use bindings::transact::plugin::api::add_action_to_transaction;
use btcrelay::action_structs as actions;
use psibase::fracpack::Pack;

psibase::define_trust! {
    descriptions { Low => "Relay Bitcoin block headers from your Psibase account", Medium => "", High => "", }
    functions { Low => [headers, signet_headers], }
}
fn error(message: impl ToString) -> Error {
    Error {
        code: 1,
        producer: PluginId {
            service: "btcrelay".into(),
            plugin: "plugin".into(),
        },
        message: message.to_string(),
    }
}
/// BTC Bridge, the relay's own app, relays headers without a trust prompt.
fn bridge_app() -> Vec<String> {
    vec!["btcbridge".into()]
}
/// Administration is staged by the bridge plugin, which sets the propose latch to `btcrelay`.
fn assert_bridge_caller() -> Result<(), Error> {
    if bindings::host::client::api::get_sender() != "btcbridge" {
        return Err(error("Relay administration is only available from BTC Bridge"));
    }
    Ok(())
}
struct Plugin;
impl Guest for Plugin {
    fn headers(headers: Vec<String>) -> Result<(), Error> {
        trust::assert_authorized_with_whitelist(trust::FunctionName::headers, bridge_app())?;
        add_action_to_transaction(
            actions::headers::ACTION_NAME,
            &actions::headers { headers }.packed(),
        )
    }
    fn signet_headers(blocks: Vec<SignetBlock>) -> Result<(), Error> {
        trust::assert_authorized_with_whitelist(trust::FunctionName::signet_headers, bridge_app())?;
        let blocks = blocks
            .into_iter()
            .map(|b| btcrelay::SignetBlock {
                header: b.header,
                coinbase: b.coinbase,
                branch: b.branch,
            })
            .collect();
        add_action_to_transaction(
            actions::signetHeaders::ACTION_NAME,
            &actions::signetHeaders { blocks }.packed(),
        )
    }
}
impl Admin for Plugin {
    fn init(
        network: String,
        checkpoint_height: u32,
        context: Vec<String>,
        required: u32,
    ) -> Result<(), Error> {
        assert_bridge_caller()?;
        add_action_to_transaction(
            actions::init::ACTION_NAME,
            &actions::init {
                network,
                checkpoint_height,
                context,
                required,
            }
            .packed(),
        )
    }
    fn set_required(required: u32) -> Result<(), Error> {
        assert_bridge_caller()?;
        add_action_to_transaction(
            actions::setRequired::ACTION_NAME,
            &actions::setRequired { required }.packed(),
        )
    }
}
bindings::export!(Plugin with_types_in bindings);
