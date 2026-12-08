# psishell

A native shell for psibase apps: a small browser for them. One window,
configured for one chain. The top bar is drawn by the shell and names the app
on screen; type another app's account name there and press Enter to go to it.
The app itself is drawn by its own view, a sandboxed WebAssembly component
using [GPUI](https://www.gpui.rs/) through
[embedded_gpui](https://github.com/zed-industries/embedded_gpui).

This is a spike, Linux only. Two apps have views: `tokens`, and a minimal one
for `nft`.

## Run it

Everything goes through the flake in this directory. Until `psishell/` is
tracked by git, address it as `path:./psishell`. The commands below are run
from the psibase repo root; run from anywhere else, `path:.` copies whatever
directory you are in into the Nix store.

```sh
nix run path:./psishell -- --node http://psibase.localhost:8080
```

That is all it needs. The shell asks the node which chain it serves, then
fetches each app's plugins and view from it as they are needed. It starts on
`tokens`; `--app <account>` starts somewhere else.

## Moving between apps

The app field in the bar shows the app on screen. Click it (which selects the
name), type an account name, and press Enter. The shell checks the account
exists, fetches its view, and replaces what was on screen. If it cannot, the
current app stays and the bottom bar says why.

Each app is its own session:

- **Sign-in is per app,** as it is on the web. An account already on the
  device is one click to connect to another app.
- **Storage is per app.** An app's view sees only its own keys.
- **The previous app's view is dropped,** not kept running in the background.

An app that has no native view shows a notice saying so.

## The window

Some desktops, GNOME on Wayland among them, give this window no title bar. On
those the shell's bar stands in for one: the × at its right end closes the
window and the shell with it, and dragging the empty part of the bar moves the
window. There are no minimise or maximise buttons and no resize handles yet;
the desktop's own shortcuts for those still work.

For a throwaway local chain to sign in against (run from the psibase repo
root; `alice` needs no key, `carol` uses the key in `carol.pem`):

```sh
build/psinode ~/.cache/psishell/dev/node/db -p prod -l 127.0.0.1:8080 &
build/rust/release/psibase boot -p prod --package-source build/share/psibase/packages
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out carol.pem
openssl pkey -in carol.pem -pubout -out carol.pub
build/rust/release/psibase create -i alice
build/rust/release/psibase create -k carol.pub carol
```

To work on it:

```sh
nix develop path:./psishell
cd psishell
cargo run -p psishell -- --node http://psibase.localhost:8080
cargo test
```

`plugin-probe` runs plugin calls without the UI and prints every cross-plugin
call they cause:

```sh
cargo run -p psishell_supervisor --bin plugin-probe -- <plugins> inventory tokens:plugin
cargo run -p psishell_supervisor --bin plugin-probe -- <plugins> call \
    http://psibase.localhost:8080 <state-dir> tokens tokens:plugin helpers get-system-token
```

`<plugins>` is the node's address, to fetch plugins from it, or a directory of
them. The argument after `<state-dir>` is who the call is made for: an app
(`tokens`), or `active-app/prompt-app` (`tokens/host`) to call as the `host`
app's prompt shown over `tokens`.

## Where apps come from

A node serves each service's files on that service's subdomain, and the shell
fetches from the same places a browser does:

- a plugin, `tokens:plugin`, from `http://tokens.<root>/plugin.wasm`;
- which service a plugin's imports refer to, from the chain's `dyn-ld` service;
- an app's view from `http://<app>.<root>/gpui/view.wasm`, if the app has one.

Downloads are kept in `<data-dir>/chains/<chain-id>/cache/`. Each file is
revalidated against the node (by ETag) the first time it is needed in a run,
so an unchanged file costs one small request and an updated plugin or view is
picked up the next time the shell starts.

**Nothing checks that what the node sends is what the chain agreed on.** The
shell trusts the node it is pointed at, for the chain id and for every
component it runs.

To work on plugins or a view without publishing them, read them from a
directory instead with `--plugins <dir>`:

```sh
# Plugins, unpacked from built psibase packages (needs unzip).
sh psishell/scripts/collect-plugins.sh build/share/psibase/packages ~/.cache/psishell/plugins
# A view, built and put next to its app's plugins.
nix develop path:./psishell -c sh psishell/scripts/build-view.sh \
    tokens packages/user/Tokens/gpui ~/.cache/psishell/plugins

nix run path:./psishell -- --node http://psibase.localhost:8080 --plugins ~/.cache/psishell/plugins
```

With `--plugins`, nothing is fetched: an app whose directory has no view has
no view.

## Layout

| Crate | Role |
| --- | --- |
| `crates/shell` | The native window: chrome, the sign-in prompt, chain-scoped storage, and the root object views talk to. |
| `crates/schema` | The whole host/view contract. It has no key, signing or network method. |
| `crates/supervisor` | Runs psibase plugin components on wasmtime: the role the browser supervisor plays on the web. |
| `crates/ui` | Widgets (the text field) used by both the shell and views. |

`crates/schema` and `crates/ui` are what an app's view is built against.

## App views

A view belongs to its app, not to the shell. It lives in the app's package
beside the web UI, in a `gpui/` directory: `packages/user/Tokens/gpui` and
`packages/user/Nft/gpui`. It is a crate with its own workspace that compiles
to a `wasm32-wasip2` component and names its library `view`. The NFT one is
about as small as a view can be and is the one to copy.

The shell looks for the view of the app it is showing at `gpui/view.wasm` on
the app's subdomain. It is in a subdirectory because files directly under an
app are its plugins. An app without a view gets a notice saying so; a view
that cannot be fetched or fails to load is reported in the status bar and the
shell carries on without it. `--view <file>` uses a given component instead.

Views are not yet built into the app's package (`.psi`), so a node only serves
one after it has been uploaded to the app's account. Build it, then upload it:

```sh
nix develop path:./psishell -c sh psishell/scripts/build-view.sh \
    tokens packages/user/Tokens/gpui ~/.cache/psishell/plugins
build/rust/release/psibase upload -S tokens -t application/wasm \
    ~/.cache/psishell/plugins/tokens/gpui/view.wasm /gpui/view.wasm
```

The upload is a transaction from the app's account. On a development chain
that needs no key; on a real one it needs the account's.

## How a call flows

1. The view calls `ShellHost::call_plugin` naming a plugin function.
2. The shell hands it to the supervisor with the sender set to the session's
   app. The view cannot choose the sender.
3. The supervisor instantiates the plugin and everything it imports. Each import
   is a host function that forwards to the plugin exporting it, so the host
   sees, and keeps a stack of, every call between plugins.
4. `host:*` plugins reach the platform through `supervisor:bridge`: HTTP to the
   node, storage, keys. Other plugins cannot import it.

The plugins are the same components a node serves to browsers, unmodified.

## Signing in

"Sign in" in the bar asks the accounts plugin to connect an account, the same
call an app's log-in button makes on the web. The plugin responds by
requesting its `connect` prompt, and the shell shows its own sign-in prompt in
place of the view. Account names and private keys are typed into the shell,
never into a view component.

The prompt does what the web login page does: it calls `host:login-prompt` as
the `host` app on behalf of the app being signed in to. An account already on
the device signs in with one click. A new one needs its name and, unless the
account is unsecured, its private key (PKCS#8, as PEM or the bare base64). The
plugins verify that the key controls the account before keeping it.

A view call that needs a prompt is abandoned, as on the web; the view gets an
error saying why, and is told when the session changes so it can refresh.

### Telling the shell's prompt from an app's drawing

A view can draw anything inside its own area, including a copy of the sign-in
prompt. It cannot draw on the top bar. Three rules follow from that:

- **A real prompt is joined to the bar.** While the shell is asking for
  something the bar changes colour and the prompt hangs from it with no gap,
  as one shape. Something that looks like a prompt but floats inside the app's
  area was drawn by the app.
- **The shell only asks for a key after you choose "Sign in" in the bar.** An
  app whose view asks to connect an account does not open the prompt; the
  "Sign in" button is highlighted instead and the shell waits.
- **A prompt ignores sign-in clicks for its first 0.6 seconds,** so an app
  cannot time one to appear under a click you were already making. Typing and
  Cancel are not delayed.

None of this stops an app drawing a convincing fake; it makes the real one
appear only where, and when, an app cannot arrange.

Keys are held where the browser holds them, by the `webcrypto` plugin in
`host/plugin-db.json`, not in a native keystore.

## Storage

Everything is under `<data-dir>/chains/<chain-id>/`, so nothing is shared
between networks:

- `apps/<app>/kv.json`: the view's own key-value store.
- `host/plugin-db.json`: plugin storage (`host:db`), already encrypted by the plugin.
- `host/client-key`: the device key `host:db` encrypts with.
- `cache/<service>/…`: plugins and views downloaded from the node. Safe to delete.

The chain id comes from the node (`/common/chainid`). With `--chain-id`, the
shell refuses to start if the node reports a different one.

## Not done

- **Other prompts.** Only the sign-in prompt exists. Any other prompt a plugin
  asks for, such as granting one app permission to act through another, is
  reported in the status bar and the call fails.
- **Creating an account** from the sign-in prompt. Only existing accounts can
  be brought onto the device.
- **A native keystore.** Private keys are stored by the `webcrypto` plugin.
- **Nothing is verified against the chain.** The node is trusted for the
  chain id and for every plugin and view it serves.
- **Views in app packages.** A view has to be uploaded by hand; psibase's
  build does not put it in the app's package.
- **The homepage alias.** On the web the `homepage` service is served from the
  network name's subdomain; the shell does not know that yet.
- **HTTP only**, no TLS, and credentialed requests (cookies) are not implemented.
- The text field appends and deletes at the end only.

## A difference from the browser to know about

psibase plugins call back into plugins that are already on the call stack
(`host:accounts` -> `accounts:query` -> `host:http` -> `host:accounts`). The
browser allows that; wasmtime, following the component model, does not. The
supervisor therefore gives a re-entered plugin a second instance for the inner
call. That behaves the same only while plugins keep no state in memory across
such a call. Today the one plugin with in-memory state is `host:db`, and
nothing it calls leads back to it. A plugin that both keeps state in memory and
gets re-entered would misbehave here and not in the browser.
