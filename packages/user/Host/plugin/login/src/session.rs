use crate::bindings::host::accounts::admin as HostAccounts;
use crate::bindings::host::auth::api as HostAuth;
use crate::bindings::host::types::types::{Claim, Error};
use crate::errors::ErrorType::SessionExpired;
use crate::query_token;

fn start_session(user: &str, app: &str, token: &str) {
    HostAuth::set_session(user, app, token);
    HostAccounts::set_current_user(user, app);
}

pub(crate) fn resume(user: &str, app: &str) -> Result<(), Error> {
    let Some(token) = HostAuth::get_active_query_token(app, user) else {
        return Err(SessionExpired(user).into());
    };
    start_session(user, app, &token);
    Ok(())
}

fn start_connected_session(user: &str, app: &str, token: &str) {
    start_session(user, app, token);
    HostAccounts::connect(user, app);
}

fn resume_connected(user: &str, app: &str, token: Option<String>) -> bool {
    let Some(token) = token else {
        return false;
    };
    start_connected_session(user, app, &token);
    true
}

pub(crate) fn try_resume_recent(user: &str, app: &str) -> bool {
    resume_connected(user, app, HostAuth::get_fresh_query_token(app, user))
}

pub(crate) fn try_resume(user: &str, app: &str) -> bool {
    resume_connected(user, app, HostAuth::get_active_query_token(app, user))
}

pub(crate) fn login(user: &str, app: &str, claim: Option<&Claim>) -> Result<(), Error> {
    let token = query_token::mint(app, user, claim)?;
    start_connected_session(user, app, &token);
    Ok(())
}

/// Replaces the live token of `app`'s current user once it is no longer fresh.
pub(crate) fn refresh(app: &str, claim: Option<&Claim>) -> Result<(), Error> {
    let Some(user) = HostAccounts::get_current_user(app) else {
        return Ok(());
    };
    let stale = HostAuth::get_active_query_token(app, &user).is_some()
        && HostAuth::get_fresh_query_token(app, &user).is_none();
    if stale {
        let token = query_token::mint(app, &user, claim)?;
        HostAuth::set_session(&user, app, &token);
    }
    Ok(())
}

/// Clears the current user of `app` if their session has expired.
/// The cookie expires with the token, so it needs no clearing.
pub(crate) fn clear_expired(app: &str) {
    if let Some(user) = HostAccounts::get_current_user(app) {
        if HostAuth::get_active_query_token(app, &user).is_none() {
            HostAccounts::clear_current_user(app);
        }
    }
}

pub(crate) fn logout(app: &str) {
    if HostAccounts::get_current_user(app).is_some() {
        HostAuth::clear_cookie(app);
        HostAccounts::clear_current_user(app);
    }
}

pub(crate) fn disconnect(user: &str, app: &str) {
    if HostAccounts::get_current_user(app).as_deref() == Some(user) {
        HostAuth::clear_cookie(app);
    }
    HostAuth::forget_token(user, app);
    HostAccounts::disconnect(user, app);
}
