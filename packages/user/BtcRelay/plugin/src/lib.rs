#[allow(warnings)]
mod bindings;
use bindings::exports::btcrelay::plugin::api::{Guest, SignetBlock};
use bindings::host::types::types::Error;
use psibase::fracpack::Pack;

psibase::define_trust! {
    descriptions { Low => "Relay Bitcoin block headers from your Psibase account", Medium => "", High => "", }
    functions { Low => [headers, signet_headers], }
}
struct Plugin;
impl Guest for Plugin {
    fn headers(headers: Vec<String>) -> Result<(), Error> {
        trust::assert_authorized(trust::FunctionName::headers)?;
        bindings::transact::plugin::api::add_action_to_transaction(
            btcrelay::action_structs::headers::ACTION_NAME,
            &btcrelay::action_structs::headers { headers }.packed(),
        )
    }
    fn signet_headers(blocks: Vec<SignetBlock>) -> Result<(), Error> {
        trust::assert_authorized(trust::FunctionName::signet_headers)?;
        let blocks = blocks
            .into_iter()
            .map(|b| btcrelay::SignetBlock {
                header: b.header,
                coinbase: b.coinbase,
                branch: b.branch,
            })
            .collect();
        bindings::transact::plugin::api::add_action_to_transaction(
            btcrelay::action_structs::signetHeaders::ACTION_NAME,
            &btcrelay::action_structs::signetHeaders { blocks }.packed(),
        )
    }
}
bindings::export!(Plugin with_types_in bindings);
