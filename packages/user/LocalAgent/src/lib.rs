//! Machinery shared by node-local services that poll HTTP sources and push
//! transactions to their own node.
//!
//! A *run* is one pass of the service's `drive` function. Local services cannot
//! block on I/O, so `drive` is re-executed from the start every time an HTTP
//! reply arrives: [Run::http] and [Run::push] return the cached reply of a
//! request made earlier in the same run, or send the request and suspend the
//! run with [Stop::Pending]. Replies from this node's query services are
//! forgotten after every pushed transaction, so `drive` always sees the state
//! its pushes produced; replies from external sources last for the whole run.
//!
//! The service must implement `onReply(socket, reply)` and `onError(socket)`
//! (x-http callbacks), `tick(id)` (x-timer callback) and `onSession()` (x-http
//! session hook), forwarding them to [on_reply], [tick] and [on_session].
use psibase::services::{auth_sig, x_admin, x_http, x_keys, x_timer};
use psibase::fracpack::Pack;
use psibase::*;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Runs `f` in a subjective transaction, again until it commits
pub fn sub<R>(mut f: impl FnMut() -> R) -> R {
    subjective_tx! { f() }
}

pub const SUBJECTIVE: DbId = DbId::Subjective;
pub const SESSION: DbId = DbId::Session;

const RUN: &str = "agent/run";
const TIMER: &str = "agent/timer";
const STATUS: &str = "agent/status";
const CACHE: &str = "agent/cache/";
const DETACHED: &str = "agent/detached/";
const RESCHEDULE: &str = "agent/reschedule";
const KICK: &str = "agent/kick";
const LOG_LIMIT: usize = 40;
const RUN_TIMEOUT_US: i64 = 10 * 60 * 1_000_000;

/// Key/value storage under the service's own prefix, JSON encoded.
/// Every function must be called inside `subjective_tx!`.
pub mod store {
    use super::*;

    fn handle(db: DbId) -> KvHandle {
        KvHandle::new(db, &get_service().to_key(), KvMode::ReadWrite)
    }
    pub fn get<T: DeserializeOwned>(db: DbId, key: &str) -> Option<T> {
        kv_get_bytes(&handle(db), key.as_bytes()).and_then(|v| serde_json::from_slice(&v).ok())
    }
    pub fn put<T: Serialize>(db: DbId, key: &str, value: &T) {
        kv_put_bytes(
            &handle(db),
            key.as_bytes(),
            &serde_json::to_vec(value).unwrap(),
        )
    }
    pub fn remove(db: DbId, key: &str) {
        kv_remove_bytes(&handle(db), key.as_bytes())
    }
    /// Keys that start with `prefix`, in order
    pub fn keys(db: DbId, prefix: &str) -> Vec<String> {
        let h = handle(db);
        let mut result = Vec::new();
        let mut cursor = prefix.as_bytes().to_vec();
        while kv_greater_equal_value_size(&h, &cursor, prefix.len() as u32).is_some() {
            let key = get_key_bytes();
            result.push(String::from_utf8_lossy(&key).into_owned());
            cursor = key;
            cursor.push(0);
        }
        result
    }
    pub fn clear(db: DbId, prefix: &str) {
        for key in keys(db, prefix) {
            remove(db, &key);
        }
    }
}

fn clock(id: u32) -> u64 {
    let mut time = 0u64;
    unsafe { native_raw::clockTimeGet(id, &mut time) };
    time
}
/// Wall-clock seconds since the Unix epoch
pub fn wall_now() -> u64 {
    clock(0) / 1_000_000_000
}
/// The monotonic clock used by x-timer, in microseconds
pub fn mono_now() -> i64 {
    (clock(1) / 1000) as i64
}

pub fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn log(severity: u32, message: String) {
    x_http::Wrapper::call().log(severity, format!("{}: {}", get_service(), message));
}
pub const WARNING: u32 = 3;
pub const NOTICE: u32 = 2;

// ---------------------------------------------------------------- node access

#[derive(Deserialize)]
struct ListenSpec {
    protocol: String,
    path: Option<String>,
    address: Option<String>,
    port: Option<u16>,
}
#[derive(Deserialize)]
struct HostSettings {
    #[serde(default)]
    listen: Vec<ListenSpec>,
}
#[derive(Deserialize)]
struct HostFile {
    host: HostSettings,
}

