#[allow(warnings)]
mod bindings;
mod errors;

use bindings::exports::social::plugin::admin::Guest as Admin;
use bindings::exports::social::plugin::api::Guest as Api;
use bindings::exports::social::plugin::favor_quotes::Guest as FavorQuotes;
use bindings::exports::social::plugin::types::FavorPayment;
use bindings::favor::plugin::api as FavorApi;
use bindings::favor::plugin::authorized as FavorAuthorized;
use bindings::host::accounts::api as HostAccounts;
use bindings::tokens::plugin::helpers::decimal_to_u64;
use bindings::tokens::plugin::user as TokensUser;
use bindings::transact::plugin::api::set_propose_latch;

use psibase::services::tokens::{Decimal, Precision, Quantity};
use psibase::{AccountNumber, Memo};
use psibase_plugin::{
    trust::{Capabilities, TrustConfig},
    Error, Transact,
};
use serde::Deserialize;
use social::Wrapper as Social;

use crate::errors::ErrorType;

struct SocialPlugin;

impl TrustConfig for SocialPlugin {
    fn capabilities() -> Capabilities {
        Capabilities {
            low: &["Price things in your Favor currency"],
            medium: &[
                "Create threads",
                "Post, paying the posting fee, and reply",
                "Bid on posts and replies",
                "Accept tokens social has credited you",
                "Cash out your tokens through Favor",
                "Buy ad slots on posts, and collect a post's ad proceeds",
            ],
            high: &["Propose settings changes on behalf of the social account"],
        }
    }
}

