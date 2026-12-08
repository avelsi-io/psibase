//! Finding plugin components and reading their interfaces.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::path::PathBuf;

use anyhow::{Context as _, Result};
use wasmtime::Engine;
use wasmtime::component::Component;
use wasmtime::component::types::{ComponentItem, Type};

use crate::node_files::NodeFiles;

/// A plugin is identified by the service account that serves it and its name
/// within that service, e.g. `tokens:plugin` or `host:client`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PluginId {
    pub service: String,
    pub plugin: String,
}

impl PluginId {
    pub fn new(service: impl Into<String>, plugin: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            plugin: plugin.into(),
        }
    }
}

impl fmt::Display for PluginId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.service, self.plugin)
    }
}

/// A WIT interface name of the form `namespace:package/interface`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct InterfaceName {
    pub namespace: String,
    pub package: String,
    pub interface: String,
}

impl InterfaceName {
    /// Parses `namespace:package/interface`, ignoring any `@version` suffix.
    pub fn parse(name: &str) -> Option<Self> {
        let name = name.split('@').next()?;
        let (namespace, rest) = name.split_once(':')?;
        let (package, interface) = rest.split_once('/')?;
        Some(Self {
            namespace: namespace.to_string(),
            package: package.to_string(),
            interface: interface.to_string(),
        })
    }

    /// Whether the host itself provides this interface, rather than a plugin.
    pub fn is_host_provided(&self) -> bool {
        self.namespace == "wasi" || self.namespace == "supervisor"
    }
}

impl fmt::Display for InterfaceName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}/{}", self.namespace, self.package, self.interface)
    }
}

/// What one interface (imported or exported) contains.
#[derive(Clone, Debug, Default)]
pub struct InterfaceShape {
    pub functions: Vec<String>,
    pub resources: Vec<String>,
    /// Functions whose target plugin is chosen at run time: their first
    /// parameter is an owned `plugin-ref` naming the plugin to call.
    pub dynamic_functions: BTreeSet<String>,
}

/// A compiled plugin and the shape of its imports and exports.
pub struct LoadedPlugin {
    pub id: PluginId,
    pub component: Component,
    /// Keyed by the full import name as it appears in the component.
    pub imports: BTreeMap<String, InterfaceShape>,
    pub exports: BTreeMap<String, InterfaceShape>,
}

impl LoadedPlugin {
    /// The plugins this one calls into, derived from its imports the same way
    /// the browser supervisor does: `namespace:package/…` is plugin `package`
    /// of the service that `namespace` maps to.
    pub fn dependencies(&self, services: &ServiceMap) -> BTreeSet<PluginId> {
        self.imports
            .keys()
            .filter_map(|name| InterfaceName::parse(name))
            .filter(|name| !name.is_host_provided())
            .map(|name| services.plugin_for(&name))
            .collect()
    }
}

/// Maps WIT namespaces to service accounts where the two differ, e.g.
/// `permissions` -> `perms`. Unmapped namespaces are their own service.
#[derive(Clone, Debug, Default)]
pub struct ServiceMap(pub HashMap<String, String>);

impl ServiceMap {
    pub fn plugin_for(&self, interface: &InterfaceName) -> PluginId {
        let service = self
            .0
            .get(&interface.namespace)
            .unwrap_or(&interface.namespace);
        PluginId::new(service.clone(), interface.package.clone())
    }
}

/// Where plugin components come from.
pub enum PluginSource {
    /// The node, at `http://<service>.<root>/<plugin>.wasm`, cached locally.
    /// Namespaces are resolved by the chain's `dyn-ld` service.
    Node(NodeFiles),
    /// A directory laid out like the node's paths,
    /// `<dir>/<service>/<plugin>.wasm`, for working on plugins that are not
    /// published. Namespaces are resolved from the package metadata in
    /// `<dir>/_meta` (see `scripts/collect-plugins.sh`).
    Directory(PathBuf),
}

/// The plugins loaded so far, and where to get more.
pub struct Catalog {
    engine: Engine,
    source: PluginSource,
    loaded: HashMap<PluginId, LoadedPlugin>,
    /// Namespace maps already looked up, by importing service.
    service_maps: HashMap<String, ServiceMap>,
}

