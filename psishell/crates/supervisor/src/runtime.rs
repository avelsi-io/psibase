//! Running plugins: per-call state, cross-plugin dispatch, and resources.
//!
//! Plugins never link to each other directly. Every import a plugin has is a
//! host function defined here, and a call to it is forwarded by the host to the
//! plugin that exports it. That is what lets the host keep a call stack plugins
//! cannot forge, which every identity-dependent decision (who is the sender,
//! whose storage is this) rests on.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::{Context as _, Result, bail};
use wasmtime::StoreContextMut;
use wasmtime::component::types::Type;
use wasmtime::component::{
    Func, Instance, InstancePre, Linker, Resource, ResourceAny, ResourceType, Val,
};
use wasmtime_wasi::{ResourceTable, WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};

use crate::catalog::{InterfaceName, LoadedPlugin, PluginId, ServiceMap};
use crate::host_env::HostEnv;

/// Marker for the one host resource type that stands in for every resource a
/// plugin imports from another plugin.
///
/// A resource such as `host:db/store.bucket` lives in the instance that defines
/// it. A plugin that imports the type cannot hold that instance's handle, so it
/// holds one of these instead; its `rep` indexes [`State::handles`], which owns
/// the real handle.
pub(crate) struct ProxyHandle;

fn proxy_type() -> ResourceType {
    ResourceType::host::<ProxyHandle>()
}

/// A plugin that has been compiled and linked, ready to instantiate.
pub(crate) struct Prepared {
    pub(crate) pre: InstancePre<State>,
    /// Export names, for resolving an interface by its short name.
    pub(crate) exports: Vec<String>,
}

/// One instance of a plugin within a store.
struct Slot {
    instance: Instance,
    /// Whether a call into this instance is on the stack right now.
    busy: bool,
}

/// The real handle behind a [`ProxyHandle`], and the instance it belongs to.
#[derive(Clone, Copy)]
struct Owned {
    resource: ResourceAny,
    /// Index into the owning plugin's slots.
    slot: usize,
}

/// The data on the wasmtime store. One store serves one top-level call.
pub struct State {
    wasi: WasiCtx,
    table: ResourceTable,
    pub(crate) env: Arc<HostEnv>,
    /// Every plugin a call in this store may reach.
    pub(crate) plugins: HashMap<PluginId, Arc<Prepared>>,
    /// Instances created so far, on first use.
    ///
    /// A plugin usually has one. wasmtime, following the component model, will
    /// not enter an instance that is already on the stack, but psibase plugins
    /// do call back into each other (`host:accounts` -> `accounts:query` ->
    /// `host:http` -> `host:accounts`) and the browser lets them. So a plugin
    /// that is re-entered gets a further instance for the inner call. That is
    /// only equivalent if plugins keep no state in memory across such a call;
    /// they keep it in `host:db` or in resources, and a call on a resource
    /// always goes to the instance that created it.
    slots: HashMap<PluginId, Vec<Slot>>,
    /// Services on the current call stack, most recent last.
    pub(crate) stack: Vec<String>,
    handles: HashMap<u32, Owned>,
    next_rep: u32,
    /// Every cross-plugin call made, indented by depth.
    pub(crate) trace: Vec<String>,
    /// Set when a plugin asked the host to show a prompt, which aborts the call.
    pub(crate) prompt_requested: bool,
}

impl State {
    /// `origin` is the bottom of the call stack: the services on whose behalf
    /// the host is about to call a plugin.
    pub(crate) fn new(
        env: Arc<HostEnv>,
        origin: Vec<String>,
        plugins: HashMap<PluginId, Arc<Prepared>>,
    ) -> Self {
        Self {
            // Plugins get stderr for diagnostics and nothing else: no
            // filesystem, environment or network.
            wasi: WasiCtxBuilder::new().inherit_stderr().build(),
            table: ResourceTable::new(),
            env,
            plugins,
            slots: HashMap::new(),
            stack: origin,
            handles: HashMap::new(),
            next_rep: 1,
            trace: Vec::new(),
            prompt_requested: false,
        }
    }
}

impl WasiView for State {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
        }
    }
}

