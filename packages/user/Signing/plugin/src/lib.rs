#[allow(warnings)]
mod bindings;
use bindings::exports::signing::plugin::admin::Guest as Admin;
use bindings::host::types::types::{Error, PluginId};
use bindings::transact::plugin::api::add_action_to_transaction;
use psibase::fracpack::Pack;
use signing::action_structs as actions;

fn error(message: impl ToString) -> Error {
    Error {
        code: 1,
        producer: PluginId {
            service: "signhash".into(),
            plugin: "plugin".into(),
        },
        message: message.to_string(),
    }
}
struct Plugin;
impl Admin for Plugin {
    fn init(deployment: String, providers: Vec<String>) -> Result<(), Error> {
        if bindings::host::client::api::get_sender() != "btcbridge" {
            return Err(error(
                "Signing administration is only available from BTC Bridge",
            ));
        }
        let providers = providers
            .iter()
            .map(|p| p.parse())
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| error("Invalid provider account"))?;
        add_action_to_transaction(
            actions::init::ACTION_NAME,
            &actions::init {
                deployment,
                providers,
            }
            .packed(),
        )
    }
}
bindings::export!(Plugin with_types_in bindings);
