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

#[derive(Clone, Debug)]
pub struct WasmPlugin {
    pub id: PluginId,
    pub wasm: Vec<u8>,
}

/// Plugins that are never composed: the Supervisor provides `wasi` and
/// `supervisor`, and `host:types` stays individually instantiated because
/// its `plugin-ref` resource does not plug.
pub fn is_unplugged(id: &PluginId) -> bool {
    matches!(id.service.as_str(), "wasi" | "supervisor")
        || (id.service == "host" && id.plugin == "types")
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

pub fn plugin_id_from_extern(name: &str) -> Option<PluginId> {
    let (ns, pkg, _) = parse_extern_name(name)?;
    Some(PluginId::new(ns, pkg))
}