/// The full export name on `target` of the interface with short name
/// `interface`, e.g. `api` -> `transact:plugin/api`.
pub(crate) fn export_name(state: &State, target: &PluginId, interface: &str) -> Result<String> {
    let plugin = state
        .plugins
        .get(target)
        .with_context(|| format!("plugin {target} is not loaded"))?;
    plugin
        .exports
        .iter()
        .find(|name| match InterfaceName::parse(name) {
            Some(parsed) => parsed.interface == interface,
            // An interface declared inline in a world is exported under its
            // bare name, e.g. `transact-hook-user-auth`.
            None => name.as_str() == interface,
        })
        .cloned()
        .with_context(|| format!("plugin {target} has no interface {interface:?}"))
}

/// A function on one particular instance of a plugin.
#[derive(Clone, Copy)]
struct Callee {
    func: Func,
    slot: usize,
}

/// Pick the instance of `target` a call should go to: `owner` if the call is
/// on a resource that instance created, otherwise any instance not already on
/// the stack, creating one if there is none.
fn acquire_slot(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    owner: Option<usize>,
) -> Result<usize> {
    if let Some(slot) = owner {
        return Ok(slot);
    }
    let free = store
        .data()
        .slots
        .get(target)
        .and_then(|slots| slots.iter().position(|slot| !slot.busy));
    if let Some(slot) = free {
        return Ok(slot);
    }

    let prepared = store
        .data()
        .plugins
        .get(target)
        .cloned()
        .with_context(|| format!("plugin {target} is not loaded"))?;
    let instance = prepared
        .pre
        .instantiate(&mut *store)
        .with_context(|| format!("instantiating plugin {target}"))?;
    let slots = store.data_mut().slots.entry(target.clone()).or_default();
    slots.push(Slot {
        instance,
        busy: false,
    });
    Ok(slots.len() - 1)
}

fn resolve(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    export: &str,
    function: &str,
    owner: Option<usize>,
) -> Result<Callee> {
    let slot = acquire_slot(store, target, owner)?;
    let instance = store.data().slots[target][slot].instance;
    let interface_index = instance
        .get_export_index(&mut *store, None, export)
        .with_context(|| format!("plugin {target} does not export {export}"))?;
    let function_index = instance
        .get_export_index(&mut *store, Some(&interface_index), function)
        .with_context(|| format!("{export} of plugin {target} has no function {function}"))?;
    let func = instance
        .get_func(&mut *store, function_index)
        .with_context(|| format!("{export}.{function} of plugin {target} is not a function"))?;
    Ok(Callee { func, slot })
}

/// Call `callee` with `params` already in the target's own terms, maintaining
/// the call stack around it.
fn invoke(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    export: &str,
    function: &str,
    callee: Callee,
    params: &[Val],
) -> Result<Vec<Val>> {
    let Callee { func, slot } = callee;
    let mut results = vec![Val::Bool(false); func.results(&*store).len()];

    let state = store.data_mut();
    // The export name already names the plugin (`namespace:plugin/interface`).
    let indent = "  ".repeat(state.stack.len().saturating_sub(1));
    state.trace.push(format!("{indent}{export}.{function}"));
    state.stack.push(target.service.clone());
    if let Some(slots) = state.slots.get_mut(target) {
        slots[slot].busy = true;
    }

    let outcome = func
        .call(&mut *store, params, &mut results)
        .and_then(|()| func.post_return(&mut *store));

    let state = store.data_mut();
    state.stack.pop();
    // After a failed call the instance stays marked busy: wasmtime will not
    // enter it again either, so any later call must get a fresh instance.
    if outcome.is_ok()
        && let Some(slots) = state.slots.get_mut(target)
    {
        slots[slot].busy = false;
    }
    outcome.with_context(|| format!("in {export}.{function}"))?;
    Ok(results)
}

/// A call that originates from the host, with parameters that need no
/// translation. Used for host-initiated calls and by the JSON entry point.
pub(crate) fn call_raw(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    export: &str,
    function: &str,
    params: &[Val],
) -> Result<Vec<Val>> {
    let callee = resolve(store, target, export, function, None)?;
    invoke(store, target, export, function, callee, params)
}

/// The parameter types of a target function, for building arguments.
pub(crate) fn param_types(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    export: &str,
    function: &str,
) -> Result<Vec<Type>> {
    let callee = resolve(store, target, export, function, None)?;
    Ok(callee
        .func
        .params(&*store)
        .iter()
        .map(|(_, ty)| ty.clone())
        .collect())
}

