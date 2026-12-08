mod tracer;
mod wrap;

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
}

#[cfg(target_arch = "wasm32")]
bindings::export!(Component with_types_in bindings);
