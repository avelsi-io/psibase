use anyhow::{Context, Result};
use wac_graph::{CompositionGraph, EncodeOptions};

use crate::compose::{package_externs, plug, register, Externs};
use crate::tracer::make_tracer;

/// Plug `plugin_wasm` into its generated tracer. Tracer imports that the
/// plugin exports are satisfied by the plugin; everything else (the plugin's
/// own imports and supervisor:callstack/write) stays an import of the result.
pub fn wrap(plugin_wasm: &[u8], service: &str) -> Result<Vec<u8>> {
    let tracer_wasm = make_tracer(plugin_wasm, service).context("generate tracer")?;

    let mut graph = CompositionGraph::new();
    let plugin = register(&mut graph, "plugin", plugin_wasm)?;
    let tracer = register(&mut graph, "tracer", &tracer_wasm)?;
    plug(&mut graph, plugin, tracer)?;

    for name in package_externs(&graph, tracer, Externs::Exports)? {
        let alias = graph.alias_instance_export(tracer, &name)?;
        graph.export(alias, &name)?;
    }

    graph
        .encode(EncodeOptions::default())
        .context("encode wrapped plugin")
}