/// Forward a call made by one plugin to the plugin that implements it.
///
/// `params` arrive in the caller's terms, where every resource is a
/// [`ProxyHandle`]; results are returned in the caller's terms too.
fn call_from_plugin(
    store: &mut StoreContextMut<'_, State>,
    target: &PluginId,
    export: &str,
    function: &str,
    params: &[Val],
) -> Result<Vec<Val>> {
    // Parameter types are the same for every instance of a plugin, so any
    // instance will do for translating; which one is called is settled after.
    let mut callee = resolve(store, target, export, function, None)?;
    let types = callee.func.params(&*store);
    if types.len() != params.len() {
        bail!(
            "{export}.{function} takes {} parameter(s), caller passed {}",
            types.len(),
            params.len()
        );
    }

    let mut owner = None;
    let mut lowered = Vec::with_capacity(params.len());
    for (param, (_, ty)) in params.iter().zip(types.iter()) {
        lowered.push(for_target(store, param, ty, &mut owner)?);
    }
    // A call that passes the target one of its own resources has to run in the
    // instance that resource lives in.
    if let Some(owner) = owner
        && owner != callee.slot
    {
        callee = resolve(store, target, export, function, Some(owner))?;
    }

    let results = invoke(store, target, export, function, callee, &lowered)?;
    results
        .iter()
        .map(|result| for_caller(store, result, callee.slot))
        .collect()
}

/// A call whose target is named at run time by its first parameter, an owned
/// `host:types/types.plugin-ref`.
fn call_dynamic(
    store: &mut StoreContextMut<'_, State>,
    function: &str,
    params: &[Val],
) -> Result<Vec<Val>> {
    let Some(Val::Resource(reference)) = params.first() else {
        bail!("dynamic call to {function} without a plugin-ref");
    };
    let proxy = Resource::<ProxyHandle>::try_from_resource_any(*reference, &mut *store)?;
    // The reference was passed by value, so it is ours to consume.
    let reference = store
        .data_mut()
        .handles
        .remove(&proxy.rep())
        .context("stale plugin-ref")?;

    let host_types = PluginId::new("host", "types");
    let export = "host:types/types";
    let read = |store: &mut StoreContextMut<'_, State>, getter: &str| -> Result<String> {
        let method = format!("[method]plugin-ref.{getter}");
        let callee = resolve(store, &host_types, export, &method, Some(reference.slot))?;
        let results = invoke(
            store,
            &host_types,
            export,
            &method,
            callee,
            &[Val::Resource(reference.resource)],
        )?;
        match results.into_iter().next() {
            Some(Val::String(value)) => Ok(value),
            _ => bail!("plugin-ref.{getter} did not return a string"),
        }
    };
    let service = read(store, "get-service")?;
    let plugin = read(store, "get-plugin")?;
    let interface = read(store, "get-intf")?;
    reference.resource.resource_drop(&mut *store)?;

    let target = PluginId::new(service, plugin);
    let export = export_name(store.data(), &target, &interface)?;
    call_from_plugin(store, &target, &export, function, &params[1..])
}

/// Rewrite a value from the caller's terms into the target's. `owner` is set
/// to the target instance that any of the target's own resources belongs to.
fn for_target(
    store: &mut StoreContextMut<'_, State>,
    val: &Val,
    ty: &Type,
    owner: &mut Option<usize>,
) -> Result<Val> {
    Ok(match (val, ty) {
        (Val::Resource(handle), Type::Own(resource)) => {
            resource_for_target(store, *handle, resource, true, owner)?
        }
        (Val::Resource(handle), Type::Borrow(resource)) => {
            resource_for_target(store, *handle, resource, false, owner)?
        }
        (Val::List(items), Type::List(list)) => {
            let element = list.ty();
            // Byte and string lists are the bulk of what crosses; they cannot
            // contain resources.
            if !may_contain_resource(&element) {
                return Ok(val.clone());
            }
            Val::List(
                items
                    .iter()
                    .map(|item| for_target(store, item, &element, owner))
                    .collect::<Result<_>>()?,
            )
        }
        (Val::Record(fields), Type::Record(record)) => Val::Record(
            fields
                .iter()
                .zip(record.fields())
                .map(|((name, value), field)| {
                    Ok((name.clone(), for_target(store, value, &field.ty, owner)?))
                })
                .collect::<Result<_>>()?,
        ),
        (Val::Tuple(items), Type::Tuple(tuple)) => Val::Tuple(
            items
                .iter()
                .zip(tuple.types())
                .map(|(item, ty)| for_target(store, item, &ty, owner))
                .collect::<Result<_>>()?,
        ),
        (Val::Variant(name, Some(payload)), Type::Variant(variant)) => {
            let case_type = variant
                .cases()
                .find(|case| case.name == name.as_str())
                .and_then(|case| case.ty);
            match case_type {
                Some(ty) => Val::Variant(
                    name.clone(),
                    Some(Box::new(for_target(store, payload, &ty, owner)?)),
                ),
                None => val.clone(),
            }
        }
        (Val::Option(Some(payload)), Type::Option(option)) => Val::Option(Some(Box::new(
            for_target(store, payload, &option.ty(), owner)?,
        ))),
        (Val::Result(Ok(Some(payload))), Type::Result(result)) => match result.ok() {
            Some(ty) => Val::Result(Ok(Some(Box::new(for_target(store, payload, &ty, owner)?)))),
            None => val.clone(),
        },
        (Val::Result(Err(Some(payload))), Type::Result(result)) => match result.err() {
            Some(ty) => Val::Result(Err(Some(Box::new(for_target(store, payload, &ty, owner)?)))),
            None => val.clone(),
        },
        _ => val.clone(),
    })
}

