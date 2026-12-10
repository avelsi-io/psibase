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
- PR2: Generated per-plugin tracers implement the callstack write side.
- PR3: App plugins composed into one tracer-wrapped component; inter-plugin calls stay in-process instead of crossing JavaScript.
- PR4: To be filled in.
- PR5: To be filled in.
- PR6: To be filled in.
