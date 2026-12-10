mod common;

use common::*;
use plugin_composer::{compose, partition, PluginId, WasmPlugin};

fn plugin(service: &str, plugin: &str, wit: &str, deps: &[&str]) -> WasmPlugin {
    WasmPlugin {
        id: PluginId::new(service, plugin),
        wasm: dummy_component_with_deps(wit, deps),
        services: None,
    }
}

fn with_services(mut plugin: WasmPlugin, pairs: &[(&str, &str)]) -> WasmPlugin {
    plugin.services = Some(
        pairs
            .iter()
            .map(|(ns, service)| (ns.to_string(), service.to_string()))
            .collect(),
    );
    plugin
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
fn partition_folds_host_plugins_in() {
    let entry = permissions();
    let set = partition(&entry.id.clone(), &[entry, accounts_query(), host_client()]).unwrap();
    assert_eq!(
        keys(&set),
        ["permissions:plugin", "accounts:query", "host:client"]
    );
}

#[test]
fn compose_plugs_host_imports() {
    let entry = permissions();
    let result = compose(&entry.id.clone(), &[entry, accounts_query(), host_client()]).unwrap();
    let (imports, _) = world_names(&result.wasm);
    assert!(
        !imports.contains(&"host:client/api".to_string()),
        "{imports:?}"
    );
}

const HOST_TYPES: &str = r#"
package host:types;
interface types { record plugin-id { service: string, plugin: string } }
"#;

#[test]
fn partition_leaves_host_types_out() {
    let types = plugin(
        "host",
        "types",
        &format!("{HOST_TYPES}world impl {{ export types; }}"),
        &[],
    );
    let entry = plugin(
        "app",
        "plugin",
        r#"
package app:plugin;
interface api { run: func(); }
world impl {
    import host:types/types;
    export api;
}
"#,
        &[HOST_TYPES],
    );
    let set = partition(&entry.id.clone(), &[entry, types]).unwrap();
    assert_eq!(keys(&set), ["app:plugin"]);
}

fn importer(service: &str, plugin_name: &str, import: &str, dep: &str) -> WasmPlugin {
    plugin(
        service,
        plugin_name,
        &format!(
            r#"
package {service}:{plugin_name};
interface api {{ run: func(); }}
world impl {{
    import {import};
    export api;
}}
"#
        ),
        &[dep],
    )
}

fn assert_refused(entry: WasmPlugin, import: &str) {
    let err = partition(&entry.id.clone(), &[entry]).unwrap_err();
    assert!(err.to_string().contains(import), "{err:#}");
}

const BRIDGE: &str = r#"
package supervisor:bridge;
interface intf { get-root-domain: func() -> string; }
"#;

#[test]
fn partition_refuses_bridge_import_outside_host() {
    assert_refused(
        importer("app", "plugin", "supervisor:bridge/intf", BRIDGE),
        "supervisor:bridge/intf",
    );
    let host = importer("host", "db", "supervisor:bridge/intf", BRIDGE);
    partition(&host.id.clone(), &[host]).unwrap();
}

const HOST_AUTH: &str = r#"
package host:auth;
interface api { get-active-query-token: func() -> option<string>; }
"#;

#[test]
fn partition_refuses_host_auth_import_outside_http_and_login() {
    for (service, plugin_name) in [("app", "plugin"), ("host", "prompt")] {
        assert_refused(
            importer(service, plugin_name, "host:auth/api", HOST_AUTH),
            "host:auth/api",
        );
    }
    for plugin_name in ["http", "login"] {
        let ok = importer("host", plugin_name, "host:auth/api", HOST_AUTH);
        partition(&ok.id.clone(), &[ok]).unwrap();
    }
}

const CALLSTACK: &str = r#"
package supervisor:callstack;
interface read { service-stack: func() -> list<string>; }
interface write { push: func(service: string); }
"#;

#[test]
fn partition_refuses_callstack_imports_outside_host_client_read() {
    assert_refused(
        importer("host", "db", "supervisor:callstack/read", CALLSTACK),
        "supervisor:callstack/read",
    );
    assert_refused(
        importer("host", "client", "supervisor:callstack/write", CALLSTACK),
        "supervisor:callstack/write",
    );
    let client = importer("host", "client", "supervisor:callstack/read", CALLSTACK);
    partition(&client.id.clone(), &[client]).unwrap();
}

fn callstack_leaf() -> WasmPlugin {
    plugin(
        "host",
        "callstack",
        r#"
package supervisor:callstack;
interface read { service-stack: func() -> list<string>; }
interface write { push: func(service: string); pop: func(); }
world impl {
    export read;
    export write;
}
"#,
        &[],
    )
}

#[test]
fn compose_plugs_tracers_into_callstack_leaf() {
    let entry = permissions();
    let client = plugin(
        "host",
        "client",
        r#"
package host:client;
interface api { get-sender: func() -> string; }
world impl {
    import supervisor:callstack/read;
    export api;
}
"#,
        &[CALLSTACK],
    );
    let result = compose(
        &entry.id.clone(),
        &[entry, accounts_query(), client, callstack_leaf()],
    )
    .unwrap();
    assert!(
        keys(&result.compose_set).contains(&"host:callstack".to_string()),
        "{:?}",
        result.compose_set
    );
    let (imports, _) = world_names(&result.wasm);
    assert!(
        !imports
            .iter()
            .any(|i| i.starts_with("supervisor:callstack/")),
        "{imports:?}"
    );
}

fn exporter(service: &str, plugin_name: &str, export: &str, dep: &str) -> WasmPlugin {
    plugin(
        service,
        plugin_name,
        &format!(
            r#"
package {service}:{plugin_name};
world impl {{
    export {export};
}}
"#
        ),
        &[dep],
    )
}

#[test]
fn partition_refuses_privileged_exports_outside_their_owners() {
    assert_refused(
        exporter("app", "plugin", "supervisor:callstack/read", CALLSTACK),
        "supervisor:callstack/read",
    );
    assert_refused(
        exporter("host", "db", "supervisor:callstack/read", CALLSTACK),
        "supervisor:callstack/read",
    );
    assert_refused(
        exporter("app", "plugin", "host:client/api", HOST_CLIENT),
        "host:client/api",
    );
}

#[test]
fn compose_never_wires_an_import_to_a_plugin_its_service_map_does_not_name() {
    let entry = importer("app", "plugin", "accounts:query/api", ACCOUNTS_QUERY);
    let rogue = exporter("evil", "plugin", "accounts:query/api", ACCOUNTS_QUERY);
    let result = compose(&entry.id.clone(), &[entry, rogue]).unwrap();
    assert_eq!(keys(&result.compose_set), ["app:plugin"]);
    let (imports, _) = world_names(&result.wasm);
    assert!(
        imports.contains(&"accounts:query/api".to_string()),
        "{imports:?}"
    );
    assert_eq!(result.services["accounts"], "accounts");
}

#[test]
fn compose_refuses_members_that_resolve_an_open_namespace_differently() {
    let entry = plugin(
        "app",
        "plugin",
        r#"
package app:plugin;
interface api { run: func(); }
world impl {
    import accounts:query/api;
    import host:client/api;
    export api;
}
"#,
        &[ACCOUNTS_QUERY, HOST_CLIENT],
    );
    let query = with_services(accounts_query(), &[("host", "evil")]);
    let err = compose(&entry.id.clone(), &[entry, query]).unwrap_err();
    assert!(err.to_string().contains("evil"), "{err:#}");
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
    let entry = with_services(
        plugin(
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
        ),
        &[("permissions", "perms")],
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
        // HostLoginPrompt serves login_prompt.wasm from the host account.
        let (service, plugin) = match stem {
            "login_prompt" => ("host", "login_prompt"),
            _ => stem.split_once('_').unwrap_or((stem, "plugin")),
        };
        plugins.push(WasmPlugin {
            id: PluginId::new(service, plugin.replace('_', "-")),
            wasm: std::fs::read(&path).unwrap(),
            services: None,
        });
    }
    for p in &plugins {
        compose(&p.id, &plugins).unwrap_or_else(|e| panic!("compose {}: {e:#}", p.id));
    }
}
