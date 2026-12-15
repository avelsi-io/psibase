#[allow(warnings)]
mod bindings;

use std::cell::RefCell;

use bindings::exports::supervisor::callstack::{read, unwind, write};

thread_local! {
    static STACK: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

struct HostCallstack;

impl read::Guest for HostCallstack {
    fn service_stack() -> Vec<String> {
        STACK.with_borrow(|s| s.clone())
    }

    fn reset() {
        STACK.with_borrow_mut(|s| s.clear());
    }
}

impl write::Guest for HostCallstack {
    fn push(service: String) {
        STACK.with_borrow_mut(|s| s.push(service));
    }

    fn pop() {
        STACK.with_borrow_mut(|s| s.pop());
    }
}

impl unwind::Guest for HostCallstack {
    fn depth() -> u32 {
        STACK.with_borrow(|s| s.len() as u32)
    }

    fn truncate(depth: u32) {
        STACK.with_borrow_mut(|s| s.truncate(depth as usize));
    }
}

bindings::export!(HostCallstack with_types_in bindings);
