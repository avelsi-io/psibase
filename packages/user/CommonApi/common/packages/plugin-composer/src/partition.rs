use std::collections::{HashMap, HashSet, VecDeque};

use anyhow::{Context, Result};
use wac_graph::types::Package;
use wac_graph::CompositionGraph;

use crate::ids::{
    is_hook_provider_export, is_unplugged, may_export, parse_extern_name, plugin_id_from_extern,
    PluginId, WasmPlugin,
};

#[derive(Clone, Debug)]
pub struct PluginMeta {
    pub id: PluginId,
    /// WIT `ns:pkg` identities taken from the component's exports.
    /// Chain account can differ (e.g. `perms` serves `permissions:plugin`).
    pub wit_ids: Vec<PluginId>,
    pub imports: Vec<String>,
    pub exports: Vec<String>,
}

impl PluginMeta {
    fn is_hook_provider(&self) -> bool {
        self.exports.iter().any(|e| is_hook_provider_export(e))
    }
}

fn wit_ids_from_externs(names: &[String]) -> Vec<PluginId> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for name in names {
        if let Some(id) = plugin_id_from_extern(name) {
            if seen.insert(id.clone()) {
                out.push(id);
            }
        }
    }
    out
}

fn wit_to_chain(metas: &HashMap<PluginId, PluginMeta>) -> HashMap<PluginId, PluginId> {
    let mut map = HashMap::new();
    for meta in metas.values() {
        map.insert(meta.id.clone(), meta.id.clone());
        for wit in &meta.wit_ids {
            if may_export(&meta.id, &wit.service) {
                map.insert(wit.clone(), meta.id.clone());
            }
        }
    }
    map
}

fn resolve_wit_dep(import: &str, by_wit: &HashMap<PluginId, PluginId>) -> Option<PluginId> {
    let wit = plugin_id_from_extern(import)?;
    by_wit.get(&wit).cloned()
}

pub fn inspect_plugin(plugin: &WasmPlugin) -> Result<PluginMeta> {
    let mut graph = CompositionGraph::new();
    let pkg = Package::from_bytes(
        &plugin.id.key(),
        None,
        plugin.wasm.clone(),
        graph.types_mut(),
    )
    .with_context(|| format!("failed to parse {}", plugin.id))?;
    let world = &graph.types()[pkg.ty()];
    let exports: Vec<String> = world.exports.keys().cloned().collect();
    Ok(PluginMeta {
        id: plugin.id.clone(),
        wit_ids: wit_ids_from_externs(&exports),
        imports: world.imports.keys().cloned().collect(),
        exports,
    })
}

fn inspect_all(plugins: &[WasmPlugin]) -> Result<HashMap<PluginId, PluginMeta>> {
    plugins
        .iter()
        .map(|p| inspect_plugin(p).map(|m| (p.id.clone(), m)))
        .collect()
}

fn is(id: &PluginId, service: &str, plugin: &str) -> bool {
    id.service == service && id.plugin == plugin
}

/// Compose-time privilege. A composite binds each Supervisor import once
/// for all its members, so which member may import it is decided here.
fn check_wiring_policy(compose: &[PluginId], metas: &HashMap<PluginId, PluginMeta>) -> Result<()> {
    for id in compose {
        for import in &metas[id].imports {
            let Some((ns, pkg, iface)) = parse_extern_name(import) else {
                continue;
            };
            let allowed = match (ns.as_str(), pkg.as_str(), iface.as_str()) {
                ("supervisor", "bridge", _) => id.service == "host",
                ("supervisor", "callstack", "read") => is(id, "host", "client"),
                ("supervisor", "callstack", _) => false,
                ("host", "auth", _) => is(id, "host", "http") || is(id, "host", "login"),
                _ => true,
            };
            if !allowed {
                anyhow::bail!("{id} may not import {import}");
            }
        }
        for export in &metas[id].exports {
            if let Some((ns, _, _)) = parse_extern_name(export) {
                if !may_export(id, &ns) {
                    anyhow::bail!("{id} may not export {export}");
                }
            }
        }
    }
    Ok(())
}

