//! Node-local signing provider for `signhash`.
//!
//! Hosts provider identities on this node. Each has a custody seed that never
//! leaves this service's subjective database, and an x-keys key that signs
//! the provider account's `publishKey` and `publishSig` transactions. Work is
//! taken only from requests this node's consensus reports as irreversible.
pub mod work;

#[psibase::service(name = "x-signhash")]
#[allow(non_snake_case)]
mod service {
    use crate::work::{self, JournalEntry};
    use local_agent::{self as agent, store, sub, Limits, Request, Run, Step, Stop, SUBJECTIVE};
    use psibase::services::{x_http, x_timer};
    use psibase::*;
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};

    fn check(cond: bool, message: &str) {
        if !cond {
            abort_message(message);
        }
    }

    const SIGNHASH: &str = "signhash";
    const LIMITS: Limits = Limits {
        fetches: 64,
        pushes: 16,
    };
    /// Items per publication transaction
    const BATCH: usize = 16;
    const RECENT: usize = 50;

    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct Config {
        enabled: bool,
        interval_secs: u32,
    }
    impl Default for Config {
        fn default() -> Self {
            Config {
                enabled: false,
                interval_secs: 3,
            }
        }
    }

    /// A provider identity hosted on this node. `seed` is the custody secret.
    /// `deployment` is set once: the custody key serves one signing deployment.
    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct Provider {
        account: AccountNumber,
        seed: String,
        pubkey: String,
        deployment: Option<String>,
        enabled: bool,
        created: u64,
    }

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    struct ProviderStatus {
        checked: u64,
        chain_deployment: Option<String>,
        block_num: u64,
        commit_num: u64,
        waiting_keys: Vec<u32>,
        waiting_requests: Vec<u64>,
        ready_keys: Vec<u32>,
        ready_requests: Vec<u64>,
        published_keys: Vec<u32>,
        signed_requests: Vec<u64>,
        last_error: Option<String>,
    }

    fn config() -> Config {
        sub(|| { store::get::<Config>(SUBJECTIVE, "config").unwrap_or_default() })
    }
    fn providers() -> Vec<Provider> {
        sub(|| {
            store::keys(SUBJECTIVE, "provider/")
                .iter()
                .filter_map(|k| store::get::<Provider>(SUBJECTIVE, k))
                .collect::<Vec<_>>()
        })
    }
    fn provider_key(account: AccountNumber) -> String {
        format!("provider/{account}")
    }
    fn status_key(account: AccountNumber) -> String {
        format!("pstatus/{account}")
    }
    /// Request ids are per deployment
    fn journal_key(deployment: &str, account: AccountNumber, request: u64) -> String {
        format!("journal/{deployment}/{account}/{request:020}")
    }
    /// Where entries were kept before the key included the deployment. A
    /// provider's deployment can no longer change, so they are its own.
    fn legacy_journal_key(account: AccountNumber, request: u64) -> String {
        format!("journal/{account}/{request:020}")
    }
    fn update_status(account: AccountNumber, f: impl Fn(&mut ProviderStatus)) {
        let key = status_key(account);
        sub(|| {
            let mut s = store::get::<ProviderStatus>(SUBJECTIVE, &key).unwrap_or_default();
            f(&mut s);
            store::put(SUBJECTIVE, &key, &s);
        })
    }
    fn remember<T: Clone + PartialEq>(list: &mut Vec<T>, items: &[T]) {
        for item in items {
            if !list.contains(item) {
                list.push(item.clone());
            }
        }
        if list.len() > RECENT {
            list.drain(..list.len() - RECENT);
        }
    }

    fn action<T: fracpack::Pack>(sender: AccountNumber, method: &str, args: T) -> Action {
        Action {
            sender,
            service: SIGNHASH.parse().unwrap(),
            method: MethodNumber::from(method),
            rawData: args.packed().into(),
        }
    }

    fn provider_step(run: &mut Run, p: &Provider) -> Step<()> {
        let snapshot: Value = run
            .http(Request::node_get(
                SIGNHASH,
                format!("/snapshot?provider={}", p.account),
            ))?
            .json("signhash snapshot")?;
        let chain = work::deployment(&snapshot).map(String::from);
        update_status(p.account, |s| {
            s.checked = agent::wall_now();
            s.chain_deployment = chain.clone();
        });
        if !p.enabled {
            return Ok(());
        }
        let pinned = p
            .deployment
            .as_deref()
            .ok_or("enabled without a pinned deployment")?;
        let account = p.account;
        let w = work::plan(
            &snapshot,
            &account.to_string(),
            &p.seed,
            pinned,
            agent::wall_now(),
            BATCH,
            |id| {
                sub(|| {
                    store::get::<JournalEntry>(SUBJECTIVE, &journal_key(pinned, account, id))
                        .or_else(|| store::get(SUBJECTIVE, &legacy_journal_key(account, id)))
                })
            },
        )?;
        let ready_keys: Vec<u32> = w.keys.iter().map(|k| k.0).collect();
        let ready_requests: Vec<u64> = w.signatures.iter().map(|s| s.0).collect();
        update_status(account, |s| {
            s.block_num = w.block_num;
            s.commit_num = w.commit_num;
            s.waiting_keys = w.waiting_keys.clone();
            s.waiting_requests = w.waiting_requests.clone();
            s.ready_keys = ready_keys.clone();
            s.ready_requests = ready_requests.clone();
        });
        if w.keys.is_empty() && w.signatures.is_empty() {
            return Ok(());
        }
        // The journal is committed before any signature can be published
        sub(|| {
            for entry in &w.journal {
                store::put(SUBJECTIVE, &journal_key(pinned, account, entry.id), entry);
            }
        });
        let mut actions = Vec::new();
        for (id, root) in &w.keys {
            actions.push(action(account, "publishKey", (*id, root.clone())));
        }
        for (id, signature) in &w.signatures {
            actions.push(action(account, "publishSig", (*id, signature.clone())));
        }
        update_status(account, |s| {
            remember(&mut s.published_keys, &ready_keys);
            remember(&mut s.signed_requests, &ready_requests);
        });
        let label = format!(
            "{account}: published keys {ready_keys:?}, signatures for requests {ready_requests:?}"
        );
        run.push(actions, &label)?
            .map_err(|e| format!("publication failed: {e}").into())
    }

    fn drive(run: &mut Run) -> Step<()> {
        let mut errors = Vec::new();
        for p in providers() {
            match provider_step(run, &p) {
                Ok(()) => update_status(p.account, |s| s.last_error = None),
                Err(Stop::Fail(e)) => {
                    update_status(p.account, |s| s.last_error = Some(e.clone()));
                    errors.push(format!("{}: {e}", p.account));
                }
                Err(other) => return Err(other),
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(Stop::Fail(errors.join("; ")))
        }
    }

    #[action]
    fn tick(id: u64) {
        check(get_sender() == x_timer::SERVICE, "Wrong sender");
        let c = config();
        agent::tick(id, c.enabled, c.interval_secs, LIMITS, drive);
    }

    #[action]
    fn onReply(socket: i32, reply: HttpReply) {
        check(get_sender() == x_http::SERVICE, "Wrong sender");
        agent::on_reply(socket, Some(reply), LIMITS, drive);
    }

    #[action]
    fn onError(socket: i32) {
        check(get_sender() == x_http::SERVICE, "Wrong sender");
        agent::on_reply(socket, None, LIMITS, drive);
    }

    #[action]
    fn onSession() {
        check(get_sender() == x_http::SERVICE, "Wrong sender");
        agent::on_session(config().enabled);
    }

    // ------------------------------------------------------------ admin API

    #[derive(Deserialize)]
    struct ConfigBody {
        enabled: bool,
        interval_secs: Option<u32>,
    }
    #[derive(Deserialize)]
    struct AccountBody {
        account: AccountNumber,
    }
    #[derive(Deserialize)]
    struct PinBody {
        account: AccountNumber,
        deployment: String,
    }
    #[derive(Deserialize)]
    struct EnableBody {
        account: AccountNumber,
        enabled: bool,
    }

    fn status_json() -> Value {
        let c = config();
        let list: Vec<Value> = providers()
            .into_iter()
            .map(|p| {
                let s: ProviderStatus = sub(|| {
                    store::get(SUBJECTIVE, &status_key(p.account)).unwrap_or_default()
                });
                json!({
                    "account": p.account, "pubkey": p.pubkey, "deployment": p.deployment,
                    "enabled": p.enabled, "created": p.created, "status": s,
                })
            })
            .collect();
        json!({
            "config": c,
            "agent": agent::status(),
            "providers": list,
            "independent": list.len() <= 1,
        })
    }

    fn find(account: AccountNumber) -> Result<Provider, HttpReply> {
        sub(|| { store::get::<Provider>(SUBJECTIVE, &provider_key(account)) })
            .ok_or_else(|| agent::error_reply(404, "Unknown provider"))
    }
    fn save(p: &Provider) {
        sub(|| { store::put(SUBJECTIVE, &provider_key(p.account), p) })
    }

    fn api(req: &HttpRequest, path: &str) -> Result<HttpReply, HttpReply> {
        match (req.method.as_str(), path) {
            ("GET", "/api/status") => Ok(agent::json_reply(200, &status_json())),
            ("POST", "/api/config") => {
                let body: ConfigBody = agent::parse_body(req)?;
                let mut c = config();
                c.enabled = body.enabled;
                if let Some(i) = body.interval_secs {
                    if !(1..=3600).contains(&i) {
                        return Err(agent::error_reply(400, "interval must be 1..3600 seconds"));
                    }
                    c.interval_secs = i;
                }
                sub(|| { store::put(SUBJECTIVE, "config", &c) });
                agent::set_session_hook(c.enabled);
                if c.enabled {
                    agent::start_soon();
                } else {
                    agent::stop();
                }
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/providers") => {
                let body: AccountBody = agent::parse_body(req)?;
                if find(body.account).is_ok() {
                    return Err(agent::error_reply(409, "Provider already exists"));
                }
                let p = Provider {
                    account: body.account,
                    seed: hex::encode(random_bytes(32)),
                    pubkey: agent::new_key(),
                    deployment: None,
                    enabled: false,
                    created: agent::wall_now(),
                };
                save(&p);
                agent::note(format!("{}: custody seed and account key created", p.account));
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/providers/pin") => {
                let body: PinBody = agent::parse_body(req)?;
                let deployment = body.deployment.to_lowercase();
                if deployment.len() != 64 || !deployment.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(agent::error_reply(400, "deployment must be 32-byte hex"));
                }
                let mut p = find(body.account)?;
                if let Some(pinned) = &p.deployment {
                    return Err(agent::error_reply(
                        409,
                        &format!("{} is pinned to deployment {pinned} for good; a new deployment needs a new provider with a new custody key", p.account),
                    ));
                }
                p.deployment = Some(deployment.clone());
                save(&p);
                agent::note(format!("{}: pinned deployment {deployment}", p.account));
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/providers/enable") => {
                let body: EnableBody = agent::parse_body(req)?;
                let mut p = find(body.account)?;
                if body.enabled && p.deployment.is_none() {
                    return Err(agent::error_reply(409, "Pin a deployment first"));
                }
                p.enabled = body.enabled;
                save(&p);
                agent::note(format!(
                    "{}: {}",
                    p.account,
                    if p.enabled { "enabled" } else { "disabled" }
                ));
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/providers/claim") => {
                let body: AccountBody = agent::parse_body(req)?;
                let p = find(body.account)?;
                let actions = agent::claim_actions(p.account, &p.pubkey)
                    .map_err(|e| agent::error_reply(500, &e))?;
                agent::push_detached(actions, format!("{}: set account key", p.account))
                    .map_err(|e| agent::error_reply(500, &e))?;
                Ok(agent::json_reply(202, &status_json()))
            }
            _ => Err(agent::error_reply(404, "Not found")),
        }
    }

    #[action]
    #[allow(unused_variables)]
    fn serveSys(
        request: HttpRequest,
        socket: Option<i32>,
        user: Option<AccountNumber>,
    ) -> Option<HttpReply> {
        check(get_sender() == x_http::SERVICE, "Wrong sender");
        let path = request.path().into_owned();
        if !path.starts_with("/api/") {
            return None;
        }
        if let Some(reply) = agent::check_admin(&request, socket) {
            return Some(reply);
        }
        Some(api(&request, &path).unwrap_or_else(|e| e))
    }
}
