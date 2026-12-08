//! The `supervisor:bridge` interfaces: what the host's own plugins (`host:*`)
//! are allowed to ask of the platform. Ordinary plugins never see these.

use anyhow::{Context as _, Result, bail};
use wasmtime::StoreContextMut;
use wasmtime::component::{Linker, Val};

use crate::catalog::PluginId;
use crate::runtime::{State, call_raw, export_name};

/// The trap message when a plugin asks the host to show a prompt. As in the
/// browser, the request unwinds the whole call; what was asked for is read back
/// afterwards from `host:prompt`.
const PROMPT_REQUESTED: &str = "a plugin requested a user prompt";

pub(crate) fn add_to_linker(linker: &mut Linker<State>) -> Result<()> {
    // Type-only; plugins import it for the record definitions.
    linker.instance("supervisor:bridge/types")?;

    let mut intf = linker.instance("supervisor:bridge/intf")?;
    intf.func_new("service-stack", |store, _params, results| {
        results[0] = Val::List(
            store
                .data()
                .stack
                .iter()
                .cloned()
                .map(Val::String)
                .collect(),
        );
        Ok(())
    })?;
    intf.func_new("get-root-domain", |store, _params, results| {
        results[0] = Val::String(store.data().env.root_domain.clone());
        Ok(())
    })?;
    intf.func_new("get-client-key", |store, _params, results| {
        results[0] = bytes_val(store.data().env.client_key());
        Ok(())
    })?;
    intf.func_new("send-request", |store, params, results| {
        results[0] = send_request(store.data(), params)?;
        Ok(())
    })?;
    // Key custody mirrors the browser supervisor for now: these are forwarded
    // to the `webcrypto` plugin. Moving them into a native keystore is a change
    // to these four definitions only.
    for function in [
        "sign",
        "sign-explicit",
        "import-key",
        "import-key-transient",
    ] {
        intf.func_new(function, move |mut store, params, results| {
            let values = host_call(&mut store, "webcrypto", "plugin", "api", function, params)?;
            for (slot, value) in results.iter_mut().zip(values) {
                *slot = value;
            }
            Ok(())
        })?;
    }

    let mut database = linker.instance("supervisor:bridge/database")?;
    database.func_new("get", |store, params, results| {
        let value = store
            .data()
            .env
            .db_get(u8_param(params, 0)?, string_param(params, 1)?)?;
        results[0] = Val::Option(value.map(|bytes| Box::new(bytes_val(&bytes))));
        Ok(())
    })?;
    database.func_new("set", |store, params, _results| {
        store.data().env.db_set(
            u8_param(params, 0)?,
            string_param(params, 1)?,
            bytes_param(params, 2)?,
        )
    })?;
    database.func_new("remove", |store, params, _results| {
        store
            .data()
            .env
            .db_remove(u8_param(params, 0)?, string_param(params, 1)?)
    })?;

    let mut prompt = linker.instance("supervisor:bridge/prompt")?;
    prompt.func_new("request-prompt", |mut store, _params, _results| {
        store.data_mut().prompt_requested = true;
        bail!(PROMPT_REQUESTED)
    })?;

    Ok(())
}

/// A call the host makes on its own behalf, visible on the stack as
/// `supervisor`, the same way the browser supervisor's internal calls are.
pub(crate) fn host_call(
    store: &mut StoreContextMut<'_, State>,
    service: &str,
    plugin: &str,
    interface: &str,
    function: &str,
    params: &[Val],
) -> Result<Vec<Val>> {
    let target = PluginId::new(service, plugin);
    let export = export_name(store.data(), &target, interface)?;
    store.data_mut().stack.push("supervisor".to_string());
    let outcome = call_raw(store, &target, &export, function, params);
    store.data_mut().stack.pop();
    outcome
}

