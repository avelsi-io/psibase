//! The account operations a login prompt performs.
//!
//! On the web these are made by the `host` app's login page, through
//! `host:login-prompt`, while it is shown over the app the user was using. The
//! functions here make the same calls with the same origin, so the plugins
//! cannot tell the difference and apply the same checks.

use anyhow::{Context as _, Result, bail};
use serde_json::json;

use crate::{Call, Origin, Outcome, PromptRequest, Supervisor};

/// The app whose prompt the login prompt is.
const HOST_APP: &str = "host";

fn login_prompt_call(
    supervisor: &mut Supervisor,
    active_app: &str,
    interface: &str,
    function: &str,
    params: serde_json::Value,
) -> Result<String> {
    done(supervisor.call(
        &Origin::prompt(active_app, HOST_APP),
        &Call {
            service: HOST_APP.into(),
            plugin: "login-prompt".into(),
            interface: interface.into(),
            function: function.into(),
            params: params.to_string(),
        },
    )?)
}

fn host_accounts_call(
    supervisor: &mut Supervisor,
    app: &str,
    interface: &str,
    function: &str,
) -> Result<Outcome> {
    supervisor.call(
        &Origin::app(app),
        &Call {
            service: HOST_APP.into(),
            plugin: "accounts".into(),
            interface: interface.into(),
            function: function.into(),
            params: "[]".into(),
        },
    )
}

fn done(outcome: Outcome) -> Result<String> {
    match outcome {
        Outcome::Done(json) => Ok(json),
        Outcome::Prompt(prompt) => bail!(
            "unexpected request for prompt {:?} of {}",
            prompt.prompt_name,
            prompt.prompt_app
        ),
    }
}

/// Ask to connect an account to `app`, the way an app's "log in" button does.
/// The plugin answers by requesting its `connect` prompt, which is returned.
pub fn request_connect(supervisor: &mut Supervisor, app: &str) -> Result<PromptRequest> {
    match host_accounts_call(supervisor, app, "active-app", "connect-account")? {
        Outcome::Prompt(prompt) => Ok(prompt),
        Outcome::Done(_) => bail!("the accounts plugin did not ask for a prompt"),
    }
}

/// The account logged in to `app` on this device.
pub fn current_user(supervisor: &mut Supervisor, app: &str) -> Result<Option<String>> {
    let json = done(host_accounts_call(
        supervisor,
        app,
        "api",
        "get-current-user",
    )?)?;
    serde_json::from_str(&json).context("unexpected reply from get-current-user")
}

/// Log the current user out of `app`. The account stays known to the device.
pub fn logout(supervisor: &mut Supervisor, app: &str) -> Result<()> {
    done(host_accounts_call(supervisor, app, "active-app", "logout")?)?;
    Ok(())
}

/// Accounts that have been imported onto this device.
pub fn known_accounts(supervisor: &mut Supervisor, active_app: &str) -> Result<Vec<String>> {
    let json = login_prompt_call(
        supervisor,
        active_app,
        "admin",
        "get-all-accounts",
        json!([]),
    )?;
    serde_json::from_str(&json).context("unexpected reply from get-all-accounts")
}

/// Make an existing account usable on this device. `private_key` is what the
/// user entered: empty for an account that needs no key, otherwise a PKCS#8
/// private key as PEM or as its bare base64 body. The plugins check that the
/// key really controls the account before storing it.
pub fn import_account(
    supervisor: &mut Supervisor,
    active_app: &str,
    account: &str,
    private_key: &str,
) -> Result<()> {
    let key = private_key_pem(private_key)?;
    login_prompt_call(
        supervisor,
        active_app,
        "api",
        "import-existing",
        json!([[{ "account": account, "key": key }]]),
    )?;
    Ok(())
}

/// Connect a known account to `active_app` and log in as it.
pub fn connect(supervisor: &mut Supervisor, active_app: &str, account: &str) -> Result<()> {
    login_prompt_call(
        supervisor,
        active_app,
        "api",
        "connect-account",
        json!([account]),
    )?;
    // `connect-account` returns nothing and undoes itself if logging in fails,
    // so whether it worked has to be read back.
    match current_user(supervisor, active_app)? {
        Some(user) if user == account => Ok(()),
        _ => bail!("could not log in as {account}"),
    }
}

/// Normalise a private key the user typed or pasted into PEM. Returns an empty
/// string for empty input.
pub fn private_key_pem(input: &str) -> Result<String> {
    const HEADER: &str = "-----BEGIN PRIVATE KEY-----";
    const FOOTER: &str = "-----END PRIVATE KEY-----";

    let body: String = input
        .replace(HEADER, "")
        .replace(FOOTER, "")
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if body.is_empty() {
        return Ok(String::new());
    }

    let padding = body.chars().rev().take_while(|c| *c == '=').count();
    let data = &body[..body.len() - padding];
    let valid = padding <= 2
        && body.len().is_multiple_of(4)
        && data
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/');
    if !valid {
        bail!("the private key is not valid base64");
    }

    let mut pem = String::from(HEADER);
    for line in body.as_bytes().chunks(64) {
        pem.push('\n');
        // Chunks of an all-ASCII string are valid UTF-8.
        pem.push_str(std::str::from_utf8(line)?);
    }
    pem.push('\n');
    pem.push_str(FOOTER);
    Ok(pem)
}

#[cfg(test)]
mod tests {
    use super::*;

    const BODY: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgo5AkiqR1CJLN3cLaIMbqLE7bhl1x/NwvPbaLqq401y2hRANCAARM72Dv89xCZfU7gfukn2kcv1liv11bnBjMiWdrEAj+fmd5TBPHG0Px+b2iF6FFj6t5e/grejelYiPTiAitnBnv";

    #[test]
    fn bare_base64_becomes_pem_with_64_column_lines() {
        let pem = private_key_pem(BODY).unwrap();
        let lines: Vec<&str> = pem.lines().collect();
        assert_eq!(lines.first(), Some(&"-----BEGIN PRIVATE KEY-----"));
        assert_eq!(lines.last(), Some(&"-----END PRIVATE KEY-----"));
        assert!(
            lines[1..lines.len() - 1]
                .iter()
                .all(|line| line.len() <= 64)
        );
        assert_eq!(lines[1..lines.len() - 1].concat(), BODY);
    }

    #[test]
    fn pem_and_pasted_single_line_pem_normalise_to_the_same_key() {
        let pem = private_key_pem(BODY).unwrap();
        assert_eq!(private_key_pem(&pem).unwrap(), pem);
        // A text field drops newlines from a pasted PEM.
        assert_eq!(private_key_pem(&pem.replace('\n', "")).unwrap(), pem);
        assert_eq!(private_key_pem(&format!("  {BODY}\n")).unwrap(), pem);
    }

    #[test]
    fn empty_input_means_no_key() {
        assert_eq!(private_key_pem("").unwrap(), "");
        assert_eq!(private_key_pem("  \n").unwrap(), "");
    }

    #[test]
    fn invalid_input_is_rejected() {
        for bad in [
            "not a key!",
            "abc",
            "ab=c",
            "a===",
            "-----BEGIN PRIVATE KEY-----@@@@",
        ] {
            assert!(private_key_pem(bad).is_err(), "{bad:?}");
        }
    }
}
