# host e2e probe plugins (test only)

Two plugins served under the `host` service so that the Supervisor treats them
as privileged (only service `host` may import `supervisor:bridge`):

- `host:e2e-probe` (`e2e-probe.wasm`): imports `send-request`, so the
  Supervisor compiles it with JSPI. Exports `api` (`fetch-then-prompt`,
  `bucket-across-fetch`, `whoami`) and `res` (resources `lazy-probe`, whose
  method fetches, and `eager-probe`, whose constructor fetches).
- `host:e2e-probe-user` (`e2e-probe-user.wasm`): imports the probe's resources
  through the Supervisor's `addResourceProxy`, so the e2e suite can exercise
  resource proxies whose constructor/method suspends.

They are NOT part of any package: this directory is its own Cargo workspace
(not in `packages/Cargo.toml`). The `E2eProbePlugins` CMake target builds them
into `<build>/components`, and the e2e devnet fixture (`e2e/fixtures/devnet.ts`)
uploads them to the test chain's `host` site after boot as `/e2e-probe.wasm`
and `/e2e-probe-user.wasm`.
