#![allow(dead_code)]

use std::path::PathBuf;
use wit_component::{
    decode, dummy_module, embed_component_metadata, ComponentEncoder, DecodedWasm, StringEncoding,
};
use wit_parser::{LiftLowerAbi, ManglingAndAbi, Resolve};

pub fn dummy_component_with_deps(wit: &str, deps: &[&str]) -> Vec<u8> {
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

pub fn world_names(wasm: &[u8]) -> (Vec<String>, Vec<String>) {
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

pub const WRITE: &str = "supervisor:callstack/write";

pub const HOST_CLIENT: &str = r#"
package host:client;
interface api { get-sender: func() -> string; }
"#;

pub fn components_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../../../build/components")
}

// Supervisor utilities, not plugins; never wrapped or composed.
pub const UTILITIES: &[&str] = &["component_parser.wasm", "plugin_composer.wasm"];