fn may_contain_resource(ty: &Type) -> bool {
    !matches!(
        ty,
        Type::Bool
            | Type::S8
            | Type::U8
            | Type::S16
            | Type::U16
            | Type::S32
            | Type::U32
            | Type::S64
            | Type::U64
            | Type::Float32
            | Type::Float64
            | Type::Char
            | Type::String
            | Type::Enum(_)
            | Type::Flags(_)
    )
}

fn resource_for_target(
    store: &mut StoreContextMut<'_, State>,
    handle: ResourceAny,
    expected: &ResourceType,
    owned: bool,
    owner: &mut Option<usize>,
) -> Result<Val> {
    let proxy = Resource::<ProxyHandle>::try_from_resource_any(handle, &mut *store)
        .context("a plugin passed a resource the host did not hand it")?;
    let rep = proxy.rep();

    if *expected == proxy_type() {
        // The target imports this type as well: it gets its own proxy for the
        // same underlying resource.
        let forwarded = if owned {
            Resource::<ProxyHandle>::new_own(rep)
        } else {
            Resource::<ProxyHandle>::new_borrow(rep)
        };
        return Ok(Val::Resource(ResourceAny::try_from_resource(
            forwarded,
            &mut *store,
        )?));
    }

    // The target defines this type: it gets the real handle back.
    let real = if owned {
        store.data_mut().handles.remove(&rep)
    } else {
        store.data().handles.get(&rep).copied()
    }
    .context("stale resource handle")?;
    match *owner {
        Some(slot) if slot != real.slot => {
            bail!("a call passed resources that belong to different instances of the target")
        }
        _ => *owner = Some(real.slot),
    }
    Ok(Val::Resource(real.resource))
}

/// Rewrite a result from the target's terms into the caller's: every resource
/// becomes a proxy. No type is needed because a caller never defines a resource
/// that appears in an interface it imports. `slot` is the target instance the
/// result came from, which owns any resource it created.
fn for_caller(store: &mut StoreContextMut<'_, State>, val: &Val, slot: usize) -> Result<Val> {
    Ok(match val {
        Val::Resource(handle) => {
            let rep = if handle.ty() == proxy_type() {
                // The target passed along a proxy it was holding.
                Resource::<ProxyHandle>::try_from_resource_any(*handle, &mut *store)?.rep()
            } else {
                let state = store.data_mut();
                let rep = state.next_rep;
                state.next_rep += 1;
                state.handles.insert(
                    rep,
                    Owned {
                        resource: *handle,
                        slot,
                    },
                );
                rep
            };
            Val::Resource(ResourceAny::try_from_resource(
                Resource::<ProxyHandle>::new_own(rep),
                &mut *store,
            )?)
        }
        Val::List(items) => {
            if !items.iter().any(holds_resource) {
                return Ok(val.clone());
            }
            Val::List(
                items
                    .iter()
                    .map(|item| for_caller(store, item, slot))
                    .collect::<Result<_>>()?,
            )
        }
        Val::Record(fields) => Val::Record(
            fields
                .iter()
                .map(|(name, value)| Ok((name.clone(), for_caller(store, value, slot)?)))
                .collect::<Result<_>>()?,
        ),
        Val::Tuple(items) => Val::Tuple(
            items
                .iter()
                .map(|item| for_caller(store, item, slot))
                .collect::<Result<_>>()?,
        ),
        Val::Variant(name, Some(payload)) => Val::Variant(
            name.clone(),
            Some(Box::new(for_caller(store, payload, slot)?)),
        ),
        Val::Option(Some(payload)) => {
            Val::Option(Some(Box::new(for_caller(store, payload, slot)?)))
        }
        Val::Result(Ok(Some(payload))) => {
            Val::Result(Ok(Some(Box::new(for_caller(store, payload, slot)?))))
        }
        Val::Result(Err(Some(payload))) => {
            Val::Result(Err(Some(Box::new(for_caller(store, payload, slot)?))))
        }
        _ => val.clone(),
    })
}

