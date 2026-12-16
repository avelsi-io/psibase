mod common;

use common::*;
use plugin_composer::{compose, partition, PluginId, WasmPlugin};

fn plugin(service: &str, plugin: &str, wit: &str, deps: &[&str]) -> WasmPlugin {
    WasmPlugin {
        id: PluginId::new(service, plugin),
        wasm: dummy_component_with_deps(wit, deps),
    }
}

fn keys(ids: &[PluginId]) -> Vec<String> {
    ids.iter().map(|id| id.key()).collect()
}

const ACCOUNTS_QUERY: &str = r#"
package accounts:query;
interface api { get-current-user: func() -> option<string>; }
"#;

const PERMISSIONS_API: &str = r#"
package permissions:plugin;
interface api { is-authorized: func() -> bool; }
"#;

const TRANSACT_API: &str = r#"
package transact:plugin;
interface api { add-action: func(); }
"#;

fn accounts_query() -> WasmPlugin {
    plugin(
        "accounts",
        "query",
        r#"
package accounts:query;
interface api { get-current-user: func() -> option<string>; }
world impl {
    import host:client/api;
    export api;
}
"#,
        &[HOST_CLIENT],
    )
}

fn permissions() -> WasmPlugin {
    plugin(
        "permissions",
        "plugin",
        r#"
package permissions:plugin;
interface api { is-authorized: func() -> bool; }
world impl {
    import accounts:query/api;
    export api;
}
"#,
        &[ACCOUNTS_QUERY],
    )
}

fn host_client() -> WasmPlugin {
    plugin(
        "host",
        "client",
        r#"
package host:client;
interface api { get-sender: func() -> string; }
world impl { export api; }
"#,
        &[],
    )
}

#[test]
fn compose_plugs_closure_and_reexports_every_member() {
    let entry = permissions();
    let result = compose(&entry.id.clone(), &[entry, accounts_query()]).unwrap();
    let (imports, exports) = world_names(&result.wasm);
    assert!(
        !imports.contains(&"accounts:query/api".to_string()),
        "{imports:?}"
    );
    assert!(imports.contains(&WRITE.to_string()), "{imports:?}");
    assert!(
        exports.contains(&"permissions:plugin/api".to_string())
            && exports.contains(&"accounts:query/api".to_string()),
        "{exports:?}"
    );
}

#[test]
fn partition_leaves_host_plugins_out() {
    let entry = permissions();
    let set = partition(&entry.id.clone(), &[entry, accounts_query(), host_client()]).unwrap();
    assert_eq!(keys(&set), ["permissions:plugin", "accounts:query"]);
}

#[test]
fn compose_leaves_host_imports_open() {
    let entry = permissions();
    let result = compose(&entry.id.clone(), &[entry, accounts_query(), host_client()]).unwrap();
    let (imports, _) = world_names(&result.wasm);
    assert!(
        imports.contains(&"host:client/api".to_string()),
        "{imports:?}"
    );
}

#[test]
fn partition_maps_wit_package_to_chain_account() {
    let perms = plugin(
        "perms",
        "plugin",
        r#"
package permissions:plugin;
interface api { is-authorized: func() -> bool; }
world impl { export api; }
"#,
        &[],
    );
    let entry = plugin(
        "setcode",
        "plugin",
        r#"
package setcode:plugin;
interface api { set: func(); }
world impl {
    import permissions:plugin/api;
    export api;
}
"#,
        &[PERMISSIONS_API],
    );
    let result = compose(&entry.id.clone(), &[entry, perms]).unwrap();
    assert_eq!(
        keys(&result.compose_set),
        ["setcode:plugin", "perms:plugin"]
    );
    let (imports, _) = world_names(&result.wasm);
    assert!(
        !imports.contains(&"permissions:plugin/api".to_string()),
        "{imports:?}"
    );
}

#[test]
fn compose_leaves_cycle_back_edge_open() {
    let a = plugin(
        "a",
        "plugin",
        r#"
package a:plugin;
interface api { ping: func(); }
world impl {
    import b:plugin/api;
    export api;
}
"#,
        &["package b:plugin;\ninterface api { pong: func(); }"],
    );
    let b = plugin(
        "b",
        "plugin",
        r#"
package b:plugin;
interface api { pong: func(); }
world impl {
    import a:plugin/api;
    export api;
}
"#,
        &["package a:plugin;\ninterface api { ping: func(); }"],
    );
    let result = compose(&a.id.clone(), &[a, b]).unwrap();
    let (imports, _) = world_names(&result.wasm);
    assert!(
        !imports.contains(&"b:plugin/api".to_string()),
        "forward edge a→b should be plugged: {imports:?}"
    );
    assert!(
        imports.contains(&"a:plugin/api".to_string()),
        "back edge b→a should stay open: {imports:?}"
    );
}

fn hook_provider(service: &str) -> WasmPlugin {
    plugin(
        service,
        "plugin",
        &format!(
            r#"
package {service}:plugin;
interface api {{ verify: func() -> bool; }}
world impl {{
    import transact:plugin/api;
    export api;
    export transact-hook-user-auth: interface {{ on-user-auth: func(); }}
}}
"#
        ),
        &[TRANSACT_API],
    )
}

fn transact() -> WasmPlugin {
    plugin(
        "transact",
        "plugin",
        r#"
package transact:plugin;
interface api { add-action: func(); }
world impl { export api; }
"#,
        &[],
    )
}

#[test]
fn partition_skips_hook_providers() {
    let entry = plugin(
        "app",
        "plugin",
        r#"
package app:plugin;
interface api { run: func(); }
world impl {
    import auth-sig:plugin/api;
    import transact:plugin/api;
    export api;
}
"#,
        &[
            TRANSACT_API,
            "package auth-sig:plugin;\ninterface api { verify: func() -> bool; }",
        ],
    );
    let set = partition(
        &entry.id.clone(),
        &[entry, hook_provider("auth-sig"), transact()],
    )
    .unwrap();
    assert_eq!(keys(&set), ["app:plugin", "transact:plugin"]);
}

#[test]
fn partition_includes_hook_provider_when_it_is_the_entry() {
    let entry = hook_provider("invite");
    let set = partition(&entry.id.clone(), &[entry, transact()]).unwrap();
    assert_eq!(keys(&set), ["invite:plugin", "transact:plugin"]);
}

#[test]
fn compose_every_built_plugin_as_entry() {
    let Ok(entries) = std::fs::read_dir(components_dir()) else {
        return;
    };
    let mut plugins = Vec::new();
    for entry in entries {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_string();
        if !name.ends_with(".wasm") || UTILITIES.contains(&name.as_str()) {
            continue;
        }
        let stem = name.trim_end_matches(".wasm");
        let (service, plugin) = stem.split_once('_').unwrap_or((stem, "plugin"));
        plugins.push(WasmPlugin {
            id: PluginId::new(service, plugin.replace('_', "-")),
            wasm: std::fs::read(&path).unwrap(),
        });
    }
    for p in &plugins {
        if p.id.service == "host" {
            continue;
        }
        compose(&p.id, &plugins).unwrap_or_else(|e| panic!("compose {}: {e:#}", p.id));
    }
}