/// WIT import closure of `entry`, minus unplugged plugins and hook
/// providers other than `entry` itself. Plugins in the closure whose wasm
/// is not in `plugins` stay out (their imports remain open).
pub fn partition(entry: &PluginId, plugins: &[WasmPlugin]) -> Result<Vec<PluginId>> {
    let metas = inspect_all(plugins)?;
    if !metas.contains_key(entry) {
        anyhow::bail!("entry plugin {entry} is not in the provided plugin list");
    }
    let by_wit = wit_to_chain(&metas);

    let mut compose = Vec::new();
    let mut seen = HashSet::new();
    let mut queue = VecDeque::from([entry.clone()]);
    while let Some(id) = queue.pop_front() {
        if !seen.insert(id.clone()) || is_unplugged(&id) {
            continue;
        }
        let Some(meta) = metas.get(&id) else {
            continue;
        };
        if &id != entry && meta.is_hook_provider() {
            continue;
        }
        compose.push(id);
        for import in &meta.imports {
            if let Some(dep) = resolve_wit_dep(import, &by_wit) {
                queue.push_back(dep);
            }
        }
    }
    check_wiring_policy(&compose, &metas)?;
    Ok(compose)
}

fn in_set_deps(
    id: &PluginId,
    metas: &HashMap<PluginId, PluginMeta>,
    by_wit: &HashMap<PluginId, PluginId>,
    set: &HashSet<PluginId>,
) -> HashSet<PluginId> {
    let Some(meta) = metas.get(id) else {
        return HashSet::new();
    };
    meta.imports
        .iter()
        .filter_map(|import| resolve_wit_dep(import, by_wit))
        .filter(|dep| dep != id && set.contains(dep))
        .collect()
}

fn visit_back_edges(
    id: &PluginId,
    deps: &HashMap<PluginId, HashSet<PluginId>>,
    color: &mut HashMap<PluginId, u8>,
    back: &mut HashSet<(PluginId, PluginId)>,
) {
    color.insert(id.clone(), 1);
    if let Some(ds) = deps.get(id) {
        for dep in ds {
            match color.get(dep).copied().unwrap_or(0) {
                1 => {
                    back.insert((id.clone(), dep.clone()));
                }
                0 => visit_back_edges(dep, deps, color, back),
                _ => {}
            }
        }
    }
    color.insert(id.clone(), 2);
}

/// Dependency order for `compose_set`, plus the WIT imports that close a
/// cycle. Those edges stay dynamically linked; only the remaining DAG is
/// wired statically.
pub fn dag_order(
    compose_set: &[PluginId],
    plugins: &[WasmPlugin],
) -> Result<(Vec<PluginId>, HashSet<(PluginId, PluginId)>)> {
    let set: HashSet<_> = compose_set.iter().cloned().collect();
    let members: Vec<_> = plugins
        .iter()
        .filter(|p| set.contains(&p.id))
        .cloned()
        .collect();
    let metas = inspect_all(&members)?;
    let by_wit = wit_to_chain(&metas);

    let deps: HashMap<PluginId, HashSet<PluginId>> = compose_set
        .iter()
        .map(|id| (id.clone(), in_set_deps(id, &metas, &by_wit, &set)))
        .collect();

    let mut color = HashMap::new();
    let mut back = HashSet::new();
    for id in compose_set {
        if color.get(id).copied().unwrap_or(0) == 0 {
            visit_back_edges(id, &deps, &mut color, &mut back);
        }
    }

    let mut incoming: HashMap<PluginId, usize> =
        compose_set.iter().cloned().map(|id| (id, 0)).collect();
    let mut outgoing: HashMap<PluginId, Vec<PluginId>> = compose_set
        .iter()
        .cloned()
        .map(|id| (id, Vec::new()))
        .collect();
    for id in compose_set {
        for dep in &deps[id] {
            if back.contains(&(id.clone(), dep.clone())) {
                continue;
            }
            outgoing.get_mut(dep).unwrap().push(id.clone());
            *incoming.get_mut(id).unwrap() += 1;
        }
    }

    let mut ready: Vec<_> = incoming
        .iter()
        .filter(|(_, n)| **n == 0)
        .map(|(id, _)| id.clone())
        .collect();
    ready.sort();
    let mut order = Vec::new();
    while let Some(id) = ready.pop() {
        order.push(id.clone());
        for child in outgoing.remove(&id).unwrap_or_default() {
            let n = incoming.get_mut(&child).unwrap();
            *n -= 1;
            if *n == 0 {
                ready.push(child);
                ready.sort();
            }
        }
    }
    if order.len() != compose_set.len() {
        anyhow::bail!("compose set is not a DAG after removing back edges");
    }
    Ok((order, back))
}