fn holds_resource(val: &Val) -> bool {
    match val {
        Val::Resource(_) => true,
        Val::List(items) | Val::Tuple(items) => items.iter().any(holds_resource),
        Val::Record(fields) => fields.iter().any(|(_, value)| holds_resource(value)),
        Val::Variant(_, Some(payload)) | Val::Option(Some(payload)) => holds_resource(payload),
        Val::Result(Ok(Some(payload))) | Val::Result(Err(Some(payload))) => holds_resource(payload),
        _ => false,
    }
}

/// Define host functions for every plugin-provided interface `plugin` imports.
///
/// An interface is defined once, with everything its provider exports, because
/// different importers use different subsets of the same interface. `services`
/// is the namespace map for `plugin`'s own service; `defined` records which
/// plugin each interface was bound to; `provider` looks up an already-loaded
/// plugin.
pub(crate) fn define_imports<'a>(
    linker: &mut Linker<State>,
    plugin: &LoadedPlugin,
    services: &ServiceMap,
    defined: &mut HashMap<String, PluginId>,
    provider: impl Fn(&PluginId) -> Option<&'a LoadedPlugin>,
) -> Result<()> {
    for (import, shape) in &plugin.imports {
        let Some(interface) = InterfaceName::parse(import) else {
            bail!(
                "plugin {} has an import with an unexpected name: {import}",
                plugin.id
            );
        };
        if interface.namespace == "wasi" {
            continue;
        }
        if interface.namespace == "supervisor" {
            // Only the host's own plugins may reach the bridge.
            if plugin.id.service != "host" && !shape.functions.is_empty() {
                bail!(
                    "plugin {} imports {import} but is not privileged",
                    plugin.id
                );
            }
            continue;
        }
        let target = services.plugin_for(&interface);
        // Imports are host functions shared by every plugin, so an interface
        // can only ever mean one provider. Namespace maps are per service; if
        // two services disagreed, one of them would silently get the other's.
        match defined.get(import) {
            Some(bound) if *bound == target => continue,
            Some(bound) => bail!(
                "plugin {} resolves {import} to {target}, but it is already bound to {bound}",
                plugin.id
            ),
            None => {
                defined.insert(import.clone(), target.clone());
            }
        }

        let exported = provider(&target)
            .with_context(|| format!("provider {target} of {import} is not loaded"))?
            .exports
            .get(import);
        let provided = match exported {
            Some(exported) => exported,
            // An interface of dynamically-linked functions has no fixed
            // provider: each call names its target. The importer's own view of
            // it is then the only description there is.
            None if shape.functions.len() == shape.dynamic_functions.len() => shape,
            None => bail!("plugin {target} does not export {import}"),
        };

        let mut instance = linker.instance(import)?;
        for resource in &provided.resources {
            instance.resource(resource, proxy_type(), |mut store, rep| {
                // The importing plugin dropped its proxy; release the real one.
                if let Some(real) = store.data_mut().handles.remove(&rep) {
                    real.resource.resource_drop(&mut store)?;
                }
                Ok(())
            })?;
        }
        for function in &provided.functions {
            let dynamic = provided.dynamic_functions.contains(function);
            let target = target.clone();
            let export = import.clone();
            let name = function.clone();
            instance.func_new(function, move |mut store, params, results| {
                let values = if dynamic {
                    call_dynamic(&mut store, &name, params)?
                } else {
                    call_from_plugin(&mut store, &target, &export, &name, params)?
                };
                for (slot, value) in results.iter_mut().zip(values) {
                    *slot = value;
                }
                Ok(())
            })?;
        }
    }
    Ok(())
}
