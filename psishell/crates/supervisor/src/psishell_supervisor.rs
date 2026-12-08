//! Native host for psibase plugin components.
//!
//! This plays the role the browser "supervisor" plays on the web: it loads a
//! plugin and everything it depends on, mediates every call between plugins,
//! and provides the small set of platform functions (`supervisor:bridge`) the
//! `host:*` plugins are built on. The plugins themselves are the same
//! components a node serves to browsers, unmodified.

pub mod accounts;
mod bridge;
pub mod catalog;
mod host_env;
mod node_files;
mod runtime;
mod values;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context as _, Result, bail};
use serde_json::Value;
use wasmtime::component::{Linker, Val};
use wasmtime::{AsContextMut as _, Engine, Store};

pub use catalog::{Catalog, InterfaceName, PluginId, PluginSource, ServiceMap};
use host_env::HostEnv;
pub use host_env::fetch_chain_id;
pub use node_files::NodeFiles;
use runtime::{Prepared, State};

/// A call to a function exported by a plugin.
#[derive(Clone, Debug)]
pub struct Call {
    pub service: String,
    pub plugin: String,
    pub interface: String,
    pub function: String,
    /// JSON array of arguments.
    pub params: String,
}

/// On whose behalf the host makes a call: the bottom of the call stack that
/// plugins see. Plugins cannot alter it, and every "who is asking" decision
/// they make is derived from it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    /// The app the user is looking at. Plugins know it as the active app.
    pub active_app: String,
    /// Set while the user is answering a prompt: the app that owns the prompt,
    /// which is the one making the call.
    pub prompt_app: Option<String>,
}

impl Origin {
    /// A call made by the active app's own UI.
    pub fn app(app: impl Into<String>) -> Self {
        Self {
            active_app: app.into(),
            prompt_app: None,
        }
    }

    /// A call made by `prompt_app`'s prompt, shown over `active_app`.
    pub fn prompt(active_app: impl Into<String>, prompt_app: impl Into<String>) -> Self {
        Self {
            active_app: active_app.into(),
            prompt_app: Some(prompt_app.into()),
        }
    }

    fn stack(&self) -> Vec<String> {
        let mut stack = vec![self.active_app.clone()];
        stack.extend(self.prompt_app.clone());
        stack
    }
}

/// A plugin asked for the user to be shown a prompt, which ended the call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptRequest {
    /// The app whose plugin asked, and whose prompt it therefore is.
    pub prompt_app: String,
    /// Which of that app's prompts, e.g. `connect`.
    pub prompt_name: String,
    /// The app the user was using when the prompt was requested.
    pub active_app: String,
    /// Opaque data the requesting plugin left for its prompt.
    pub context: Option<Vec<u8>>,
}

/// How a call ended, when it did not fail outright.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The function returned; this is its result as JSON.
    Done(String),
    /// The call was abandoned because the user has to answer a prompt first.
    /// Nothing the call did is kept. As on the web, the call is not resumed:
    /// whoever made it decides whether to make it again afterwards.
    Prompt(PromptRequest),
}

pub struct Config {
    /// The node's root domain, e.g. `http://psibase.localhost:8080`.
    pub root_domain: String,
    /// Where plugins come from.
    pub plugins: Plugins,
    /// Where host state for this chain is kept. Must be chain-specific.
    pub state_dir: PathBuf,
}

/// Where the supervisor gets plugin components.
pub enum Plugins {
    /// From the node, kept in this cache directory between runs. The directory
    /// must be chain-specific: two chains can serve different plugins under
    /// the same name.
    Node { cache_dir: PathBuf },
    /// From a local directory laid out as `<service>/<plugin>.wasm`, for
    /// working on plugins that are not published.
    Directory(PathBuf),
}

/// Plugins the host itself calls into, so they are loaded for every call
/// whether or not the target depends on them. Same set as the browser
/// supervisor.
const SYSTEM_PLUGINS: &[(&str, &str)] = &[
    ("accounts", "plugin"),
    ("accounts", "query"),
    ("host", "accounts"),
    ("host", "auth"),
    ("host", "prompt"),
    ("transact", "plugin"),
    ("transact", "admin"),
    ("clientdata", "plugin"),
    ("webcrypto", "plugin"),
];

pub struct Supervisor {
    catalog: Catalog,
    linker: Linker<State>,
    /// Import interfaces already defined in `linker`, and the plugin each one
    /// forwards to.
    defined: HashMap<String, PluginId>,
    prepared: HashMap<PluginId, Arc<Prepared>>,
    env: Arc<HostEnv>,
    last_trace: Vec<String>,
}

