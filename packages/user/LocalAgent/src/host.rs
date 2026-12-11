//! What the agent needs from the node: subjective storage, clocks, x-http,
//! x-keys and x-timer. Unit tests replace it with an in-memory node.

#[cfg(not(test))]
mod node {
    use psibase::services::{x_http, x_keys, x_timer};
    use psibase::*;

    pub fn transaction<R>(mut f: impl FnMut() -> R) -> R {
        subjective_tx! { f() }
    }

    fn handle(db: DbId) -> KvHandle {
        KvHandle::new(db, &get_service().to_key(), KvMode::ReadWrite)
    }
    pub fn kv_get(db: DbId, key: &[u8]) -> Option<Vec<u8>> {
        kv_get_bytes(&handle(db), key)
    }
    pub fn kv_put(db: DbId, key: &[u8], value: &[u8]) {
        kv_put_bytes(&handle(db), key, value)
    }
    pub fn kv_remove(db: DbId, key: &[u8]) {
        kv_remove_bytes(&handle(db), key)
    }
    /// Keys that start with `prefix`, in order
    pub fn kv_keys(db: DbId, prefix: &[u8]) -> Vec<Vec<u8>> {
        let h = handle(db);
        let mut result = Vec::new();
        let mut cursor = prefix.to_vec();
        while kv_greater_equal_value_size(&h, &cursor, prefix.len() as u32).is_some() {
            let key = get_key_bytes();
            cursor = key.clone();
            cursor.push(0);
            result.push(key);
        }
        result
    }

    /// Seconds since the Unix epoch
    pub fn wall_now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs())
    }
    /// The monotonic clock x-timer schedules by, in microseconds. `Instant`
    /// does not expose its value, so this reads the clock directly.
    pub fn mono_now() -> i64 {
        const MONOTONIC: u32 = 1;
        let mut nanos = 0u64;
        // SAFETY: the host writes one u64 through the pointer
        unsafe { native_raw::clockTimeGet(MONOTONIC, &mut nanos) };
        (nanos / 1000) as i64
    }

    pub fn log(severity: u32, message: String) {
        x_http::Wrapper::call().log(severity, message);
    }
    pub fn root_host() -> String {
        x_http::Wrapper::call().rootHost(String::new())
    }
    pub fn node_endpoint() -> Option<SocketEndpoint> {
        x_http::Wrapper::call().nodeEndpoint()
    }
    pub fn send_request(request: HttpRequest, tls: bool, endpoint: Option<SocketEndpoint>) -> i32 {
        x_http::Wrapper::call().sendRequest(request, tls.then_some(TLSInfo {}), endpoint)
    }
    pub fn set_callbacks(socket: i32) {
        x_http::Wrapper::call().setCallback(
            socket,
            MethodNumber::from("onReply"),
            MethodNumber::from("onError"),
        );
    }
    /// Aborts when x-keys holds no key that satisfies a sender's auth
    pub fn sign_tx(actions: Vec<Action>) -> SignedTransaction {
        x_keys::Wrapper::call().signTx(actions)
    }
    pub fn run_at(at: MonotonicTimePointUSec) -> u64 {
        x_timer::Wrapper::call().runAt(at, MethodNumber::from("tick"))
    }
    pub fn cancel_timer(id: u64) {
        x_timer::Wrapper::call().cancel(id);
    }
}

#[cfg(test)]
pub mod node {
    use psibase::fracpack::Pack;
    use psibase::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    #[derive(Default)]
    pub struct Node {
        pub kv: BTreeMap<(u32, Vec<u8>), Vec<u8>>,
        pub wall: u64,
        pub mono: i64,
        pub next_socket: i32,
        /// Requests sent, by socket
        pub sent: Vec<(i32, HttpRequest)>,
        /// Timers scheduled: (id, time)
        pub timers: Vec<(u64, i64)>,
        pub cancelled: Vec<u64>,
        pub log: Vec<String>,
        pub no_endpoint: bool,
        /// sendRequest aborts, as it does when it cannot open a socket
        pub abort_send: bool,
    }
    thread_local! {
        pub static NODE: RefCell<Node> = RefCell::new(Node { wall: 1_000_000, mono: 5_000_000, ..Default::default() });
    }
    pub fn with<R>(f: impl FnOnce(&mut Node) -> R) -> R {
        NODE.with(|n| f(&mut n.borrow_mut()))
    }

    pub fn transaction<R>(mut f: impl FnMut() -> R) -> R {
        f()
    }
    pub fn kv_get(db: DbId, key: &[u8]) -> Option<Vec<u8>> {
        with(|n| n.kv.get(&(db as u32, key.to_vec())).cloned())
    }
    pub fn kv_put(db: DbId, key: &[u8], value: &[u8]) {
        with(|n| n.kv.insert((db as u32, key.to_vec()), value.to_vec()));
    }
    pub fn kv_remove(db: DbId, key: &[u8]) {
        with(|n| n.kv.remove(&(db as u32, key.to_vec())));
    }
    pub fn kv_keys(db: DbId, prefix: &[u8]) -> Vec<Vec<u8>> {
        with(|n| {
            n.kv.keys()
                .filter(|(d, k)| *d == db as u32 && k.starts_with(prefix))
                .map(|(_, k)| k.clone())
                .collect()
        })
    }
    pub fn wall_now() -> u64 {
        with(|n| n.wall)
    }
    pub fn mono_now() -> i64 {
        with(|n| n.mono)
    }
    pub fn log(_severity: u32, message: String) {
        with(|n| n.log.push(message));
    }
    pub fn root_host() -> String {
        "psibase.test".into()
    }
    pub fn node_endpoint() -> Option<SocketEndpoint> {
        with(|n| !n.no_endpoint).then(|| {
            SocketEndpoint::LocalEndpoint(LocalEndpoint {
                path: "/node.sock".into(),
            })
        })
    }
    pub fn send_request(
        request: HttpRequest,
        _tls: bool,
        _endpoint: Option<SocketEndpoint>,
    ) -> i32 {
        with(|n| {
            assert!(!n.abort_send, "Failed to open socket");
            n.next_socket += 1;
            n.sent.push((n.next_socket, request));
            n.next_socket
        })
    }
    pub fn set_callbacks(_socket: i32) {}
    pub fn sign_tx(actions: Vec<Action>) -> SignedTransaction {
        SignedTransaction {
            transaction: actions.packed().into(),
            proofs: vec![],
            subjectiveData: None,
        }
    }
    pub fn run_at(at: MonotonicTimePointUSec) -> u64 {
        with(|n| {
            let id = n.timers.len() as u64 + 1;
            n.timers.push((id, at.microseconds));
            id
        })
    }
    pub fn cancel_timer(id: u64) {
        with(|n| n.cancelled.push(id));
    }
}

pub use node::*;