fn send_request(state: &State, params: &[Val]) -> Result<Val> {
    let Some(Val::Record(request)) = params.first() else {
        bail!("send-request: expected a request record");
    };
    let field = |name: &str| -> Result<&Val> {
        request
            .iter()
            .find(|(field, _)| field == name)
            .map(|(_, value)| value)
            .with_context(|| format!("send-request: request has no {name}"))
    };
    let (Val::String(uri), Val::String(method)) = (field("uri")?, field("method")?) else {
        bail!("send-request: uri and method must be strings");
    };

    let mut headers = Vec::new();
    if let Val::List(items) = field("headers")? {
        for item in items {
            let Val::Record(pair) = item else { continue };
            if let [(_, Val::String(key)), (_, Val::String(value))] = pair.as_slice() {
                headers.push((key.clone(), value.clone()));
            }
        }
    }

    let body: Option<Vec<u8>> = match field("body")? {
        Val::Option(Some(body)) => match body.as_ref() {
            Val::Variant(_, Some(payload)) => match payload.as_ref() {
                Val::String(text) => Some(text.clone().into_bytes()),
                bytes @ Val::List(_) => Some(list_bytes(bytes)?),
                _ => bail!("send-request: unsupported body payload"),
            },
            _ => None,
        },
        _ => None,
    };

    let response = match state.env.http(method, uri, &headers, body.as_deref()) {
        Ok(response) => response,
        Err(error) => return Ok(request_error(format!("Http request error: {error:#}"))),
    };

    if response.status == 500 {
        let detail = if response.body.is_empty() {
            "No response body".to_string()
        } else {
            String::from_utf8_lossy(&response.body).into_owned()
        };
        return Ok(request_error(format!("Http request error: {detail}")));
    }

    let body = if response.body.is_empty() {
        None
    } else {
        let content_type = response.content_type.to_ascii_lowercase();
        let text = || String::from_utf8_lossy(&response.body).into_owned();
        let (tag, payload) = if content_type.contains("application/json") {
            ("json", Val::String(text()))
        } else if content_type.starts_with("text/") {
            ("text", Val::String(text()))
        } else if [
            "application/octet-stream",
            "application/zip",
            "application/wasm",
        ]
        .iter()
        .any(|kind| content_type.contains(kind))
        {
            ("bytes", bytes_val(&response.body))
        } else {
            return Ok(request_error(format!(
                "Unsupported content type in response: {}",
                response.content_type
            )));
        };
        Some(Box::new(Val::Variant(
            tag.to_string(),
            Some(Box::new(payload)),
        )))
    };

    let headers = response
        .headers
        .into_iter()
        .map(|(key, value)| {
            Val::Record(vec![
                ("key".to_string(), Val::String(key)),
                ("value".to_string(), Val::String(value)),
            ])
        })
        .collect();

    Ok(Val::Result(Ok(Some(Box::new(Val::Record(vec![
        ("status".to_string(), Val::U32(u32::from(response.status))),
        ("headers".to_string(), Val::List(headers)),
        ("body".to_string(), Val::Option(body)),
    ]))))))
}

/// The plugin-visible error record, attributed to the host the same way the
/// browser supervisor attributes it.
fn request_error(message: String) -> Val {
    Val::Result(Err(Some(Box::new(Val::Record(vec![
        ("code".to_string(), Val::U32(0)),
        (
            "producer".to_string(),
            Val::Record(vec![
                ("service".to_string(), Val::String("host".to_string())),
                ("plugin".to_string(), Val::String("client".to_string())),
            ]),
        ),
        ("message".to_string(), Val::String(message)),
    ])))))
}

fn bytes_val(bytes: &[u8]) -> Val {
    Val::List(bytes.iter().copied().map(Val::U8).collect())
}

fn list_bytes(val: &Val) -> Result<Vec<u8>> {
    let Val::List(items) = val else {
        bail!("expected a list of bytes");
    };
    items
        .iter()
        .map(|item| match item {
            Val::U8(byte) => Ok(*byte),
            _ => bail!("expected a list of bytes"),
        })
        .collect()
}

fn u8_param(params: &[Val], index: usize) -> Result<u8> {
    match params.get(index) {
        Some(Val::U8(value)) => Ok(*value),
        _ => bail!("parameter {index}: expected u8"),
    }
}

fn string_param(params: &[Val], index: usize) -> Result<&str> {
    match params.get(index) {
        Some(Val::String(value)) => Ok(value),
        _ => bail!("parameter {index}: expected string"),
    }
}

fn bytes_param(params: &[Val], index: usize) -> Result<Vec<u8>> {
    list_bytes(params.get(index).context("missing parameter")?)
}
