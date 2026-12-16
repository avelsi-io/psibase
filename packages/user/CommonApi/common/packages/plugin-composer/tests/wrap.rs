use plugin_composer::wrap;
use std::path::PathBuf;
use wit_component::{
    decode, dummy_module, embed_component_metadata, ComponentEncoder, DecodedWasm, StringEncoding,
};
use wit_parser::{LiftLowerAbi, ManglingAndAbi, Resolve};

fn dummy_component_with_deps(wit: &str, deps: &[&str]) -> Vec<u8> {
    let mut resolve = Resolve::new();
    for (i, dep) in deps.iter().enumerate() {
        resolve
            .push_str(&format!("dep{i}.wit"), dep)
            .unwrap_or_else(|e| panic!("parse dep {i}: {e:#}\n{dep}"));
    }
    let pkg = resolve
        .push_str("test.wit", wit)
        .unwrap_or_else(|e| panic!("parse wit: {e:#}\n{wit}"));
    let world = resolve
        .select_world(&[pkg], None)
        .unwrap_or_else(|e| panic!("select world: {e:#}"));
    let mut module = dummy_module(&resolve, world, ManglingAndAbi::Legacy(LiftLowerAbi::Sync));
    embed_component_metadata(&mut module, &resolve, world, StringEncoding::UTF8).unwrap();
    ComponentEncoder::default()
        .validate(true)
        .module(&module)
        .unwrap()
        .encode()
        .unwrap()
}

fn world_names(wasm: &[u8]) -> (Vec<String>, Vec<String>) {
    let DecodedWasm::Component(resolve, world) = decode(wasm).unwrap() else {
        panic!("expected a component");
    };
    let world = &resolve.worlds[world];
    let names = |items: &indexmap::IndexMap<wit_parser::WorldKey, wit_parser::WorldItem>| {
        items
            .keys()
            .map(|k| resolve.name_world_key(k))
            .collect::<Vec<_>>()
    };
    (names(&world.imports), names(&world.exports))
}

const WRITE: &str = "supervisor:callstack/write";

const HOST_CLIENT: &str = r#"
package host:client;
interface api { get-sender: func() -> string; }
"#;

const HOST_TYPES: &str = r#"
package host:types;
interface types {
    record error { code: u32, message: string }
}
"#;

const CALLSTACK_READ: &str = r#"
package supervisor:callstack;
interface read {
    service-stack: func() -> list<string>;
    reset: func();
}
"#;

#[test]
fn wrap_keeps_exports_and_imports_and_adds_write() {
    let plugin = dummy_component_with_deps(
        r#"
package branding:plugin;
interface queries { get-network-name: func() -> string; }
world impl {
    import host:client/api;
    export queries;
}
"#,
        &[HOST_CLIENT],
    );
    let (_, plugin_exports) = world_names(&plugin);
    let (imports, exports) = world_names(&wrap(&plugin, "branding").unwrap());
    assert_eq!(exports, plugin_exports);
    assert!(imports.contains(&WRITE.to_string()), "{imports:?}");
    assert!(
        imports.contains(&"host:client/api".to_string()),
        "plugin imports must stay open: {imports:?}"
    );
    assert!(
        !imports.contains(&"branding:plugin/queries".to_string()),
        "tracer must be plugged by the plugin: {imports:?}"
    );
}

#[test]
fn wrap_exports_that_use_foreign_types() {
    let plugin = dummy_component_with_deps(
        r#"
package permissions:plugin;
interface api {
    use host:types/types.{error};
    is-authorized: func() -> result<bool, error>;
}
world impl {
    import host:types/types;
    export api;
}
"#,
        &[HOST_TYPES],
    );
    let (imports, _) = world_names(&wrap(&plugin, "permissions").unwrap());
    assert!(imports.contains(&WRITE.to_string()), "{imports:?}");
}

#[test]
fn wrap_plugins_that_export_resources() {
    let plugin = dummy_component_with_deps(
        r#"
package kv:plugin;
interface store {
    resource bucket {
        constructor();
        get: func() -> string;
    }
    flush: func();
}
world impl { export store; }
"#,
        &[],
    );
    let (imports, exports) = world_names(&wrap(&plugin, "kv").unwrap());
    assert_eq!(exports, vec!["kv:plugin/store".to_string()]);
    assert!(imports.contains(&WRITE.to_string()), "{imports:?}");
}

#[test]
fn wrap_plugin_that_imports_callstack_read() {
    let plugin = dummy_component_with_deps(
        r#"
package host:client;
interface api { get-sender: func() -> string; }
world impl {
    import supervisor:callstack/read;
    export api;
}
"#,
        &[CALLSTACK_READ],
    );
    let (imports, _) = world_names(&wrap(&plugin, "host").unwrap());
    assert!(imports.contains(&WRITE.to_string()), "{imports:?}");
    assert!(
        imports.contains(&"supervisor:callstack/read".to_string()),
        "{imports:?}"
    );
}

#[test]
fn wrap_refuses_plugin_without_exported_functions() {
    let plugin = dummy_component_with_deps(
        r#"
package empty:plugin;
world impl { import host:client/api; }
"#,
        &[HOST_CLIENT],
    );
    assert!(wrap(&plugin, "empty").is_err());
}

fn components_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../../../build/components")
}

// Supervisor utilities, not plugins; never wrapped.
const UTILITIES: &[&str] = &["component_parser.wasm", "plugin_composer.wasm"];

#[test]
fn wrap_every_built_plugin() {
    let Ok(entries) = std::fs::read_dir(components_dir()) else {
        return;
    };
    for entry in entries {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "wasm")
            || UTILITIES.contains(&path.file_name().unwrap().to_str().unwrap())
        {
            continue;
        }
        let wasm = std::fs::read(&path).unwrap();
        let DecodedWasm::Component(resolve, world) = decode(&wasm).unwrap() else {
            continue;
        };
        let exports_funcs = resolve.worlds[world]
            .exports
            .values()
            .any(|item| match item {
                wit_parser::WorldItem::Function(_) => true,
                wit_parser::WorldItem::Interface { id, .. } => {
                    !resolve.interfaces[*id].functions.is_empty()
                }
                wit_parser::WorldItem::Type { .. } => false,
            });
        if !exports_funcs {
            continue;
        }
        wrap(&wasm, "svc").unwrap_or_else(|e| panic!("wrap {}: {e:#}", path.display()));
    }
}
