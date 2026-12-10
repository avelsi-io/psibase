use std::collections::HashMap;
use std::fmt;

#[derive(Clone, Debug, Eq, PartialEq, Hash, Ord, PartialOrd)]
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

    pub fn key(&self) -> String {
        format!("{}:{}", self.service, self.plugin)
    }
}

impl fmt::Display for PluginId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.key())
    }
}

/// Namespace → account that serves it, from the importing service's
/// dyn-ld deps. `None` when the service has none.
pub type ServiceMap = Option<HashMap<String, String>>;

#[derive(Clone, Debug)]
pub struct WasmPlugin {
    pub id: PluginId,
    pub wasm: Vec<u8>,
    pub services: ServiceMap,
}

/// Plugins that are never composed: the Supervisor provides `wasi` and
/// `supervisor`, and `host:types` stays individually instantiated because
/// its `plugin-ref` resource does not plug.
pub fn is_unplugged(id: &PluginId) -> bool {
    matches!(id.service.as_str(), "wasi" | "supervisor")
        || (id.service == "host" && id.plugin == "types")
}

/// The composite's own callstack. Tracers write their frames to it, so it is
/// never traced itself.
pub fn is_callstack_leaf(id: &PluginId) -> bool {
    id.service == "host" && id.plugin == "callstack"
}

/// Only the owners of the privileged namespaces may export them, whatever an
/// importer's service map points at.
pub fn may_export(id: &PluginId, namespace: &str) -> bool {
    match namespace {
        "supervisor" => is_callstack_leaf(id),
        "host" => id.service == "host",
        _ => true,
    }
}

/// Hook providers export a `transact-hook-*` interface. transact calls them
/// back dynamically, so they stay out of a composite unless they are its entry.
pub fn is_hook_provider_export(name: &str) -> bool {
    name.starts_with("transact-hook-")
}

/// Parse a component-model extern name (`ns:pkg/iface@version`) into
/// `(namespace, package, interface)`.
pub fn parse_extern_name(name: &str) -> Option<(String, String, String)> {
    let no_ver = name.split('@').next()?;
    let (pkg, iface) = no_ver.rsplit_once('/')?;
    let (ns, pkg_name) = pkg.split_once(':')?;
    Some((ns.to_string(), pkg_name.to_string(), iface.to_string()))
}

/// The plugin that serves `import` for an importer with `services`, the same
/// way the Supervisor resolves it for a proxied call. `None` for imports the
/// Supervisor provides itself, and for namespaces the map does not name.
pub fn resolve_import(services: &ServiceMap, import: &str) -> Option<PluginId> {
    let (ns, pkg, _) = parse_extern_name(import)?;
    match ns.as_str() {
        "wasi" => None,
        "supervisor" if pkg == "callstack" => Some(PluginId::new("host", "callstack")),
        "supervisor" => None,
        _ => {
            let service = match services {
                Some(map) => map.get(&ns)?.clone(),
                None => ns,
            };
            Some(PluginId::new(service, pkg))
        }
    }
}
