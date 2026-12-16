use anyhow::{Context, Result};
use wac_graph::types::{Package, SubtypeChecker};
use wac_graph::{CompositionGraph, EncodeOptions, NodeId};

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

    let tracer_pkg = graph[tracer].package().context("tracer has no package")?;
    let exports: Vec<String> = graph.types()[graph[tracer_pkg].ty()]
        .exports
        .keys()
        .cloned()
        .collect();
    for name in exports {
        let alias = graph.alias_instance_export(tracer, &name)?;
        graph.export(alias, &name)?;
    }

    graph
        .encode(EncodeOptions::default())
        .context("encode wrapped plugin")
}

fn register(graph: &mut CompositionGraph, name: &str, wasm: &[u8]) -> Result<NodeId> {
    let pkg = Package::from_bytes(name, None, wasm.to_vec(), graph.types_mut())
        .with_context(|| format!("register {name}"))?;
    let pkg_id = graph.register_package(pkg)?;
    Ok(graph.instantiate(pkg_id))
}

fn plug(graph: &mut CompositionGraph, plug: NodeId, socket: NodeId) -> Result<()> {
    let plug_pkg = graph[plug].package().context("plug has no package")?;
    let socket_pkg = graph[socket].package().context("socket has no package")?;
    let plug_exports = graph.types()[graph[plug_pkg].ty()].exports.clone();
    let socket_imports = graph.types()[graph[socket_pkg].ty()].imports.clone();

    for (name, socket_ty) in socket_imports {
        let Some(plug_ty) = plug_exports.get(&name) else {
            continue;
        };
        let mut cache = Default::default();
        SubtypeChecker::new(&mut cache)
            .is_subtype(*plug_ty, graph.types(), socket_ty, graph.types())
            .with_context(|| format!("plugin export {name} does not match tracer import"))?;
        let alias = graph.alias_instance_export(plug, &name)?;
        graph.set_instantiation_argument(socket, &name, alias)?;
    }
    Ok(())
}
