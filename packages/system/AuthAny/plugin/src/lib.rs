#[allow(warnings)]
mod bindings;
mod errors;
use errors::ErrorType::Unauthorized;

use bindings::exports::auth_any::plugin::session::Guest as Session;
use bindings::host::client::api as Client;
use bindings::host::types::types::{self as CommonTypes, Claim, Pem};

struct AuthAny;

impl Session for AuthAny {
    fn import_credential(
        _account_name: String,
        _private_key: Pem,
    ) -> Result<(), CommonTypes::Error> {
        if Client::get_sender() != "host" {
            return Err(Unauthorized("session::import_credential").into());
        }
        Ok(())
    }

    fn authorize(_account_name: String) -> Result<Option<Claim>, CommonTypes::Error> {
        if !matches!(Client::get_sender().as_str(), "host" | "supervisor") {
            return Err(Unauthorized("session::authorize").into());
        }
        Ok(None)
    }
}

bindings::export!(AuthAny with_types_in bindings);
