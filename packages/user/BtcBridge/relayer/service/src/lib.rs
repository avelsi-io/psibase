//! Node-local public relayer and coordinator for the Bitcoin bridge.
//!
//! Relays Bitcoin headers to `btcrelay`, proves deposits to `btcbridge`,
//! drives withdrawal batches through signing, broadcasts them and proves their
//! confirmation. It holds no custody secrets: anyone may run it, and its only
//! key is the x-keys key of the psibase account that pays for its transactions.
pub mod bitcoin;
pub mod source;

#[psibase::service(name = "x-btcrelay")]
#[allow(non_snake_case)]
mod service {
    use crate::bitcoin;
    use crate::source::{self, Kind, Source};
    use local_agent::{self as agent, field, list, num, store, sub, text, Limits, Request, Run, Step, Stop, SUBJECTIVE};
    use psibase::services::{x_http, x_timer};
    use psibase::*;
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};

    fn check(cond: bool, message: &str) {
        if !cond {
            abort_message(message);
        }
    }

    const BRIDGE: &str = "btcbridge";
    const RELAY: &str = "btcrelay";
    const LIMITS: Limits = Limits {
        fetches: 250,
        pushes: 24,
    };
    /// Headers relayed per run; the next run continues. Esplora needs two to
    /// five requests per header, Bitcoin Core two per 32.
    fn max_headers(kind: &Kind) -> u64 {
        match kind {
            Kind::Core => 512,
            Kind::Esplora => 32,
        }
    }
    /// Public Esplora servers rate-limit
    fn default_interval(kind: &Kind) -> u32 {
        match kind {
            Kind::Core => 10,
            Kind::Esplora => 60,
        }
    }
    /// Bitcoin block timestamps may run up to two hours ahead of real time
    const TIME_SLACK: u64 = 2 * 60 * 60;

    #[derive(Clone, Debug, Serialize, Deserialize)]
    struct Config {
        enabled: bool,
        interval_secs: u32,
        source: Option<Source>,
        account: Option<AccountNumber>,
        pubkey: Option<String>,
        page_size: u32,
    }
    impl Default for Config {
        fn default() -> Self {
            Config {
                enabled: false,
                interval_secs: default_interval(&Kind::Core),
                source: None,
                account: None,
                pubkey: None,
                page_size: 20,
            }
        }
    }

    /// Progress through the deposit addresses. Updated mid-run; `drive` reads
    /// it as of the run's start (`before`) when `run` is the current run.
    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    struct Scan {
        after: u32,
        sweep_started: u64,
        /// Counts full sweeps. A deposit's `proven/` marker holds the last
        /// sweep that listed it, and goes when a sweep does not: its outputs
        /// were spent.
        #[serde(default)]
        sweep: u64,
        run: i64,
        before: Option<Box<Scan>>,
    }

    /// What the watch-only wallet already holds (Bitcoin Core sources)
    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    struct Wallet {
        source: String,
        imported_below: u32,
        /// Start of the last full sweep of the addresses: every address
        /// registered since was registered after this time
        safe_since: Option<u64>,
    }

    #[derive(Clone, Debug, Default, Serialize, Deserialize)]
    struct Progress {
        checked: u64,
        network: String,
        btc_height: u64,
        relay_height: u64,
        checkpoint_height: u64,
        required: u64,
        scan_after: u32,
        queued: usize,
        active_batches: Vec<u32>,
    }

    fn config() -> Config {
        sub(|| { store::get::<Config>(SUBJECTIVE, "config").unwrap_or_default() })
    }
    fn save_config(c: &Config) {
        sub(|| { store::put(SUBJECTIVE, "config", c) })
    }
    fn get<T: serde::de::DeserializeOwned + Default>(key: &str) -> T {
        sub(|| { store::get::<T>(SUBJECTIVE, key).unwrap_or_default() })
    }
    fn put<T: Serialize>(key: &str, value: &T) {
        sub(|| { store::put(SUBJECTIVE, key, value) })
    }
    fn progress(f: impl Fn(&mut Progress)) {
        let mut p: Progress = get("progress");
        f(&mut p);
        p.checked = agent::wall_now();
        put("progress", &p);
    }

    fn source_id(s: &Source) -> String {
        format!("{:?} {} {}", s.kind, s.url, s.wallet)
    }

    fn action<T: fracpack::Pack>(sender: AccountNumber, service: &str, method: &str, args: T) -> Action {
        Action {
            sender,
            service: service.parse().unwrap(),
            method: MethodNumber::from(method),
            rawData: args.packed().into(),
        }
    }

    #[derive(psibase::Pack)]
    #[fracpack(fracpack_mod = "psibase::fracpack")]
    struct SignetBlock {
        header: String,
        coinbase: String,
        branch: Vec<String>,
    }

    struct Ctx<'a> {
        run: &'a mut Run,
        src: Source,
        account: AccountNumber,
        /// Failures that do not stop the rest of the run
        errors: Vec<String>,
    }

    impl Ctx<'_> {
        fn node(&mut self, target: String) -> Step<Value> {
            let what = format!("{BRIDGE}{}", target.split('?').next().unwrap_or(""));
            Ok(self.run.http(Request::node_get(BRIDGE, target))?.json(&what)?)
        }
        fn snapshot(&mut self) -> Step<Value> {
            self.node("/snapshot".into())
        }
        /// Pushes one action from the relayer account; `detail` goes to the activity log
        fn call<T: fracpack::Pack>(&mut self, service: &str, method: &str, args: T, detail: String) -> Step<Result<(), String>> {
            let a = action(self.account, service, method, args);
            self.run.push(vec![a], &format!("{service}.{method} {detail}"))
        }
        fn must<T: fracpack::Pack>(&mut self, service: &str, method: &str, args: T, detail: String) -> Step<()> {
            self.call(service, method, args, detail)?
                .map_err(|e| format!("{service}.{method}: {e}").into())
        }
    }

    // ------------------------------------------------------------ headers

    fn relay_headers(cx: &mut Ctx) -> Step<()> {
        let state = cx.snapshot()?;
        let relay = &state["relay"];
        if relay.is_null() {
            return Err("btcrelay is not initialized".into());
        }
        let height = cx.src.tip_height(cx.run)?;
        let relay_height = num(relay, "height")?;
        let checkpoint_height = num(relay, "checkpoint_height")?;
        let network = text(relay, "network")?.to_string();
        progress(|p| {
            p.network = network.clone();
            p.btc_height = height;
            p.relay_height = relay_height;
            p.checkpoint_height = checkpoint_height;
            p.required = relay["required"].as_u64().unwrap_or(0);
        });
        if height < checkpoint_height {
            return Err(format!(
                "The Bitcoin source is at block {height}, before the relay's checkpoint {checkpoint_height}; is it still syncing?"
            )
            .into());
        }
        let mut common = height.min(relay_height);
        loop {
            let row = cx.node(format!("/header?height={common}"))?;
            let ours = cx.src.block_hash(cx.run, common)?;
            if row["id"].as_str() == Some(ours.as_str()) {
                break;
            }
            if common <= checkpoint_height {
                return Err("Fork crosses checkpoint".into());
            }
            common -= 1;
        }
        let end = height.min(common + max_headers(&cx.src.kind)) + 1;
        if network == "signet" {
            // A signet header is accepted only with its block-signature proof
            // (BIP 325): the raw coinbase and its Merkle branch. 16 per action.
            let mut start = common + 1;
            while start < end {
                let stop = end.min(start + 16);
                let blocks: Vec<SignetBlock> = cx
                    .src
                    .signet_blocks(cx.run, start, stop)?
                    .into_iter()
                    .map(|b| SignetBlock { header: b.header, coinbase: b.coinbase, branch: b.branch })
                    .collect();
                cx.must(RELAY, "signetHeaders", (blocks,), format!("{start}..={}", stop - 1))?;
                start = stop;
            }
        } else {
            let mut start = common + 1;
            while start < end {
                let stop = end.min(start + 32);
                let headers = cx.src.headers(cx.run, start, stop)?;
                cx.must(RELAY, "headers", (headers,), format!("{start}..={}", stop - 1))?;
                start = stop;
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------ deposits

    fn prove_deposit(cx: &mut Ctx, txid: &str, sweep: u64) -> Step<()> {
        let proven_key = format!("proven/{txid}");
        if let Some(seen) = get::<Option<u64>>(&proven_key) {
            if seen != sweep {
                put(&proven_key, &sweep);
            }
            return Ok(());
        }
        if !cx.node(format!("/explorer/transaction?txid={txid}"))?.is_null() {
            put(&proven_key, &sweep);
            return Ok(());
        }
        let p = cx.src.proof(cx.run, txid)?;
        let mut settled = true;
        for (vout, (_, script)) in bitcoin::outputs(&p.raw)?.into_iter().enumerate() {
            if !bitcoin::is_p2wsh(&script) {
                continue;
            }
            if cx.node(format!("/deposit-address?script={script}"))?.is_null() {
                continue;
            }
            if !cx.node(format!("/outpoint?txid={txid}&vout={vout}"))?.is_null() {
                continue;
            }
            let args = (p.raw.clone(), p.block.clone(), p.siblings.clone(), p.position, vout as u32);
            match cx.call(BRIDGE, "deposit", args, format!("{txid}:{vout}"))? {
                Ok(()) => {}
                Err(e) if e.contains("already processed") => {}
                Err(e) => {
                    settled = false;
                    cx.errors.push(format!("deposit {txid}:{vout}: {e}"));
                }
            }
        }
        if settled {
            put(&proven_key, &sweep);
        }
        Ok(())
    }

    fn scan_deposits(cx: &mut Ctx, page_size: u32) -> Step<()> {
        let id = cx.run.id();
        let stored: Scan = get("scan");
        let scan = match (&stored.before, stored.run == id) {
            (Some(before), true) => (**before).clone(),
            _ => stored,
        };
        let page = cx.node(format!("/addresses?limit={page_size}&after={}", scan.after))?;
        let mut indexes = Vec::new();
        let mut addresses = Vec::new();
        for a in list(&page, "addresses")? {
            indexes.push(num(a, "index")? as u32);
            addresses.push(text(a, "address")?.to_string());
        }
        if !addresses.is_empty() {
            let state = cx.snapshot()?;
            let relay = field(&state, "relay")?;
            let required = num(relay, "required")?;
            if cx.src.kind == Kind::Core {
                let mut wallet: Wallet = get("wallet");
                let fresh: Vec<String> = indexes
                    .iter()
                    .zip(&addresses)
                    .filter(|(i, _)| **i >= wallet.imported_below)
                    .map(|(_, a)| format!("addr({a})"))
                    .collect();
                if !fresh.is_empty() {
                    let since = match wallet.safe_since {
                        Some(t) => t,
                        None => {
                            let checkpoint = text(relay, "checkpoint")?.to_string();
                            cx.src.block_time(cx.run, &checkpoint)?
                        }
                    };
                    cx.src.watch(cx.run, &fresh, since.saturating_sub(TIME_SLACK))?;
                    wallet.imported_below = indexes.iter().max().unwrap() + 1;
                    put("wallet", &wallet);
                }
            }
            let tip = cx.src.tip_height(cx.run)?;
            for txid in cx.src.deposits(cx.run, &addresses, required, tip)? {
                prove_deposit(cx, &txid, scan.sweep)?;
            }
        }
        let now = agent::wall_now();
        let mut next = Scan {
            after: page["next"].as_u64().unwrap_or(0) as u32,
            sweep_started: if scan.after == 0 { now } else { scan.sweep_started },
            sweep: scan.sweep,
            run: id,
            before: Some(Box::new(scan.clone())),
        };
        if page["next"].is_null() {
            sub(|| {
                for key in store::keys(SUBJECTIVE, "proven/") {
                    if store::get::<u64>(SUBJECTIVE, &key).is_none_or(|seen| seen < scan.sweep) {
                        store::remove(SUBJECTIVE, &key);
                    }
                }
            });
            next.sweep += 1;
            // A full sweep finished: addresses not yet imported were registered after it began
            let mut wallet: Wallet = get("wallet");
            wallet.safe_since = Some(next.sweep_started);
            put("wallet", &wallet);
            next.sweep_started = now;
        }
        progress(|p| p.scan_after = next.after);
        put("scan", &next);
        Ok(())
    }

    // ------------------------------------------------------------ batches

    fn has(rows: &Value, pred: impl Fn(&Value) -> bool) -> bool {
        rows.as_array().is_some_and(|r| r.iter().any(pred))
    }
    fn rows<'a>(rows: &'a Value, pred: impl Fn(&Value) -> bool + 'a) -> impl Iterator<Item = &'a Value> + 'a {
        rows.as_array().into_iter().flatten().filter(move |r| pred(r))
    }

    /// For Bitcoin Core: make the wallet track a revision's transaction, so it
    /// can be found without a transaction index once mined
    fn watch_revision(cx: &mut Ctx, plan: &Value, created: u64) -> Step<()> {
        if cx.src.kind != Kind::Core {
            return Ok(());
        }
        let txid = text(plan, "txid")?;
        let key = format!("watched/{txid}");
        if get::<bool>(&key) {
            return Ok(());
        }
        let scripts: Vec<String> = bitcoin::outputs(text(plan, "unsigned")?)?
            .into_iter()
            .map(|(_, s)| format!("raw({s})"))
            .collect();
        cx.src.watch(cx.run, &scripts, created.saturating_sub(TIME_SLACK))?;
        put(&key, &true);
        Ok(())
    }

    fn complete(cx: &mut Ctx, txid: &str) -> Step<()> {
        let p = cx.src.proof(cx.run, txid)?;
        cx.must(BRIDGE, "complete", (p.raw, p.block, p.siblings, p.position), txid.to_string())
    }

    fn drive_batch(cx: &mut Ctx, state: &Value, b: &Value, required: u64, tip: u64) -> Step<()> {
        let id = num(b, "id")?;
        let current = num(b, "current_revision")?;
        let revisions: Vec<Value> = rows(&state["revisions"], |r| r["batch"].as_u64() == Some(id)).cloned().collect();
        let mut plans = Vec::new();
        for r in &revisions {
            let plan: Value = serde_json::from_str(text(r, "plan")?).map_err(|e| format!("revision plan: {e}"))?;
            watch_revision(cx, &plan, r["created"].as_u64().unwrap_or(0))?;
            plans.push(plan);
        }
        let current_plan = revisions
            .iter()
            .zip(&plans)
            .find(|(r, _)| r["revision"].as_u64() == Some(current))
            .map(|(_, p)| p.clone())
            .ok_or_else(|| format!("batch {id}: current revision missing"))?;
        // An earlier revision may already have been mined. Do not request or
        // broadcast a conflicting replacement while waiting for its confirmed
        // completion proof.
        for plan in &plans {
            let txid = text(plan, "txid")?;
            if let Some(conf) = cx.src.confirmations(cx.run, txid, tip)? {
                if conf > 0 {
                    if conf >= required {
                        complete(cx, txid)?;
                    }
                    return Ok(());
                }
            }
        }
        let inputs = list(&current_plan, "inputs")?.len();
        for signer in 0..3u64 {
            let same = |r: &Value| {
                r["batch"].as_u64() == Some(id) && r["revision"].as_u64() == Some(current) && r["signer"].as_u64() == Some(signer)
            };
            if has(&state["signatures"], same) {
                continue;
            }
            let links: Vec<&Value> = rows(&state["signing_links"], same).collect();
            if links.len() < inputs {
                cx.must(BRIDGE, "requestSigs", (id as u32, current as u32, signer as u8, 16u32), format!("batch {id} revision {current} signer {signer}"))?;
            } else if links.iter().all(|l| {
                has(&state["hash_requests"], |r| {
                    r["id"] == l["request"] && r["signature"].as_str().is_some_and(|s| !s.is_empty())
                })
            }) {
                cx.must(BRIDGE, "gather", (id as u32, current as u32, signer as u8), format!("batch {id} revision {current} signer {signer}"))?;
            }
        }
        for (r, plan) in revisions.iter().zip(&plans) {
            let raw = r["raw"].as_str().unwrap_or("");
            if r["revision"].as_u64() == Some(current) && !raw.is_empty() {
                if let Err(e) = cx.src.broadcast(cx.run, raw)? {
                    if !bitcoin::benign_broadcast_error(&e) {
                        return Err(format!("broadcast of batch {id}: {e}").into());
                    }
                }
                let key = format!("broadcast/{}", text(plan, "txid")?);
                if !get::<bool>(&key) {
                    put(&key, &true);
                    agent::note(format!("broadcast batch {id} revision {current}: {}", text(plan, "txid")?));
                }
            }
            let txid = text(plan, "txid")?;
            if cx.src.confirmations(cx.run, txid, tip)?.unwrap_or(0) >= required {
                return complete(cx, txid);
            }
        }
        Ok(())
    }

    fn drive_batches(cx: &mut Ctx) -> Step<()> {
        let mut state = cx.snapshot()?;
        let policy = field(&state, "policy")?.clone();
        if policy.is_null() {
            return Err("btcbridge is not initialized".into());
        }
        let queued: Vec<&Value> = rows(&state["requests"], |r| r["status"].as_u64() == Some(0)).collect();
        let now = num(&state, "now")?;
        let oldest = queued.iter().filter_map(|r| r["created"].as_u64()).min();
        let due = !queued.is_empty()
            && (queued.len() as u64 >= num(&policy, "batch_size")?
                || oldest.is_some_and(|o| now >= o + num(&policy, "batch_seconds").unwrap_or(0)));
        progress(|p| p.queued = queued.len());
        // A request waiting for the reserve (status 5) rejoins the queue inside
        // makeBatch, so someone has to call it once the available custody
        // outputs could pay such a request.
        let free: u64 = rows(&state["utxos"], |u| u["status"].as_u64() == Some(0))
            .filter_map(|u| u["value"].as_u64())
            .sum();
        let dust = policy["dust"].as_u64().unwrap_or(0);
        let retry = rows(&state["requests"], |r| r["status"].as_u64() == Some(5))
            .any(|r| r["amount"].as_u64().unwrap_or(u64::MAX).saturating_add(dust) < free);
        if due || retry {
            match cx.call(BRIDGE, "makeBatch", (), String::new())? {
                Ok(()) => {}
                Err(e) if !due && (e.contains("No pending withdrawals") || e.contains("not due")) => {}
                Err(e) => return Err(format!("btcbridge.makeBatch: {e}").into()),
            }
            state = cx.snapshot()?;
        }
        let required = num(field(&state, "relay")?, "required")?;
        let tip = cx.src.tip_height(cx.run)?;
        let active: Vec<Value> = rows(&state["batches"], |b| b["status"].as_u64() == Some(0)).cloned().collect();
        let active_ids: Vec<u64> = active.iter().filter_map(|b| b["id"].as_u64()).collect();
        progress(|p| p.active_batches = active_ids.iter().map(|i| *i as u32).collect());
        // The markers of finished batches are no longer needed
        let mut live = Vec::new();
        for r in rows(&state["revisions"], |r| r["batch"].as_u64().is_some_and(|b| active_ids.contains(&b))) {
            let plan: Value = serde_json::from_str(text(r, "plan")?).map_err(|e| format!("revision plan: {e}"))?;
            live.push(text(&plan, "txid")?.to_string());
        }
        sub(|| {
            for prefix in ["watched/", "broadcast/"] {
                for key in store::keys(SUBJECTIVE, prefix) {
                    if !live.iter().any(|t| key[prefix.len()..] == *t) {
                        store::remove(SUBJECTIVE, &key);
                    }
                }
            }
        });
        for b in &active {
            match drive_batch(cx, &state, b, required, tip) {
                Err(Stop::Fail(e)) => cx.errors.push(e),
                other => other?,
            }
        }
        Ok(())
    }

    fn drive(run: &mut Run) -> Step<()> {
        let c = config();
        let src = c.source.clone().ok_or("Configure a Bitcoin source")?;
        let account = c.account.ok_or("Configure the relayer account")?;
        let wallet: Wallet = get("wallet");
        if src.kind == Kind::Core && wallet.source != source_id(&src) {
            put("wallet", &Wallet { source: source_id(&src), ..Default::default() });
        }
        let mut cx = Ctx { run, src, account, errors: Vec::new() };
        relay_headers(&mut cx)?;
        scan_deposits(&mut cx, c.page_size)?;
        drive_batches(&mut cx)?;
        if cx.errors.is_empty() {
            Ok(())
        } else {
            Err(Stop::Fail(cx.errors.join("; ")))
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
        enabled: Option<bool>,
        interval_secs: Option<u32>,
        page_size: Option<u32>,
        account: Option<AccountNumber>,
    }
    #[derive(Deserialize)]
    struct SourceBody {
        kind: Kind,
        url: String,
        user: Option<String>,
        /// Omitted keeps the stored password, unless the type, scheme, host or
        /// port changes: then the stored user and password are cleared
        password: Option<String>,
        wallet: Option<String>,
    }

    fn status_json() -> Value {
        let c = config();
        let source = c.source.as_ref().map(|s| {
            json!({"kind": s.kind, "url": s.url, "user": s.user, "password_set": !s.password.is_empty(), "wallet": s.wallet})
        });
        json!({
            "config": {
                "enabled": c.enabled, "interval_secs": c.interval_secs, "page_size": c.page_size,
                "account": c.account, "pubkey": c.pubkey, "source": source,
            },
            "agent": agent::status(),
            "progress": get::<Progress>("progress"),
            "wallet": get::<Wallet>("wallet"),
        })
    }

    fn api(req: &HttpRequest, path: &str) -> Result<HttpReply, HttpReply> {
        let bad = |m: &str| agent::error_reply(400, m);
        match (req.method.as_str(), path) {
            ("GET", "/api/status") => Ok(agent::json_reply(200, &status_json())),
            ("POST", "/api/config") => {
                let body: ConfigBody = agent::parse_body(req)?;
                let mut c = config();
                if let Some(i) = body.interval_secs {
                    if !(1..=3600).contains(&i) {
                        return Err(bad("interval must be 1..3600 seconds"));
                    }
                    c.interval_secs = i;
                }
                if let Some(n) = body.page_size {
                    if !(1..=200).contains(&n) {
                        return Err(bad("page size must be 1..200"));
                    }
                    c.page_size = n;
                }
                if let Some(a) = body.account {
                    if c.account != Some(a) {
                        c.account = Some(a);
                    }
                }
                if let Some(e) = body.enabled {
                    if e && (c.source.is_none() || c.account.is_none()) {
                        return Err(agent::error_reply(409, "Configure the Bitcoin source and relayer account first"));
                    }
                    c.enabled = e;
                }
                save_config(&c);
                agent::set_session_hook(c.enabled);
                if c.enabled {
                    agent::start_soon();
                } else {
                    agent::stop();
                }
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/source") => {
                let body: SourceBody = agent::parse_body(req)?;
                source::validate_url(&body.url).map_err(|e| bad(&e))?;
                let mut c = config();
                let old = c.source.take();
                if old.as_ref().is_none_or(|s| s.kind != body.kind) {
                    c.interval_secs = default_interval(&body.kind);
                }
                let wallet = body.wallet.unwrap_or_else(|| "btcbridge".into());
                if body.kind == Kind::Core && (wallet.is_empty() || !wallet.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')) {
                    return Err(bad("wallet name may contain letters, digits, - and _"));
                }
                // Stored credentials are only ever sent to the server they were entered for
                let had_password = old.as_ref().is_some_and(|o| !o.password.is_empty());
                let kept = old.filter(|o| o.kind == body.kind && source::same_server(&o.url, &body.url));
                if had_password && kept.is_none() && body.password.is_none() {
                    agent::note("Bitcoin source changed: the stored RPC credentials were cleared".into());
                }
                let (user, password) = match kept {
                    Some(k) => (body.user.unwrap_or(k.user), body.password.unwrap_or(k.password)),
                    None => (body.user.unwrap_or_default(), body.password.unwrap_or_default()),
                };
                c.source = Some(Source {
                    kind: body.kind,
                    url: body.url.trim_end_matches('/').to_string(),
                    user,
                    password,
                    wallet,
                });
                save_config(&c);
                if c.enabled {
                    agent::start_soon();
                }
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/key") => {
                let mut c = config();
                if c.pubkey.is_some() {
                    return Err(agent::error_reply(409, "The relayer already has a key"));
                }
                c.pubkey = Some(agent::new_key());
                save_config(&c);
                agent::note("relayer account key created".into());
                Ok(agent::json_reply(200, &status_json()))
            }
            ("POST", "/api/claim") => {
                let c = config();
                let (Some(account), Some(key)) = (c.account, c.pubkey) else {
                    return Err(agent::error_reply(409, "Set the account and create a key first"));
                };
                let actions = agent::claim_actions(account, &key).map_err(|e| agent::error_reply(500, &e))?;
                agent::push_detached(actions, format!("{account}: set account key"))
                    .map_err(|e| agent::error_reply(500, &e))?;
                Ok(agent::json_reply(202, &status_json()))
            }
            _ => Err(agent::error_reply(404, "Not found")),
        }
    }

    #[action]
    #[allow(unused_variables)]
    fn serveSys(request: HttpRequest, socket: Option<i32>, user: Option<AccountNumber>) -> Option<HttpReply> {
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