impl Supervisor {
    pub fn new(config: Config) -> Result<Self> {
        let mut engine_config = wasmtime::Config::new();
        engine_config.wasm_component_model(true);
        let engine = Engine::new(&engine_config)?;

        let source = match config.plugins {
            Plugins::Node { cache_dir } => {
                PluginSource::Node(NodeFiles::new(&config.root_domain, cache_dir)?)
            }
            Plugins::Directory(dir) => PluginSource::Directory(dir),
        };
        let catalog = Catalog::new(engine.clone(), source);

        let mut linker = Linker::new(&engine);
        wasmtime_wasi::p2::add_to_linker_sync(&mut linker).context("adding WASI to linker")?;
        bridge::add_to_linker(&mut linker).context("adding the host bridge to linker")?;

        Ok(Self {
            catalog,
            linker,
            defined: HashMap::new(),
            prepared: HashMap::new(),
            env: Arc::new(HostEnv::new(&config.root_domain, &config.state_dir)?),
            last_trace: Vec::new(),
        })
    }

    /// Every cross-plugin call made during the most recent [`Supervisor::call`],
    /// indented by depth.
    pub fn last_trace(&self) -> &[String] {
        &self.last_trace
    }

    /// Run `call` on behalf of `origin`.
    ///
    /// Each call gets a fresh store and fresh plugin instances, as in the
    /// browser: no plugin memory survives from one call to the next, and a
    /// plugin that traps cannot poison a later call.
    pub fn call(&mut self, origin: &Origin, call: &Call) -> Result<Outcome> {
        self.last_trace.clear();
        let target = PluginId::new(&call.service, &call.plugin);

        let mut roots = system_plugins();
        roots.push(target.clone());
        self.prepare(&roots)?;

        let mut store = self.new_store(origin);
        let result = self.run(&mut store, &target, call);
        self.last_trace = std::mem::take(&mut store.data_mut().trace);
        let prompt_requested = store.data().prompt_requested;
        drop(store);

        match result {
            Ok(json) => Ok(Outcome::Done(json)),
            Err(_) if prompt_requested => Ok(Outcome::Prompt(self.active_prompt(origin)?)),
            Err(error) => Err(error),
        }
    }

    /// Read back the prompt a plugin just asked for. `host:prompt` recorded it
    /// in session storage before the request unwound the call.
    fn active_prompt(&mut self, origin: &Origin) -> Result<PromptRequest> {
        self.prepare(&system_plugins())?;
        let mut store = self.new_store(origin);
        let details = bridge::host_call(
            &mut store.as_context_mut(),
            "host",
            "prompt",
            "admin",
            "get-active-prompt",
            &[],
        )
        .context("reading the requested prompt")?;

        let Some(Val::Record(fields)) = details.into_iter().next() else {
            bail!("host:prompt/admin.get-active-prompt returned an unexpected value");
        };
        let mut request = PromptRequest {
            prompt_app: String::new(),
            prompt_name: String::new(),
            active_app: String::new(),
            context: None,
        };
        for (name, value) in fields {
            match (name.as_str(), value) {
                ("prompt-app", Val::String(text)) => request.prompt_app = text,
                ("prompt-name", Val::String(text)) => request.prompt_name = text,
                ("active-app", Val::String(text)) => request.active_app = text,
                ("packed-context", Val::Option(Some(bytes))) => {
                    let Val::List(bytes) = *bytes else {
                        bail!("prompt context is not a byte list");
                    };
                    request.context = Some(
                        bytes
                            .into_iter()
                            .map(|byte| match byte {
                                Val::U8(byte) => Ok(byte),
                                _ => bail!("prompt context is not a byte list"),
                            })
                            .collect::<Result<_>>()?,
                    );
                }
                _ => {}
            }
        }
        if request.prompt_app.is_empty() || request.prompt_name.is_empty() {
            bail!("host:prompt reported an incomplete prompt");
        }
        Ok(request)
    }

    /// A store for one call. It can reach every plugin prepared so far;
    /// instances are created inside it as calls first need them.
    fn new_store(&self, origin: &Origin) -> Store<State> {
        Store::new(
            self.catalog.engine(),
            State::new(self.env.clone(), origin.stack(), self.prepared.clone()),
        )
    }

    /// Compile `roots` and everything they import, and define the host
    /// functions their imports resolve to.
    fn prepare(&mut self, roots: &[PluginId]) -> Result<()> {
        let closure = self.catalog.load_closure(roots)?;
        for id in &closure {
            if self.prepared.contains_key(id) {
                continue;
            }
            // Already looked up while loading the closure, so this is a copy
            // of the cached map, not another request.
            let services = self.catalog.service_map(&id.service)?;
            let plugin = self
                .catalog
                .get(id)
                .context("plugin missing from catalog")?;
            runtime::define_imports(
                &mut self.linker,
                plugin,
                &services,
                &mut self.defined,
                |id| self.catalog.get(id),
            )?;
        }
        for id in &closure {
            if self.prepared.contains_key(id) {
                continue;
            }
            let plugin = self
                .catalog
                .get(id)
                .context("plugin missing from catalog")?;
            let pre = self
                .linker
                .instantiate_pre(&plugin.component)
                .with_context(|| format!("linking plugin {id}"))?;
            let exports = plugin.exports.keys().cloned().collect();
            self.prepared
                .insert(id.clone(), Arc::new(Prepared { pre, exports }));
        }
        Ok(())
    }

