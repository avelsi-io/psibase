use super::*;
use crate::host::node::with;
use std::cell::Cell;

const LIMITS: Limits = Limits {
    fetches: 10,
    pushes: 10,
};
const INTERVAL: u32 = 30;

fn external(target: &str) -> Request {
    Request {
        tls: true,
        host: "source.example".into(),
        method: "GET".into(),
        target: target.into(),
        ..Default::default()
    }
}

fn reply(status: u16, body: impl Into<Vec<u8>>) -> Option<HttpReply> {
    Some(HttpReply {
        status,
        contentType: "application/json".into(),
        body: body.into().into(),
        headers: vec![],
    })
}

fn pushed() -> Option<HttpReply> {
    reply(200, r#"{"error":null}"#)
}

fn timer() -> u64 {
    sub(|| store::get(SESSION, TIMER)).unwrap()
}

fn sent() -> Vec<String> {
    with(|n| {
        n.sent
            .iter()
            .map(|(_, r)| format!("{} {}", r.host, r.target))
            .collect()
    })
}

fn last_socket() -> i32 {
    with(|n| n.next_socket)
}

/// Starts the loop and runs its first tick
fn begin(drive: impl FnMut(&mut Run) -> Step<()>) {
    start_soon();
    tick(timer(), true, INTERVAL, LIMITS, drive);
}

fn answer(r: Option<HttpReply>, drive: impl FnMut(&mut Run) -> Step<()>) {
    on_reply(last_socket(), r, LIMITS, drive);
}

#[test]
fn replies_are_reused_within_a_run() {
    let calls = Cell::new(0);
    let drive = |run: &mut Run| -> Step<()> {
        calls.set(calls.get() + 1);
        run.http(external("/a"))?.ok("a")?;
        run.http(Request::node_get("btcbridge", "/b"))?.ok("b")?;
        Ok(())
    };
    begin(drive);
    answer(reply(200, "a"), drive);
    answer(reply(200, "b"), drive);
    assert_eq!(calls.get(), 3);
    assert_eq!(sent(), ["source.example /a", "btcbridge.psibase.test /b"]);
    let s = status();
    assert_eq!((s.runs, s.last_error), (1, None));
    assert_eq!(s.last_ok, wall_now());
}

#[test]
fn a_push_invalidates_node_replies_but_not_external_ones() {
    let drive = |run: &mut Run| -> Step<()> {
        run.http(external("/tip"))?;
        let before = run.http(Request::node_get("btcbridge", "/state"))?;
        if before.body == "old" {
            run.push(vec![], "update")?.map_err(Stop::Fail)?;
        }
        let after = run.http(Request::node_get("btcbridge", "/state"))?;
        assert_eq!(after.body, "new");
        Ok(())
    };
    begin(drive);
    answer(reply(200, "tip"), drive);
    answer(reply(200, "old"), drive);
    answer(pushed(), drive);
    answer(reply(200, "new"), drive);
    assert_eq!(
        sent(),
        [
            "source.example /tip",
            "btcbridge.psibase.test /state",
            "transact.psibase.test /push_transaction?wait_for=final",
            "btcbridge.psibase.test /state",
        ]
    );
    let s = status();
    assert_eq!(s.last_error, None);
    assert_eq!(s.log.last().unwrap().text, "update");
}

#[test]
fn the_next_run_fetches_again() {
    let drive = |run: &mut Run| -> Step<()> {
        run.http(external("/a"))?;
        Ok(())
    };
    begin(drive);
    answer(reply(200, "a"), drive);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(sent().len(), 2);
}

#[test]
fn a_run_stops_at_its_budget() {
    let limits = Limits {
        fetches: 1,
        pushes: 1,
    };
    let drive = |run: &mut Run| -> Step<()> {
        run.http(external("/a"))?;
        run.http(external("/b"))?;
        Ok(())
    };
    start_soon();
    tick(timer(), true, INTERVAL, limits, drive);
    on_reply(last_socket(), reply(200, "a"), limits, drive);
    assert_eq!(sent().len(), 1);
    let s = status();
    assert_eq!(s.last_error, None);
    assert!(s.log.iter().any(|l| l.text.contains("request budget used")));
    let run: RunState = sub(|| store::get(SESSION, RUN)).unwrap();
    assert!(!run.active);
}

#[test]
fn stale_timers_and_sockets_are_ignored() {
    let calls = Cell::new(0);
    let drive = |run: &mut Run| -> Step<()> {
        calls.set(calls.get() + 1);
        run.http(external("/a"))?;
        Ok(())
    };
    begin(drive);
    tick(timer() + 100, true, INTERVAL, LIMITS, drive);
    on_reply(last_socket() + 100, reply(200, "a"), LIMITS, drive);
    assert_eq!(calls.get(), 1);
}

#[test]
fn a_tick_waits_for_the_run_in_progress_until_it_times_out() {
    let drive = |run: &mut Run| -> Step<()> {
        run.http(external("/a"))?;
        Ok(())
    };
    begin(drive);
    with(|n| n.mono += 60_000_000);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(sent().len(), 1);

    with(|n| n.mono += RUN_TIMEOUT_US);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(sent().len(), 2);
    let s = status();
    assert_eq!(s.runs, 2);
    assert_eq!(
        s.last_error.as_deref(),
        Some("run timed out waiting for a reply")
    );
}

#[test]
fn stop_abandons_the_run_in_progress() {
    let calls = Cell::new(0);
    let drive = |run: &mut Run| -> Step<()> {
        calls.set(calls.get() + 1);
        run.http(external("/a"))?;
        Ok(())
    };
    begin(drive);
    let id = timer();
    stop();
    assert_eq!(with(|n| n.cancelled.clone()), [id]);
    answer(reply(200, "a"), drive);
    assert_eq!(calls.get(), 1);
    let s = status();
    assert_eq!(s.last_ok, 0);
    assert!(s.log.iter().any(|l| l.text.contains("loop disabled")));
    // A tick that was already due does nothing
    tick(id, true, INTERVAL, LIMITS, drive);
    assert_eq!(calls.get(), 1);
}

#[test]
fn throttling_sources_back_off() {
    let drive = |run: &mut Run| -> Step<()> {
        run.http(external("/a"))?.ok("a")?;
        Ok(())
    };
    let next_delay = || with(|n| n.timers.last().unwrap().1 - n.mono) / 1_000_000;

    begin(drive);
    assert_eq!(next_delay(), INTERVAL as i64);
    answer(reply(429, "slow down"), drive);
    assert_eq!(
        status().last_error.as_deref(),
        Some("a: HTTP 429: slow down")
    );

    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(next_delay(), 2 * INTERVAL as i64);
    answer(reply(503, ""), drive);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(next_delay(), 4 * INTERVAL as i64);

    answer(reply(200, "a"), drive);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(next_delay(), INTERVAL as i64);
}

#[test]
fn errors_from_this_node_do_not_back_off() {
    let drive = |run: &mut Run| -> Step<()> {
        run.http(Request::node_get("btcbridge", "/a"))?.ok("a")?;
        Ok(())
    };
    begin(drive);
    answer(reply(500, "oops"), drive);
    tick(timer(), true, INTERVAL, LIMITS, drive);
    assert_eq!(
        with(|n| n.timers.last().unwrap().1 - n.mono) / 1_000_000,
        INTERVAL as i64
    );
}

#[test]
fn oversized_external_replies_are_refused() {
    let big = vec![b'x'; MAX_REPLY_BYTES + 1];
    let seen = Cell::new(0);
    let drive = |run: &mut Run| -> Step<()> {
        let r = run.http(external("/big"))?;
        assert_eq!(
            (r.status, r.body.as_str()),
            (0, "reply exceeds 4194304 bytes")
        );
        let r = run.http(Request::node_get("btcbridge", "/big"))?;
        seen.set(r.body.len());
        Ok(())
    };
    begin(drive);
    answer(reply(200, big.clone()), drive);
    answer(reply(200, big), drive);
    assert_eq!(seen.get(), MAX_REPLY_BYTES + 1);
}

#[test]
fn a_failed_push_is_not_reported_as_a_signing_failure() {
    with(|n| n.no_endpoint = true);
    let drive = |run: &mut Run| -> Step<()> {
        run.push(vec![], "update")?.map_err(Stop::Fail)?;
        Ok(())
    };
    begin(drive);
    assert_eq!(
        status().last_error.as_deref(),
        Some("this node has no unix socket or http listener")
    );
}

#[test]
fn a_failed_transaction_is_returned_to_drive() {
    let outcome = std::cell::RefCell::new(None);
    let drive = |run: &mut Run| -> Step<()> {
        *outcome.borrow_mut() = Some(run.push(vec![], "update")?);
        Ok(())
    };
    begin(drive);
    answer(reply(200, r#"{"error":"missing auth"}"#), drive);
    assert_eq!(*outcome.borrow(), Some(Err("missing auth".to_string())));
    assert_eq!(
        status().log.last().unwrap().text,
        "update: failed: missing auth"
    );
}

#[test]
fn an_abort_while_sending_a_push_is_reported() {
    let drive = |run: &mut Run| -> Step<()> {
        let _ = run.push(vec![], "update")?;
        Ok(())
    };
    with(|n| n.abort_send = true);
    start_soon();
    let id = timer();
    let aborted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tick(id, true, INTERVAL, LIMITS, drive)
    }));
    assert!(aborted.is_err());
    assert_eq!(
        status().last_error.as_deref(),
        Some("x-http could not send the transaction to this node")
    );
    let run: RunState = sub(|| store::get(SESSION, RUN)).unwrap();
    assert!(!run.active);
}