/// The node's own HTTP listener. Prefers a unix socket; a wildcard TCP address
/// connects over loopback. Reading the host configuration requires the
/// `isPrivileged` flag.
pub fn node_endpoint() -> Result<SocketEndpoint, String> {
    let row: Option<HostConfigRow> = sub(|| {
        let db = KvHandle::new(DbId::NativeSession, &[], KvMode::Read);
        kv_get::<HostConfigRow, _>(&db, &(HOST_CONFIG_TABLE, NATIVE_TABLE_PRIMARY_INDEX))
            .ok()
            .flatten()
    });
    let row = row.ok_or("node host config is not set")?;
    let file: HostFile = serde_json::from_str(&row.config).map_err(|e| e.to_string())?;
    let listen = file.host.listen;
    if let Some(local) = listen.iter().find(|l| l.protocol == "local") {
        return Ok(SocketEndpoint::LocalEndpoint(LocalEndpoint {
            path: local.path.clone().ok_or("local listener has no path")?,
        }));
    }
    let http = listen
        .iter()
        .find(|l| l.protocol == "http")
        .ok_or("node has no unix socket or http listener")?;
    let port = http.port.ok_or("http listener has no port")?;
    let address: std::net::IpAddr = http
        .address
        .as_deref()
        .unwrap_or("0.0.0.0")
        .parse()
        .map_err(|_| "invalid listen address")?;
    Ok(match address {
        std::net::IpAddr::V4(v4) => {
            let v4 = if v4.is_unspecified() {
                std::net::Ipv4Addr::LOCALHOST
            } else {
                v4
            };
            SocketEndpoint::IPV4Endpoint(IPV4Endpoint {
                address: IPV4Address { bytes: v4.octets() },
                port,
            })
        }
        std::net::IpAddr::V6(v6) => {
            let v6 = if v6.is_unspecified() {
                std::net::Ipv6Addr::LOCALHOST
            } else {
                v6
            };
            SocketEndpoint::IPV6Endpoint(IPV6Endpoint {
                address: IPV6Address {
                    bytes: v6.octets(),
                    zone: 0,
                },
                port,
            })
        }
    })
}

/// The node's first configured host, e.g. `psibase.localhost`
pub fn root_host() -> String {
    x_http::Wrapper::call().rootHost(String::new())
}

// ---------------------------------------------------------------- requests

/// An HTTP request. `node` requests go to this node's own listener, and
/// `host` is then the service whose subdomain receives the request.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Request {
    pub node: bool,
    pub tls: bool,
    pub host: String,
    pub method: String,
    pub target: String,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Request {
    pub fn node_get(service: &str, target: impl Into<String>) -> Request {
        Request {
            node: true,
            host: service.into(),
            method: "GET".into(),
            target: target.into(),
            ..Default::default()
        }
    }
}

/// A reply, or status 0 when the request failed without one
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Reply {
    pub status: u16,
    pub body: String,
}

impl Reply {
    pub fn ok(&self, what: &str) -> Result<&str, String> {
        match self.status {
            200..=299 => Ok(&self.body),
            0 => Err(format!("{what}: no reply")),
            s => Err(format!("{what}: HTTP {s}: {}", truncate(&self.body, 300))),
        }
    }
    pub fn json(&self, what: &str) -> Result<Value, String> {
        serde_json::from_str(self.ok(what)?).map_err(|e| format!("{what}: {e}"))
    }
}

pub fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        let mut end = n;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…", &s[..end])
    }
}

fn send(req: &Request) -> Result<i32, String> {
    let endpoint = if req.node {
        Some(node_endpoint()?)
    } else {
        None
    };
    let host = if req.node {
        format!("{}.{}", req.host, root_host())
    } else {
        req.host.clone()
    };
    let mut headers: Vec<HttpHeader> = req
        .headers
        .iter()
        .map(|(n, v)| HttpHeader::new(n, v))
        .collect();
    // x-http does not add Content-Length to outgoing requests
    if req.method != "GET" {
        headers.push(HttpHeader::new(
            "Content-Length",
            &req.body.len().to_string(),
        ));
    }
    let request = HttpRequest {
        host,
        method: req.method.clone(),
        target: req.target.clone(),
        contentType: req.content_type.clone(),
        headers,
        body: req.body.clone().into_bytes().into(),
    };
    Ok(x_http::Wrapper::call().sendRequest(request, req.tls.then_some(TLSInfo {}), endpoint))
}