    fn run(&mut self, store: &mut Store<State>, target: &PluginId, call: &Call) -> Result<String> {
        // The auth service of each connected account supplies the plugin that
        // produces its transaction proofs, so those have to be loaded too.
        let auth_services = bridge::host_call(
            &mut store.as_context_mut(),
            "accounts",
            "plugin",
            "admin",
            "get-auth-services",
            &[],
        )
        .context("listing auth services of connected accounts")?;
        let auth_services = match auth_services.into_iter().next() {
            Some(Val::Result(Ok(Some(services)))) => *services,
            Some(Val::Result(Err(error))) => bail!(
                "listing auth services of connected accounts: {}",
                plugin_error_message(error.as_deref())
            ),
            _ => bail!("accounts:plugin/admin.get-auth-services returned an unexpected value"),
        };
        if let Val::List(services) = auth_services {
            let mut auth_plugins = Vec::new();
            for service in services {
                if let Val::String(service) = service
                    && !service.is_empty()
                {
                    auth_plugins.push(PluginId::new(service, "plugin"));
                }
            }
            if !auth_plugins.is_empty() {
                self.prepare(&auth_plugins)?;
                store.data_mut().plugins = self.prepared.clone();
            }
        }

        let mut cx = store.as_context_mut();
        bridge::host_call(&mut cx, "transact", "admin", "admin", "start-tx", &[])
            .context("starting the transaction context")?;

        let export = runtime::export_name(cx.data(), target, &call.interface)?;
        let types = runtime::param_types(&mut cx, target, &export, &call.function)?;
        let arguments: Vec<Value> =
            serde_json::from_str(&call.params).context("params must be a JSON array")?;
        if arguments.len() != types.len() {
            bail!(
                "{target}/{}.{} takes {} argument(s), got {}",
                call.interface,
                call.function,
                types.len(),
                arguments.len()
            );
        }
        let mut params = Vec::with_capacity(arguments.len());
        for (index, (argument, ty)) in arguments.iter().zip(&types).enumerate() {
            params.push(
                values::json_to_val(argument, ty)
                    .with_context(|| format!("argument {index} of {}", call.function))?,
            );
        }

        let results = runtime::call_raw(&mut cx, target, &export, &call.function, &params)?;
        let value = match results.into_iter().next() {
            None => Value::Null,
            // A plugin-level error skips finish-tx, so nothing is submitted.
            Some(Val::Result(Err(error))) => bail!(plugin_error_message(error.as_deref())),
            Some(Val::Result(Ok(None))) => Value::Null,
            Some(Val::Result(Ok(Some(payload)))) => values::val_to_json(&payload)?,
            Some(other) => values::val_to_json(&other)?,
        };

        // Closes the transaction context; if the call scheduled actions, this is
        // where the transaction is built, signed and submitted. A transaction
        // the chain rejects is reported here, as the error half of the result.
        let finished = bridge::host_call(&mut cx, "transact", "admin", "admin", "finish-tx", &[])
            .context("finishing the transaction context")?;
        if let Some(Val::Result(Err(error))) = finished.into_iter().next() {
            bail!(plugin_error_message(error.as_deref()));
        }

        Ok(value.to_string())
    }
}

fn system_plugins() -> Vec<PluginId> {
    SYSTEM_PLUGINS
        .iter()
        .map(|(service, plugin)| PluginId::new(*service, *plugin))
        .collect()
}

/// Render the error half of a plugin's `result` for display. Usually a
/// `host:types/types.error` record; some functions return a list of
/// `(subject, error)` pairs instead.
fn plugin_error_message(error: Option<&Val>) -> String {
    let fields = match error {
        Some(Val::Record(fields)) => fields,
        Some(Val::String(text)) => return text.clone(),
        Some(Val::List(items)) if !items.is_empty() => {
            return items
                .iter()
                .map(|item| plugin_error_message(Some(item)))
                .collect::<Vec<_>>()
                .join("; ");
        }
        Some(Val::Tuple(parts)) => {
            return parts
                .iter()
                .map(|part| plugin_error_message(Some(part)))
                .collect::<Vec<_>>()
                .join(": ");
        }
        _ => return "plugin returned an error".to_string(),
    };
    let mut message = String::new();
    let mut producer = String::new();
    for (name, value) in fields {
        match (name.as_str(), value) {
            ("message", Val::String(text)) => message = text.clone(),
            ("producer", Val::Record(parts)) => {
                producer = parts
                    .iter()
                    .filter_map(|(_, part)| match part {
                        Val::String(text) => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join(":");
            }
            _ => {}
        }
    }
    if producer.is_empty() {
        message
    } else {
        format!("{producer}: {message}")
    }
}