impl Catalog {
    pub fn new(engine: Engine, source: PluginSource) -> Self {
        Self {
            engine,
            source,
            loaded: HashMap::new(),
            service_maps: HashMap::new(),
        }
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    /// How `service`'s plugins' imports map to services. Looked up once per
    /// service.
    pub fn service_map(&mut self, service: &str) -> Result<ServiceMap> {
        // A directory has one map for everything in it.
        let key = match &self.source {
            PluginSource::Node(_) => service,
            PluginSource::Directory(_) => "",
        };
        if let Some(map) = self.service_maps.get(key) {
            return Ok(map.clone());
        }
        let map = match &self.source {
            PluginSource::Node(files) => node_service_map(files, service)?,
            PluginSource::Directory(root) => directory_service_map(root)?,
        };
        self.service_maps.insert(key.to_string(), map.clone());
        Ok(map)
    }

    /// Every plugin in the source, without loading anything. Only a directory
    /// can be listed.
    pub fn available(&self) -> Result<Vec<PluginId>> {
        let PluginSource::Directory(root) = &self.source else {
            anyhow::bail!("a node cannot list its plugins; name one");
        };
        let mut ids = Vec::new();
        let services = std::fs::read_dir(root)
            .with_context(|| format!("reading plugin directory {}", root.display()))?;
        for service in services {
            let service = service?;
            if !service.file_type()?.is_dir() || service.file_name() == "_meta" {
                continue;
            }
            for file in std::fs::read_dir(service.path())? {
                let path = file?.path();
                if path.extension().and_then(|e| e.to_str()) != Some("wasm") {
                    continue;
                }
                if let (Some(service), Some(plugin)) = (
                    service.file_name().to_str(),
                    path.file_stem().and_then(|s| s.to_str()),
                ) {
                    ids.push(PluginId::new(service, plugin));
                }
            }
        }
        ids.sort();
        Ok(ids)
    }

    /// Get (once), compile and return the plugin.
    pub fn load(&mut self, id: &PluginId) -> Result<&LoadedPlugin> {
        if !self.loaded.contains_key(id) {
            let file = format!("{}.wasm", id.plugin);
            let path = match &self.source {
                PluginSource::Node(files) => files
                    .fetch(&id.service, &file)
                    .with_context(|| format!("fetching plugin {id}"))?
                    .with_context(|| format!("the {} service has no plugin {file}", id.service))?,
                PluginSource::Directory(root) => root.join(&id.service).join(&file),
            };
            let component = Component::from_file(&self.engine, &path)
                .with_context(|| format!("loading plugin {id} from {}", path.display()))?;
            let ty = component.component_type();
            let imports = interface_shapes(&self.engine, ty.imports(&self.engine));
            let exports = interface_shapes(&self.engine, ty.exports(&self.engine));
            self.loaded.insert(
                id.clone(),
                LoadedPlugin {
                    id: id.clone(),
                    component,
                    imports,
                    exports,
                },
            );
        }
        Ok(&self.loaded[id])
    }

    pub fn get(&self, id: &PluginId) -> Option<&LoadedPlugin> {
        self.loaded.get(id)
    }

    /// Load `roots` and everything they transitively import. Returns the ids
    /// in the closure, sorted.
    pub fn load_closure(&mut self, roots: &[PluginId]) -> Result<Vec<PluginId>> {
        let mut closure = BTreeSet::new();
        let mut pending: Vec<PluginId> = roots.to_vec();
        while let Some(id) = pending.pop() {
            if !closure.insert(id.clone()) {
                continue;
            }
            let services = self.service_map(&id.service)?;
            let dependencies = self.load(&id)?.dependencies(&services);
            pending.extend(dependencies);
        }
        Ok(closure.into_iter().collect())
    }
}

/// Ask the chain's `dyn-ld` service which services `service` links against.
fn node_service_map(files: &NodeFiles, service: &str) -> Result<ServiceMap> {
    #[derive(serde::Deserialize)]
    struct Data {
        #[serde(rename = "depsFor")]
        deps_for: Option<DepsFor>,
    }
    #[derive(serde::Deserialize)]
    struct DepsFor {
        deps: Vec<Dep>,
    }
    #[derive(serde::Deserialize)]
    struct Dep {
        name: String,
        service: String,
    }

    // The name goes into the query text; only plain account names may.
    crate::node_files::validate_service(service)?;
    let query =
        format!("query {{ depsFor(service: \"{service}\") {{ deps {{ name service }} }} }}");
    let data: Data = serde_json::from_value(files.graphql("dyn-ld", &query)?)
        .with_context(|| format!("unexpected dyn-ld reply for {service}"))?;
    Ok(ServiceMap(
        data.deps_for
            .map(|deps| deps.deps)
            .unwrap_or_default()
            .into_iter()
            .map(|dep| (dep.name, dep.service))
            .collect(),
    ))
}

/// The namespace-to-service aliases declared by the packages in a directory:
/// the `exports` list of each `<root>/_meta/<Package>.json`.
fn directory_service_map(root: &std::path::Path) -> Result<ServiceMap> {
    #[derive(serde::Deserialize)]
    struct Meta {
        #[serde(default)]
        exports: Vec<Export>,
    }
    #[derive(serde::Deserialize)]
    struct Export {
        name: String,
        service: String,
    }

    let mut map = HashMap::new();
    let meta_dir = root.join("_meta");
    let entries = match std::fs::read_dir(&meta_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ServiceMap::default());
        }
        Err(error) => {
            return Err(error).with_context(|| format!("reading {}", meta_dir.display()));
        }
    };
    for entry in entries {
        let path = entry?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let meta: Meta = serde_json::from_slice(&std::fs::read(&path)?)
            .with_context(|| format!("parsing {}", path.display()))?;
        for export in meta.exports {
            map.insert(export.name, export.service);
        }
    }
    Ok(ServiceMap(map))
}

fn interface_shapes<'a>(
    engine: &Engine,
    items: impl Iterator<Item = (&'a str, ComponentItem)>,
) -> BTreeMap<String, InterfaceShape> {
    let mut shapes = BTreeMap::new();
    for (name, item) in items {
        let ComponentItem::ComponentInstance(instance) = item else {
            continue;
        };
        let mut shape = InterfaceShape::default();
        let mut takes_owned_resource_first = Vec::new();
        for (export, item) in instance.exports(engine) {
            match item {
                ComponentItem::ComponentFunc(function) => {
                    let first_is_owned_resource =
                        matches!(function.params().next(), Some((_, Type::Own(_))));
                    // Resource methods are named `[method]type.name` and the like.
                    if first_is_owned_resource && !export.starts_with('[') {
                        takes_owned_resource_first.push(export.to_string());
                    }
                    shape.functions.push(export.to_string());
                }
                ComponentItem::Resource(_) => shape.resources.push(export.to_string()),
                _ => {}
            }
        }
        // Same rule as the browser supervisor's component parser, as closely as
        // wasmtime's type reflection allows: resource types carry no name here,
        // so the interface must also bring a `plugin-ref` resource into scope.
        if shape
            .resources
            .iter()
            .any(|resource| resource == "plugin-ref")
        {
            shape.dynamic_functions = takes_owned_resource_first.into_iter().collect();
        }
        shapes.insert(name.to_string(), shape);
    }
    shapes
}