#[derive(Deserialize)]
struct ConfigResponse {
    data: ConfigData,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigData {
    config: ConfigFields,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFields {
    token_id: Option<u32>,
    precision: Option<u8>,
}

/// The social token and its precision.
struct Token {
    id: u32,
    precision: u8,
}

impl Token {
    fn decimal(&self, raw: u64) -> Result<String, Error> {
        let precision = Precision::new(self.precision)
            .map_err(|e| ErrorType::QueryResponseParseError(e.to_string()))?;
        Ok(Decimal::new(Quantity::from(raw), precision).to_string())
    }
}

fn token() -> Result<Token, Error> {
    let body = psibase_plugin::host::server::post_graphql_get_json(
        "query { config { tokenId precision } }",
    )?;
    let parsed: ConfigResponse = serde_json::from_str(&body)
        .map_err(|e| ErrorType::QueryResponseParseError(e.to_string()))?;
    let config = parsed.data.config;
    match (config.token_id, config.precision) {
        (Some(id), Some(precision)) => Ok(Token { id, precision }),
        _ => Err(ErrorType::TokenNotSet.into()),
    }
}

fn token_id() -> Result<u32, Error> {
    Ok(token()?.id)
}

#[derive(Deserialize)]
struct OwedResponse {
    data: OwedData,
}

#[derive(Deserialize)]
struct OwedData {
    owed: serde_json::Value,
}

/// Raw units social has credited the signed-in user and they have not accepted.
fn owed_to_user() -> Result<u64, Error> {
    let user = HostAccounts::get_current_user().ok_or(ErrorType::NotLoggedIn)?;
    let body = psibase_plugin::host::server::post_graphql_get_json(&format!(
        "query {{ owed(user: {}) }}",
        serde_json::to_string(&user).unwrap()
    ))?;
    let parsed: OwedResponse = serde_json::from_str(&body)
        .map_err(|e| ErrorType::QueryResponseParseError(e.to_string()))?;
    match parsed.data.owed {
        serde_json::Value::Number(n) => n.as_u64(),
        serde_json::Value::String(s) => s.parse().ok(),
        _ => None,
    }
    .ok_or_else(|| ErrorType::QueryResponseParseError("owed is not a u64".into()).into())
}

/// Puts the payment in place before social's action takes it.
///
/// Without Favor, what social owes the user pays first, and the user credits
/// social the rest of `amount` (a decimal) from their wallet. With Favor,
/// opens a Favor payment and runs the quoted `path_cash`, which delivers the
/// tokens to social. Social's next action is paid by exactly that delivery.
/// Returns `amount` in raw units and whether Favor paid.
fn pay(amount: &String, favor: Option<FavorPayment>) -> Result<(u64, bool), Error> {
    let token = token()?;
    let raw = decimal_to_u64(token.id, amount)?;
    match favor {
        Some(p) => {
            Social::add_to_tx().favor_start();
            FavorApi::path_cash(
                &p.route,
                &p.amount,
                token.id,
                &Social::SERVICE.to_string(),
                &p.min_tokens,
                &p.max_owed,
            )?;
            Ok((raw, true))
        }
        None => {
            let from_wallet = if raw > 0 {
                raw.saturating_sub(owed_to_user()?)
            } else {
                0
            };
            if from_wallet > 0 {
                TokensUser::credit(
                    token.id,
                    &Social::SERVICE.to_string(),
                    &token.decimal(from_wallet)?,
                    &"Social".to_string(),
                )?;
            }
            Ok((raw, false))
        }
    }
}

/// Gets `amount` (a decimal) of the token into Favor's hands for a sale:
/// accepts what social owes the user, then credits Favor. Favor's pool takes
/// the tokens from that credit.
fn prepare_cash_out(amount: &String) -> Result<Token, Error> {
    let token = token()?;
    let owed = owed_to_user()?;
    if owed > 0 {
        TokensUser::debit(
            token.id,
            &Social::SERVICE.to_string(),
            &token.decimal(owed)?,
            &"Social".to_string(),
        )?;
    }
    TokensUser::credit(token.id, &"favor".to_string(), amount, &"Cash out".to_string())?;
    Ok(token)
}

fn thread_name(name: &str) -> Result<AccountNumber, Error> {
    // A '+' suffix that is not a number panics in the parser, so refuse it first.
    if name.contains('+') {
        return Err(ErrorType::BadThreadName.into());
    }
    let account = AccountNumber::from_exact(name).map_err(|_| ErrorType::BadThreadName)?;
    if account.value == 0 {
        return Err(ErrorType::BadThreadName.into());
    }
    Ok(account)
}

impl Api for SocialPlugin {
    #[psibase_plugin::authorized(Medium)]
    fn create_thread(
        name: String,
        title: String,
        description: String,
        max_fee: String,
        favor: Option<FavorPayment>,
    ) -> Result<(), Error> {
        let name = thread_name(&name)?;
        let title: Memo = title.parse().map_err(|_| ErrorType::BadTitle)?;
        if title.to_string().trim().is_empty() {
            return Err(ErrorType::BadTitle.into());
        }
        let (max_fee, via_favor) = pay(&max_fee, favor)?;
        Social::add_to_tx().create_thread(name, title, description, max_fee, via_favor);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn post(
        thread: String,
        body: String,
        max_fee: String,
        favor: Option<FavorPayment>,
    ) -> Result<(), Error> {
        let thread = thread_name(&thread)?;
        let (max_fee, via_favor) = pay(&max_fee, favor)?;
        Social::add_to_tx().post(thread, body, max_fee, via_favor);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn reply(parent: u64, body: String) -> Result<(), Error> {
        Social::add_to_tx().reply(parent, body);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn bid(id: u64, price: String, favor: Option<FavorPayment>) -> Result<(), Error> {
        let (price, via_favor) = pay(&price, favor)?;
        Social::add_to_tx().bid(id, price, via_favor);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn collect(amount: String) -> Result<(), Error> {
        TokensUser::debit(
            token_id()?,
            &Social::SERVICE.to_string(),
            &amount,
            &"Social".to_string(),
        )
    }

    #[psibase_plugin::authorized(Medium)]
    fn advertise(
        post: u64,
        text: String,
        link: Option<String>,
        max_price: String,
        favor: Option<FavorPayment>,
    ) -> Result<(), Error> {
        let link = link.map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
        let (max_price, via_favor) = pay(&max_price, favor)?;
        Social::add_to_tx().advertise(post, text, link, max_price, via_favor);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn settle(post: u64) -> Result<(), Error> {
        Social::add_to_tx().settle(post);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn collect_proceeds(post: u64) -> Result<(), Error> {
        Social::add_to_tx().collect(post);
        Ok(())
    }

    #[psibase_plugin::authorized(Medium)]
    fn cash_out(owner: String, asset_id: u16, amount: String, min_favor: String) -> Result<(), Error> {
        let token = prepare_cash_out(&amount)?;
        FavorApi::token_relay_in(&owner, asset_id, token.id, &amount, &min_favor)
    }

    #[psibase_plugin::authorized(Medium)]
    fn cash_out_routed(route: String, amount: String, min_return: String) -> Result<(), Error> {
        let token = prepare_cash_out(&amount)?;
        FavorApi::token_sell_path(&route, token.id, &amount, &min_return)
    }
}

impl Admin for SocialPlugin {
    #[psibase_plugin::authorized(High)]
    fn set_token(token_id: u32) -> Result<(), Error> {
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_token(token_id);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn set_fee_to(account: String) -> Result<(), Error> {
        let account = match account.trim() {
            "" => AccountNumber::new(0),
            name => AccountNumber::from_exact(name).map_err(|_| ErrorType::BadAccount)?,
        };
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_fee_to(account);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn set_min_fee(thread: String, fee: String) -> Result<(), Error> {
        let thread = thread_name(&thread)?;
        let fee = decimal_to_u64(token_id()?, &fee)?;
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_min_fee(thread, fee);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn set_ad_price(minimum: String) -> Result<(), Error> {
        let minimum = decimal_to_u64(token_id()?, &minimum)?;
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_ad_price(minimum);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn set_ad_target(per_hour: u32) -> Result<(), Error> {
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_ad_target(per_hour);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn remove_ad(post: u64) -> Result<(), Error> {
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().remove_ad(post);
        Ok(())
    }

    #[psibase_plugin::authorized(High)]
    fn set_reply_bid(thread: String, price: String) -> Result<(), Error> {
        let thread = thread_name(&thread)?;
        let price = decimal_to_u64(token_id()?, &price)?;
        set_propose_latch(Some(&Social::SERVICE.to_string()))?;
        Social::add_to_tx().set_reply_bid(thread, price);
        Ok(())
    }
}

impl FavorQuotes for SocialPlugin {
    #[psibase_plugin::authorized(Low)]
    fn graphql(query: String) -> Result<String, Error> {
        FavorAuthorized::graphql(&query)
    }
}

bindings::export!(SocialPlugin with_types_in bindings);