fn send_push(trx: &SignedTransaction) -> Result<i32, String> {
    let body = trx.packed();
    let request = HttpRequest {
        host: format!("transact.{}", root_host()),
        method: "POST".into(),
        target: "/push_transaction?wait_for=final".into(),
        contentType: "application/octet-stream".into(),
        headers: vec![
            HttpHeader::new("Accept", "application/json"),
            HttpHeader::new("Content-Length", &body.len().to_string()),
        ],
        body: body.into(),
    };
    Ok(x_http::Wrapper::call().sendRequest(request, None, Some(node_endpoint()?)))
}

fn set_callbacks(socket: i32) {
    x_http::Wrapper::call().setCallback(
        socket,
        MethodNumber::from("onReply"),
        MethodNumber::from("onError"),
    );
}

fn push_outcome(reply: Option<&HttpReply>) -> Result<(), String> {
    let reply = reply.ok_or("transact sent no reply")?;
    let body = String::from_utf8_lossy(&reply.body.0);
    if reply.status != 200 {
        return Err(format!(
            "push_transaction: HTTP {}: {}",
            reply.status,
            truncate(&body, 500)
        ));
    }
    let trace: Value = serde_json::from_str(&body).map_err(|e| format!("push_transaction: {e}"))?;
    match trace.get("error") {
        Some(Value::String(e)) if !e.is_empty() => Err(e.clone()),
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------- status

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LogEntry {
    pub time: u64,
    pub text: String,
}

/// What the admin page shows about the loop
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Status {
    pub runs: u64,
    pub last_start: u64,
    pub last_end: u64,
    pub last_ok: u64,
    pub last_error: Option<String>,
    pub error_time: u64,
    pub log: Vec<LogEntry>,
}

pub fn status() -> Status {
    sub(|| { store::get::<Status>(SUBJECTIVE, STATUS).unwrap_or_default() })
}

fn add_log(status: &mut Status, text: String) {
    status.log.push(LogEntry {
        time: wall_now(),
        text,
    });
    if status.log.len() > LOG_LIMIT {
        status.log.drain(..status.log.len() - LOG_LIMIT);
    }
}

/// Adds a line to the activity log shown on the admin page
pub fn note(text: String) {
    sub(|| {
        let mut s = store::get::<Status>(SUBJECTIVE, STATUS).unwrap_or_default();
        add_log(&mut s, text.clone());
        store::put(SUBJECTIVE, STATUS, &s);
    })
}

// ---------------------------------------------------------------- runs

#[derive(Clone, Copy)]
pub struct Limits {
    pub fetches: u32,
    pub pushes: u32,
}

/// Why `drive` stopped before finishing
#[derive(Debug)]
pub enum Stop {
    /// A request is outstanding; `drive` runs again when it completes
    Pending,
    /// The run used its request budget; the next tick continues
    Budget,
    Fail(String),
}
impl From<String> for Stop {
    fn from(e: String) -> Self {
        Stop::Fail(e)
    }
}
impl From<&str> for Stop {
    fn from(e: &str) -> Self {
        Stop::Fail(e.into())
    }
}
pub type Step<T> = Result<T, Stop>;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Pending {
    socket: i32,
    key: String,
    push: bool,
    /// Logged with the outcome of a push
    #[serde(default)]
    label: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct RunState {
    active: bool,
    started: i64,
    epoch: u32,
    fetches: u32,
    pushes: u32,
    pending: Option<Pending>,
}

pub struct Run {
    state: RunState,
    limits: Limits,
}

impl Run {
    /// Identifies the run. `drive` is re-executed after every reply, so state it
    /// persists mid-run should be read as of the run's start; this id lets it tell.
    pub fn id(&self) -> i64 {
        self.state.started
    }

    fn cache_key(&self, req: &Request) -> String {
        let mut text = serde_json::to_string(req).unwrap();
        if req.node {
            text += &format!("#{}", self.state.epoch);
        }
        format!("{CACHE}h/{}", digest(text.as_bytes()))
    }

    /// The reply to `req`, or sends it and suspends the run
    pub fn http(&mut self, req: Request) -> Step<Reply> {
        let key = self.cache_key(&req);
        if let Some(reply) = sub(|| { store::get::<Reply>(SESSION, &key) }) {
            return Ok(reply);
        }
        if self.state.fetches >= self.limits.fetches {
            return Err(Stop::Budget);
        }
        let socket = send(&req)?;
        self.state.fetches += 1;
        self.state.pending = Some(Pending {
            socket,
            key,
            push: false,
            label: String::new(),
        });
        let state = self.state.clone();
        sub(|| {
            set_callbacks(socket);
            store::put(SESSION, RUN, &state);
        });
        Err(Stop::Pending)
    }

    /// Pushes a transaction signed by x-keys and waits for it to become final.
    /// Returns the transaction's error, if any. The outcome is logged with
    /// `label` when it arrives: a re-executed `drive` that sees the new state
    /// may not reach the code after this call again.
    pub fn push(&mut self, actions: Vec<Action>, label: &str) -> Step<Result<(), String>> {
        let key = format!("{CACHE}p/{}", digest(&actions.packed()));
        if let Some(outcome) = sub(|| { store::get::<Result<(), String>>(SESSION, &key) }) {
            return Ok(outcome);
        }
        if self.state.pushes >= self.limits.pushes {
            return Err(Stop::Budget);
        }
        let mut senders: Vec<String> = actions.iter().map(|a| a.sender.to_string()).collect();
        senders.dedup();
        // signTx aborts when x-keys holds no key that satisfies a sender's auth.
        // Record that as the run's result first, so the abort does not leave the
        // run waiting for a reply that will never come.
        let previous = status();
        let mut marked = previous.clone();
        marked.last_error = Some(format!(
            "x-keys could not sign for {}: set the account's key to this service's public key",
            senders.join(", ")
        ));
        marked.error_time = wall_now();
        sub(|| {
            let mut run = self.state.clone();
            run.active = false;
            store::put(SESSION, RUN, &run);
            store::put(SUBJECTIVE, STATUS, &marked);
        });
        let trx = x_keys::Wrapper::call().signTx(actions);
        let socket = send_push(&trx)?;
        self.state.pushes += 1;
        self.state.pending = Some(Pending {
            socket,
            key,
            push: true,
            label: label.to_string(),
        });
        let state = self.state.clone();
        sub(|| {
            set_callbacks(socket);
            store::put(SESSION, RUN, &state);
            store::put(SUBJECTIVE, STATUS, &previous);
        });
        Err(Stop::Pending)
    }
}

fn load_run() -> RunState {
    sub(|| { store::get::<RunState>(SESSION, RUN).unwrap_or_default() })
}

fn finish(error: Option<String>) {
    let now = wall_now();
    let mut changed = None;
    sub(|| {
        let mut run = store::get::<RunState>(SESSION, RUN).unwrap_or_default();
        run.active = false;
        run.pending = None;
        store::put(SESSION, RUN, &run);
        let mut s = store::get::<Status>(SUBJECTIVE, STATUS).unwrap_or_default();
        s.last_end = now;
        changed = None;
        match &error {
            None => {
                s.last_ok = now;
                s.last_error = None;
            }
            Some(e) => {
                if s.last_error.as_ref() != Some(e) {
                    changed = Some(e.clone());
                    add_log(&mut s, format!("error: {e}"));
                }
                s.last_error = Some(e.clone());
                s.error_time = now;
            }
        }
        store::put(SUBJECTIVE, STATUS, &s);
    });
    if let Some(e) = changed {
        log(WARNING, e);
    }
}

fn step(limits: Limits, drive: &mut dyn FnMut(&mut Run) -> Step<()>) {
    let state = load_run();
    if !state.active || state.pending.is_some() {
        return;
    }
    let mut run = Run { state, limits };
    match drive(&mut run) {
        Ok(()) => finish(None),
        Err(Stop::Budget) => {
            note("request budget used; continuing on the next tick".into());
            finish(None)
        }
        Err(Stop::Pending) => {}
        Err(Stop::Fail(e)) => finish(Some(e)),
    }
}

fn schedule(delay_secs: u32) {
    let at = MonotonicTimePointUSec::from(mono_now() + delay_secs as i64 * 1_000_000);
    let id = x_timer::Wrapper::call().runAt(at, MethodNumber::from("tick"));
    sub(|| { store::put(SESSION, TIMER, &id) })
}

/// Handles the x-timer callback. Starts a run unless one is in progress.
pub fn tick(
    id: u64,
    enabled: bool,
    interval_secs: u32,
    limits: Limits,
    mut drive: impl FnMut(&mut Run) -> Step<()>,
) {
    let current: Option<u64> = sub(|| { store::get(SESSION, TIMER) });
    if current != Some(id) {
        return;
    }
    if !enabled {
        sub(|| { store::remove(SESSION, TIMER) });
        return;
    }
    // x-timer cannot be re-entered from its own callback, so the next tick is
    // scheduled from the next x-http callback instead
    sub(|| { store::put(SESSION, RESCHEDULE, &interval_secs.max(1)) });
    let state = load_run();
    if state.active {
        if mono_now() - state.started < RUN_TIMEOUT_US {
            // Its outstanding reply reschedules
            return;
        }
        finish(Some("run timed out waiting for a reply".into()));
    }
    let now = wall_now();
    let epoch = state.epoch;
    sub(|| {
        store::clear(SESSION, CACHE);
        store::put(SESSION, RUN, &RunState {
            active: true,
            started: mono_now(),
            epoch: epoch + 1,
            ..Default::default()
        });
        let mut s = store::get::<Status>(SUBJECTIVE, STATUS).unwrap_or_default();
        s.runs += 1;
        s.last_start = now;
        store::put(SUBJECTIVE, STATUS, &s);
    });
    step(limits, &mut drive);
    if load_run().pending.is_none() {
        kick();
    }
}

/// Requests this service's own site, so that a callback follows
fn kick() {
    let req = Request::node_get(&get_service().to_string(), "/");
    match send(&req) {
        Ok(socket) => sub(|| {
            set_callbacks(socket);
            store::put(SESSION, KICK, &socket);
        }),
        Err(e) => {
            sub(|| { store::remove(SESSION, TIMER) });
            finish(Some(format!("cannot schedule the next run: {e}")));
        }
    }
}

/// Handles the x-http callbacks (`reply` is `None` for `onError`)
pub fn on_reply(
    socket: i32,
    reply: Option<HttpReply>,
    limits: Limits,
    mut drive: impl FnMut(&mut Run) -> Step<()>,
) {
    let (delay, kicked) = sub(|| {
        let delay: Option<u32> = store::get(SESSION, RESCHEDULE);
        store::remove(SESSION, RESCHEDULE);
        let kicked = store::get::<i32>(SESSION, KICK) == Some(socket);
        if kicked {
            store::remove(SESSION, KICK);
        }
        (delay, kicked)
    });
    if let Some(delay) = delay {
        schedule(delay);
    }
    if kicked {
        return;
    }
    let detached_key = format!("{DETACHED}{socket}");
    let label: Option<String> = sub(|| {
        let label = store::get::<String>(SESSION, &detached_key);
        if label.is_some() {
            store::remove(SESSION, &detached_key);
        }
        label
    });
    if let Some(label) = label {
        match push_outcome(reply.as_ref()) {
            Ok(()) => note(format!("{label}: done")),
            Err(e) => note(format!("{label}: failed: {e}")),
        }
        return;
    }
    let matched = sub(|| {
        let mut run = store::get::<RunState>(SESSION, RUN).unwrap_or_default();
        match run.pending.take() {
            Some(p) if p.socket == socket && run.active => {
                if p.push {
                    let outcome = push_outcome(reply.as_ref());
                    let mut s = store::get::<Status>(SUBJECTIVE, STATUS).unwrap_or_default();
                    add_log(&mut s, match &outcome {
                        Ok(()) => p.label.clone(),
                        Err(e) => format!("{}: failed: {}", p.label, truncate(e, 300)),
                    });
                    store::put(SUBJECTIVE, STATUS, &s);
                    store::put(SESSION, &p.key, &outcome);
                    run.epoch += 1;
                } else {
                    let r = match &reply {
                        Some(r) => Reply {
                            status: r.status,
                            body: String::from_utf8_lossy(&r.body.0).into_owned(),
                        },
                        None => Reply { status: 0, body: String::new() },
                    };
                    store::put(SESSION, &p.key, &r);
                }
                store::put(SESSION, RUN, &run);
                true
            }
            _ => false,
        }
    });
    if matched {
        step(limits, &mut drive);
    }
}

/// Starts the loop soon, replacing any scheduled tick
pub fn start_soon() {
    let current: Option<u64> = sub(|| { store::get(SESSION, TIMER) });
    if let Some(id) = current {
        x_timer::Wrapper::call().cancel(id);
    }
    schedule(1);
}

/// Stops scheduling ticks
pub fn stop() {
    let current: Option<u64> = sub(|| { store::get(SESSION, TIMER) });
    if let Some(id) = current {
        x_timer::Wrapper::call().cancel(id);
    }
    sub(|| {
        store::remove(SESSION, TIMER);
        store::remove(SESSION, RESCHEDULE);
    })
}

/// Registers or removes the session hook that restarts the loop after a node restart
pub fn set_session_hook(enabled: bool) {
    if enabled {
        x_http::Wrapper::call().setSessionHook(MethodNumber::from("onSession"));
    } else {
        x_http::Wrapper::call().clearSessionHook();
    }
}

/// Handles the session hook
pub fn on_session(enabled: bool) {
    if enabled {
        note("node started; resuming".into());
        schedule(1);
    }
}

/// Pushes a transaction outside of any run; the outcome goes to the activity log
pub fn push_detached(actions: Vec<Action>, label: String) -> Result<(), String> {
    let trx = x_keys::Wrapper::call().signTx(actions);
    let socket = send_push(&trx)?;
    let key = format!("{DETACHED}{socket}");
    sub(|| {
        set_callbacks(socket);
        store::put(SESSION, &key, &label);
    });
    Ok(())
}

// ---------------------------------------------------------------- accounts

/// Creates an x-keys key owned by this service and returns it as PEM
pub fn new_key() -> String {
    serde_json::to_value(x_keys::Wrapper::call().newKey())
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// Actions that make an `auth-any` account use `key`: auth-any accepts the
/// unsigned transaction, and afterwards only `key` can act for the account.
pub fn claim_actions(account: AccountNumber, key: &str) -> Result<Vec<Action>, String> {
    let key: auth_sig::SubjectPublicKeyInfo = key.parse().map_err(|e: anyhow::Error| e.to_string())?;
    Ok(vec![
        auth_sig::Wrapper::pack_from(account).setKey(key),
        services::accounts::Wrapper::pack_from(account).setAuthServ(auth_sig::SERVICE),
    ])
}

// ---------------------------------------------------------------- HTTP serving

/// Rejects requests from anyone but a node administrator. x-admin accepts any
/// request from loopback, so this also refuses what a web page on another
/// origin can send from the administrator's browser: a state-changing request
/// must be JSON, which such a page cannot send without a CORS preflight, and
/// its `Origin`, if any, must be this service's site or x-admin's.
pub fn check_admin(req: &HttpRequest, socket: Option<i32>) -> Option<HttpReply> {
    if req.method != "GET" && req.method != "HEAD" {
        if let Some(origin) = req.get_header("origin") {
            if !trusted_origin(req, origin) {
                return Some(error_reply(403, "Cross-origin request refused"));
            }
        }
        if req.contentType != "application/json" {
            return Some(error_reply(415, "Content-Type must be application/json"));
        }
    }
    x_admin::Wrapper::call().checkAuth(req.clone(), socket)
}

fn trusted_origin(req: &HttpRequest, origin: &str) -> bool {
    let Some(authority) = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
    else {
        return false;
    };
    let host = req.get_header("host").unwrap_or(&req.host);
    let Some(root) = host.strip_prefix(&format!("{}.", get_service())) else {
        return false;
    };
    authority == host || authority == format!("x-admin.{root}")
}

pub fn json_reply<T: Serialize>(status: u16, value: &T) -> HttpReply {
    HttpReply {
        status,
        contentType: "application/json".into(),
        body: serde_json::to_vec(value).unwrap().into(),
        headers: vec![HttpHeader::new("Cache-Control", "no-store")],
    }
}

pub fn error_reply(status: u16, message: &str) -> HttpReply {
    json_reply(status, &serde_json::json!({ "error": message }))
}

pub fn parse_body<T: DeserializeOwned>(req: &HttpRequest) -> Result<T, HttpReply> {
    serde_json::from_slice(&req.body.0).map_err(|e| error_reply(400, &e.to_string()))
}

// ---------------------------------------------------------------- JSON helpers

pub fn field<'a>(v: &'a Value, key: &str) -> Result<&'a Value, String> {
    v.get(key).ok_or_else(|| format!("missing field {key}"))
}
pub fn num(v: &Value, key: &str) -> Result<u64, String> {
    field(v, key)?
        .as_u64()
        .or_else(|| v[key].as_str().and_then(|s| s.parse().ok()))
        .ok_or_else(|| format!("field {key} is not an integer"))
}
pub fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    field(v, key)?
        .as_str()
        .ok_or_else(|| format!("field {key} is not a string"))
}
pub fn list<'a>(v: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    field(v, key)?
        .as_array()
        .ok_or_else(|| format!("field {key} is not a list"))
}
