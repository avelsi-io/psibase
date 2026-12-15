mod compose;
mod ids;
mod partition;
mod tracer;
mod wrap;

pub use compose::{compose, ComposeResult};
pub use ids::{PluginId, ServiceMap, WasmPlugin};
pub use partition::partition;
pub use tracer::make_tracer;
pub use wrap::wrap;

#[cfg(target_arch = "wasm32")]
#[allow(warnings)]
mod bindings;

#[cfg(target_arch = "wasm32")]
struct Component;

#[cfg(target_arch = "wasm32")]
impl bindings::Guest for Component {
    fn wrap(plugin: Vec<u8>, service: String) -> Result<Vec<u8>, String> {
        wrap(&plugin, &service).map_err(|e| format!("{e:#}"))
    }

    fn compose(
        entry: bindings::PluginId,
        plugins: Vec<bindings::WasmPlugin>,
    ) -> Result<bindings::ComposeResult, String> {
        let entry = PluginId::new(entry.service, entry.plugin);
        let plugins: Vec<_> = plugins
            .into_iter()
            .map(|p| WasmPlugin {
                id: PluginId::new(p.service, p.plugin),
                wasm: p.wasm,
                services: p.services.map(|pairs| pairs.into_iter().collect()),
            })
            .collect();
        let result = compose(&entry, &plugins).map_err(|e| format!("{e:#}"))?;
        Ok(bindings::ComposeResult {
            wasm: result.wasm,
            compose_set: result
                .compose_set
                .into_iter()
                .map(|id| bindings::PluginId {
                    service: id.service,
                    plugin: id.plugin,
                })
                .collect(),
            services: result.services.into_iter().collect(),
        })
    }
}

#[cfg(target_arch = "wasm32")]
bindings::export!(Component with_types_in bindings);
