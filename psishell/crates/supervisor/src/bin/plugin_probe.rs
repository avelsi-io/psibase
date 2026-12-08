//! Inspect and run psibase plugin components under wasmtime, without the UI.
//!
//! usage:
//!   plugin-probe <plugins> inventory [service:plugin]
//!   plugin-probe <plugins> call <node-url> <state-dir> <origin> <service:plugin> <interface> <function> [json-args]
//!
//! `<plugins>` is where plugins come from: a node's address
//! (`http://psibase.localhost:8080`) to fetch them, or a directory laid out as
//! `<service>/<plugin>.wasm`.
//!
//! `<origin>` is the app the call is made for, e.g. `tokens`. Write
//! `tokens/host` to call as the `host` app's prompt shown over `tokens`.

use std::collections::BTreeSet;
use std::path::PathBuf;

use anyhow::{Context as _, Result, bail};
use psishell_supervisor::{
    Call, Catalog, Config, InterfaceName, NodeFiles, Origin, Outcome, PluginId, PluginSource,
    Plugins, Supervisor,
};
use wasmtime::Engine;

const USAGE: &str = "\
usage:
  plugin-probe <plugins> inventory [service:plugin]
  plugin-probe <plugins> call <node-url> <state-dir> <origin> <service:plugin> <interface> <function> [json-args]

<plugins> is a node address (http://psibase.localhost:8080) to fetch plugins
from, or a directory laid out as <service>/<plugin>.wasm.
<origin> is the calling app (tokens), or active-app/prompt-app (tokens/host).";

fn is_node_address(text: &str) -> bool {
    text.starts_with("http://") || text.starts_with("https://")
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let plugins = args.next().context(USAGE)?;
    let command = args.next().context(USAGE)?;

    match command.as_str() {
        "inventory" => {
            let source = if is_node_address(&plugins) {
                // Revalidated against the node on every use, so sharing one
                // cache between runs is safe.
                let cache_dir = std::env::temp_dir().join("psishell-probe-cache");
                PluginSource::Node(NodeFiles::new(&plugins, cache_dir)?)
            } else {
                PluginSource::Directory(PathBuf::from(plugins))
            };
            inventory(source, args.next().as_deref())
        }
        "call" => {
            let mut next = || args.next().context(USAGE);
            let root_domain = next()?;
            let state_dir = PathBuf::from(next()?);
            let origin = next()?;
            let origin = match origin.split_once('/') {
                Some((active_app, prompt_app)) => Origin::prompt(active_app, prompt_app),
                None => Origin::app(origin),
            };
            let target = parse_plugin_id(&next()?)?;
            let interface = next()?;
            let function = next()?;
            let params = args.next().unwrap_or_else(|| "[]".to_string());
            let plugins = if is_node_address(&plugins) {
                Plugins::Node {
                    cache_dir: state_dir.join("cache"),
                }
            } else {
                Plugins::Directory(PathBuf::from(plugins))
            };
            call(
                Config {
                    root_domain,
                    plugins,
                    state_dir,
                },
                &origin,
                Call {
                    service: target.service,
                    plugin: target.plugin,
                    interface,
                    function,
                    params,
                },
            )
        }
        _ => bail!("unknown command {command}\n{USAGE}"),
    }
}

fn parse_plugin_id(text: &str) -> Result<PluginId> {
    let (service, plugin) = text
        .split_once(':')
        .with_context(|| format!("expected service:plugin, got {text}"))?;
    Ok(PluginId::new(service, plugin))
}

/// Run one plugin call the way the shell would, and show every cross-plugin
/// call it caused.
fn call(config: Config, origin: &Origin, call: Call) -> Result<()> {
    let mut supervisor = Supervisor::new(config)?;
    let started = std::time::Instant::now();
    let outcome = supervisor.call(origin, &call);
    let elapsed = started.elapsed();

    println!(
        "call trace ({} cross-plugin calls):",
        supervisor.last_trace().len()
    );
    for line in supervisor.last_trace() {
        println!("  {line}");
    }
    println!("\nelapsed: {elapsed:.2?} (includes compiling the plugins)");
    match outcome {
        Ok(Outcome::Done(json)) => println!("result: {json}"),
        Ok(Outcome::Prompt(prompt)) => println!(
            "prompt requested: {:?} of app {:?} (active app {:?})",
            prompt.prompt_name, prompt.prompt_app, prompt.active_app
        ),
        Err(error) => println!("error: {error:#}"),
    }
    Ok(())
}

/// Load a plugin's whole dependency closure (or everything in a directory)
/// and print what each component needs from the host and from other plugins.
fn inventory(source: PluginSource, root: Option<&str>) -> Result<()> {
    let mut engine_config = wasmtime::Config::new();
    engine_config.wasm_component_model(true);
    let mut catalog = Catalog::new(Engine::new(&engine_config)?, source);

    let ids = match root {
        Some(root) => {
            let root = parse_plugin_id(root)?;
            catalog.load_closure(&[root])?
        }
        None => {
            let mut loaded = Vec::new();
            for id in catalog.available()? {
                match catalog.load(&id) {
                    Ok(_) => loaded.push(id),
                    Err(error) => println!("SKIP {id}: {error:#}"),
                }
            }
            loaded
        }
    };

    let mut host_functions = BTreeSet::new();
    let mut wasi_interfaces = BTreeSet::new();
    let mut resource_imports = BTreeSet::new();
    let mut dynamic_imports = BTreeSet::new();

    for id in &ids {
        let services = catalog.service_map(&id.service)?;
        let plugin = catalog.get(id).context("plugin not loaded")?;
        let dependencies = plugin.dependencies(&services);
        println!(
            "{id}: {} export interface(s), depends on [{}]",
            plugin.exports.len(),
            dependencies
                .iter()
                .map(|d| d.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
        for (name, shape) in &plugin.imports {
            let Some(interface) = InterfaceName::parse(name) else {
                println!("    unparsed import {name}");
                continue;
            };
            if interface.namespace == "wasi" {
                wasi_interfaces.insert(name.clone());
            } else if interface.namespace == "supervisor" {
                for function in &shape.functions {
                    host_functions.insert(format!("{name}.{function}"));
                }
            } else {
                for resource in &shape.resources {
                    resource_imports.insert(format!("{name}.{resource}  (imported by {id})"));
                }
                for function in &shape.dynamic_functions {
                    dynamic_imports.insert(format!("{name}.{function}  (imported by {id})"));
                }
            }
        }
    }

    println!("\n{} plugin(s) loaded", ids.len());
    println!("\nWASI interfaces used:");
    for name in &wasi_interfaces {
        println!("    {name}");
    }
    println!("\nHost (supervisor:*) functions used:");
    for name in &host_functions {
        println!("    {name}");
    }
    println!("\nResources imported across plugins:");
    for name in &resource_imports {
        println!("    {name}");
    }
    println!("\nDynamically linked functions:");
    for name in &dynamic_imports {
        println!("    {name}");
    }
    Ok(())
}
