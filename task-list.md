# Composition PR series: review task list

Open items from reviewing the composition PR series. Each PR has its own section; series-wide items are listed separately. Check an item off when it is resolved and note the outcome beside it.

## Series-wide

- [ ] PRs 2 through 5 have no branches of their own on avelsi-io. Only the PR1 branch (`mm/composition-pr1-separate-host-identity-from-bridge`) and the PR6 branch (`mm/composition-pr6-provider-ownership`) exist. The PR6 branch carries the commits for the whole stack, so the intermediate branches can be cut from it.
- [ ] No pull requests are open for any composition branch. Decide when to open them.

## PR1: Separate host identity from supervisor bridge

Branch: `mm/composition-pr1-separate-host-identity-from-bridge`

- [x] `reset` on `supervisor:callstack/read` looks like a leftover from the proof of concept. Nothing calls it, and it lets `host:client` clear the call stack. Decided: remove `reset` from the read interface entirely; it does not move to the write side.
- [ ] `supervisor:callstack/write` is a placeholder: it is defined in WIT, nothing implements it, and the loader refuses it for every plugin. Confirm PR2 delivers the tracer implementation.
- [ ] The branch is 53 commits behind `main`. Rebase it onto `main`.

## PR2

Not yet reviewed.

## PR3

Not yet reviewed.

## PR4

Not yet reviewed.

## PR5

Not yet reviewed.

## PR6: Provider ownership

Branch: `mm/composition-pr6-provider-ownership`

Not yet reviewed.

## PR summaries

- PR1: Call stack read side split out; write side defined but unused.
- PR2: Add tracers that use the call stack write created in PR1.
- PR3: Composition of Wasm components.
- PR4: Fold host into Wasm composite.
- PR5: Move call stack into a `host:callstack` Wasm plugin (loaded and driven by the Supervisor); composer auto-wires it first and untraced into any composite using `host:client` so tracers write directly to it, and enforces privileged export rules.
- PR6: Fix provider ownership by resolving composite imports through each importing plugin's own service map instead of matching interface names globally, rejecting composition when two members map the same open namespace to different accounts. Run plugins under JSPI async mode, making the Supervisor's plugin host, interface proxies, resource constructors, entry points, and call-stack frame handling promise-aware while keeping the `host:callstack` leaf synchronous because the Supervisor mirrors frames onto it from synchronous code. Add async `fetch` to `sendRequest` so network requests do not block the main thread, retaining the blocking synchronous XHR path as a fallback when JSPI is unavailable. Upgrade `jco` to 1.41 and `preview2-shim` to 0.31 in the Supervisor and XAdmin to support JSPI async mode.
