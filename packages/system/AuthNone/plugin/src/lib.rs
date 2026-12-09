#[allow(warnings)]
mod bindings;

use bindings::exports::auth_none::plugin::session::Guest as Session;
use bindings::host::types::types::{self as CommonTypes, Claim, Pem};

struct AuthNone;

fn denied() -> CommonTypes::Error {
    CommonTypes::Error {
        code: 0,
        producer: CommonTypes::PluginId {
            service: "auth-none".to_string(),
            plugin: "plugin".to_string(),
        },
        message: "Account cannot authorize: auth-none rejects all authorization".to_string(),
    }
}

impl Session for AuthNone {
    fn import_credential(_: String, _: Pem) -> Result<(), CommonTypes::Error> {
        Err(denied())
    }

    fn authorize(_: String) -> Result<Option<Claim>, CommonTypes::Error> {
        Err(denied())
    }
}

bindings::export!(AuthNone with_types_in bindings);
