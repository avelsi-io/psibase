use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use wac_graph::types::{are_semver_compatible, Package, SubtypeChecker};
use wac_graph::{CompositionGraph, EncodeOptions, NodeId};

use crate::ids::{is_callstack_leaf, PluginId, WasmPlugin};
use crate::partition::{dag_order, partition};
use crate::tracer::{exports_functions, make_tracer};

#[derive(Clone, Debug)]
pub struct ComposeResult {
    pub wasm: Vec<u8>,
    pub compose_set: Vec<PluginId>,
}

/// Compose `entry`'s import closure into one component. Every member is
/// plugged into its generated tracer, and every member's exports are
/// re-exported from its tracer so calls from outside the composite are
/// traced too. The callstack leaf, when present, is untraced and comes
/// first so every tracer's frames go to it.
pub fn compose(entry: &PluginId, plugins: &[WasmPlugin]) -> Result<ComposeResult> {
    let compose_set = partition(entry, plugins)?;
    let by_id: HashMap<_, _> = plugins.iter().map(|p| (p.id.clone(), p)).collect();
    let (mut order, back_edges) = dag_order(&compose_set, plugins)?;
    order.sort_by_key(|id| !is_callstack_leaf(id));

    let mut graph = CompositionGraph::new();
    let mut providers: HashMap<PluginId, NodeId> = HashMap::new();
    for id in &order {
        let wasm = &by_id[id].wasm;
        let inst = register(&mut graph, &id.key(), wasm)?;
        let provider = if !is_callstack_leaf(id) && exports_functions(wasm)? {
            let tracer = make_tracer(wasm, &id.service)
                .with_context(|| format!("generate tracer for {id}"))?;
            let tinst = register(&mut graph, &format!("tracer:{}", id.key()), &tracer)?;
            plug(&mut graph, inst, tinst)?;
            tinst
        } else {
            inst
        };
        providers.insert(id.clone(), provider);
        wire_from_providers(&mut graph, inst, &providers, id, &back_edges)?;
        if provider != inst {
            wire_from_providers(&mut graph, provider, &providers, id, &back_edges)?;
        }
    }

    let mut exported = HashSet::new();
    for id in &order {
        let node = providers[id];
        for name in package_externs(&graph, node, Externs::Exports)? {
            if exported.insert(name.clone()) {
                let alias = graph.alias_instance_export(node, &name)?;
                graph.export(alias, &name)?;
            }
        }
    }

    let wasm = graph
        .encode(EncodeOptions::default())
        .context("encode composition graph")?;
    Ok(ComposeResult { wasm, compose_set })
}

pub(crate) fn register(graph: &mut CompositionGraph, name: &str, wasm: &[u8]) -> Result<NodeId> {
    let pkg = Package::from_bytes(name, None, wasm.to_vec(), graph.types_mut())
        .with_context(|| format!("register {name}"))?;
    let pkg_id = graph.register_package(pkg)?;
    Ok(graph.instantiate(pkg_id))
}

pub(crate) enum Externs {
    Imports,
    Exports,
}

pub(crate) fn package_externs(
    graph: &CompositionGraph,
    node: NodeId,
    which: Externs,
) -> Result<Vec<String>> {
    let pkg = graph[node].package().context("node has no package")?;
    let world = &graph.types()[graph[pkg].ty()];
    let names = match which {
        Externs::Imports => world.imports.keys(),
        Externs::Exports => world.exports.keys(),
    };
    Ok(names.cloned().collect())
}

/// Satisfy every `socket` import that `plug` exports under the same name.
pub(crate) fn plug(graph: &mut CompositionGraph, plug: NodeId, socket: NodeId) -> Result<()> {
    let plug_exports = package_externs(graph, plug, Externs::Exports)?;
    for name in package_externs(graph, socket, Externs::Imports)? {
        if plug_exports.contains(&name) && !try_wire(graph, plug, socket, &name)? {
            anyhow::bail!("plugin export {name} does not match tracer import");
        }
    }
    Ok(())
}

fn wire_from_providers(
    graph: &mut CompositionGraph,
    consumer: NodeId,
    providers: &HashMap<PluginId, NodeId>,
    consumer_id: &PluginId,
    back_edges: &HashSet<(PluginId, PluginId)>,
) -> Result<()> {
    let already: HashSet<String> = graph
        .get_instantiation_arguments(consumer)
        .map(|(n, _)| n.to_string())
        .collect();
    for import_name in package_externs(graph, consumer, Externs::Imports)? {
        if already.contains(&import_name) {
            continue;
        }
        for (provider_id, provider_node) in providers {
            if provider_id == consumer_id
                || back_edges.contains(&(consumer_id.clone(), provider_id.clone()))
            {
                continue;
            }
            if try_wire(graph, *provider_node, consumer, &import_name)? {
                break;
            }
        }
    }
    Ok(())
}

fn try_wire(
    graph: &mut CompositionGraph,
    provider: NodeId,
    consumer: NodeId,
    import_name: &str,
) -> Result<bool> {
    let Some(provider_pkg) = graph[provider].package() else {
        return Ok(false);
    };
    let exports = &graph.types()[graph[provider_pkg].ty()].exports;
    let matching = exports
        .get_key_value(import_name)
        .map(|(n, ty)| (n.clone(), *ty))
        .or_else(|| {
            exports
                .iter()
                .find(|(export_name, _)| are_semver_compatible(export_name, import_name))
                .map(|(n, ty)| (n.clone(), *ty))
        });
    let Some((export_name, plug_ty)) = matching else {
        return Ok(false);
    };

    let Some(consumer_pkg) = graph[consumer].package() else {
        return Ok(false);
    };
    let Some(socket_ty) = graph.types()[graph[consumer_pkg].ty()]
        .imports
        .get(import_name)
        .copied()
    else {
        return Ok(false);
    };

    let mut cache = Default::default();
    if SubtypeChecker::new(&mut cache)
        .is_subtype(plug_ty, graph.types(), socket_ty, graph.types())
        .is_err()
    {
        return Ok(false);
    }

    let alias = graph.alias_instance_export(provider, &export_name)?;
    Ok(graph
        .set_instantiation_argument(consumer, import_name, alias)
        .is_ok())
}
