//! What the host itself provides to plugins: local storage, a device key, and
//! HTTP access to the node. Everything here is scoped to one chain.

use std::collections::HashMap;
use std::io::Read as _;
use std::net::{SocketAddr, ToSocketAddrs as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Context as _, Result, bail};

/// `supervisor:bridge/database` duration codes.
const DURATION_PERSISTENT: u8 = 0;
const DURATION_SESSION: u8 = 1;

pub struct HostEnv {
    /// e.g. `http://psibase.localhost:8080`. Services are subdomains of it.
    pub root_domain: String,
    client_key: Vec<u8>,
    persistent_path: PathBuf,
    persistent: Mutex<HashMap<String, Vec<u8>>>,
    /// Lives as long as the shell process.
    session: Mutex<HashMap<String, Vec<u8>>>,
    agent: ureq::Agent,
}

pub(crate) struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl HostEnv {
    /// `state_dir` must already be specific to the chain: nothing below it is
    /// shared between networks.
    pub fn new(root_domain: &str, state_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(state_dir)
            .with_context(|| format!("creating {}", state_dir.display()))?;

        let client_key = load_or_create_client_key(&state_dir.join("client-key"))?;

        let persistent_path = state_dir.join("plugin-db.json");
        let persistent = match std::fs::read(&persistent_path) {
            Ok(bytes) => {
                let encoded: HashMap<String, String> = serde_json::from_slice(&bytes)
                    .with_context(|| format!("parsing {}", persistent_path.display()))?;
                encoded
                    .into_iter()
                    .map(|(key, value)| Ok((key, hex_decode(&value)?)))
                    .collect::<Result<_>>()?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("reading {}", persistent_path.display()));
            }
        };

        Ok(Self {
            root_domain: root_domain.trim_end_matches('/').to_string(),
            client_key,
            persistent_path,
            persistent: Mutex::new(persistent),
            session: Mutex::new(HashMap::new()),
            agent: build_agent(root_domain)?,
        })
    }

    pub fn client_key(&self) -> &[u8] {
        &self.client_key
    }

    pub fn db_get(&self, duration: u8, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.db(duration)?.lock().unwrap().get(key).cloned())
    }

    pub fn db_set(&self, duration: u8, key: &str, value: Vec<u8>) -> Result<()> {
        let mut entries = self.db(duration)?.lock().unwrap();
        entries.insert(key.to_string(), value);
        if duration == DURATION_PERSISTENT {
            self.write_persistent(&entries)?;
        }
        Ok(())
    }

    pub fn db_remove(&self, duration: u8, key: &str) -> Result<()> {
        let mut entries = self.db(duration)?.lock().unwrap();
        if entries.remove(key).is_some() && duration == DURATION_PERSISTENT {
            self.write_persistent(&entries)?;
        }
        Ok(())
    }

    fn db(&self, duration: u8) -> Result<&Mutex<HashMap<String, Vec<u8>>>> {
        match duration {
            DURATION_PERSISTENT => Ok(&self.persistent),
            DURATION_SESSION => Ok(&self.session),
            other => bail!("unknown storage duration {other}"),
        }
    }

    fn write_persistent(&self, entries: &HashMap<String, Vec<u8>>) -> Result<()> {
        let encoded: HashMap<&str, String> = entries
            .iter()
            .map(|(key, value)| (key.as_str(), hex_encode(value)))
            .collect();
        let temporary = self.persistent_path.with_extension("json.tmp");
        std::fs::write(&temporary, serde_json::to_vec(&encoded)?)
            .with_context(|| format!("writing {}", temporary.display()))?;
        std::fs::rename(&temporary, &self.persistent_path)
            .with_context(|| format!("replacing {}", self.persistent_path.display()))?;
        Ok(())
    }

    /// Perform a request. Transport failures are `Err`; any HTTP status is `Ok`.
    pub fn http(
        &self,
        method: &str,
        uri: &str,
        headers: &[(String, String)],
        body: Option<&[u8]>,
    ) -> Result<HttpResponse> {
        http_request(&self.agent, method, uri, headers, body)
    }
}

/// Ask a node which chain it serves (`GET /common/chainid`).
///
/// The answer is whatever the node says: nothing here proves it. It is good for
/// catching a misconfiguration, not for deciding to trust a node.
pub fn fetch_chain_id(root_domain: &str) -> Result<String> {
    let root_domain = root_domain.trim_end_matches('/');
    let agent = build_agent(root_domain)?;
    let uri = format!("{root_domain}/common/chainid");
    let response = http_request(&agent, "GET", &uri, &[], None)
        .with_context(|| format!("requesting {uri}"))?;
    if response.status != 200 {
        bail!("{uri} returned HTTP {}", response.status);
    }
    serde_json::from_slice::<String>(&response.body)
        .with_context(|| format!("{uri} did not return a JSON string"))
}

pub(crate) fn http_request(
    agent: &ureq::Agent,
    method: &str,
    uri: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<HttpResponse> {
    let mut request = agent.request(method, uri);
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if lower != "user-agent" && lower != "host" {
            request = request.set(name, value);
        }
    }
    let outcome = match body {
        Some(body) if !body.is_empty() => request.send_bytes(body),
        _ => request.call(),
    };
    let response = match outcome {
        Ok(response) => response,
        // ureq reports 4xx/5xx as errors; the caller wants the response.
        Err(ureq::Error::Status(_, response)) => response,
        Err(error) => bail!("{error}"),
    };

    let status = response.status();
    let content_type = response.content_type().to_string();
    let headers = response
        .headers_names()
        .into_iter()
        .filter_map(|name| {
            let value = response.header(&name)?.to_string();
            Some((name, value))
        })
        .collect();
    let mut body = Vec::new();
    response
        .into_reader()
        .take(64 << 20)
        .read_to_end(&mut body)
        .context("reading response body")?;
    Ok(HttpResponse {
        status,
        headers,
        content_type,
        body,
    })
}

fn load_or_create_client_key(path: &Path) -> Result<Vec<u8>> {
    match std::fs::read(path) {
        Ok(key) if key.len() == 32 => Ok(key),
        Ok(_) => bail!("{} is not a 32-byte key", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut key = vec![0u8; 32];
            getrandom::fill(&mut key)
                .map_err(|error| anyhow::anyhow!("generating client key: {error}"))?;
            std::fs::write(path, &key).with_context(|| format!("writing {}", path.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            }
            Ok(key)
        }
        Err(error) => Err(error).with_context(|| format!("reading {}", path.display())),
    }
}

/// psibase serves every service on a subdomain of the root domain. For a local
/// node that root is a `*.localhost` name, which the system resolver is not
/// guaranteed to resolve, so those are pinned to loopback.
pub(crate) fn build_agent(root_domain: &str) -> Result<ureq::Agent> {
    let authority = root_domain
        .trim_end_matches('/')
        .split_once("://")
        .map_or(root_domain, |(_, rest)| rest);
    let root_host = authority
        .rsplit_once(':')
        .map_or(authority, |(host, _)| host)
        .to_string();
    let is_local = root_host == "localhost" || root_host.ends_with(".localhost");

    let resolver = move |netloc: &str| -> std::io::Result<Vec<SocketAddr>> {
        if is_local {
            let (host, port) = netloc.rsplit_once(':').unwrap_or((netloc, "80"));
            if host == root_host || host.ends_with(&format!(".{root_host}")) {
                let port: u16 = port.parse().map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid port")
                })?;
                return Ok(vec![SocketAddr::from(([127, 0, 0, 1], port))]);
            }
        }
        netloc.to_socket_addrs().map(Iterator::collect)
    };

    Ok(ureq::AgentBuilder::new()
        .resolver(resolver)
        .timeout_connect(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .build())
}

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 0xf) as usize] as char);
    }
    text
}

fn hex_decode(text: &str) -> Result<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        bail!("odd-length hex value");
    }
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).context("invalid hex value"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips() {
        let bytes = vec![0x00, 0x0f, 0xa5, 0xff];
        assert_eq!(hex_encode(&bytes), "000fa5ff");
        assert_eq!(hex_decode("000fa5ff").unwrap(), bytes);
        assert!(hex_decode("abc").is_err());
        assert!(hex_decode("zz").is_err());
    }

    #[test]
    fn persistent_values_survive_reopen_and_session_values_do_not() {
        let dir = std::env::temp_dir().join(format!("psishell-hostenv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let env = HostEnv::new("http://psibase.localhost:8080", &dir).unwrap();
        env.db_set(DURATION_PERSISTENT, "kept", vec![1, 2, 3])
            .unwrap();
        env.db_set(DURATION_SESSION, "dropped", vec![4]).unwrap();
        let key = env.client_key().to_vec();
        drop(env);

        let env = HostEnv::new("http://psibase.localhost:8080", &dir).unwrap();
        assert_eq!(
            env.db_get(DURATION_PERSISTENT, "kept").unwrap(),
            Some(vec![1, 2, 3])
        );
        assert_eq!(env.db_get(DURATION_SESSION, "dropped").unwrap(), None);
        assert_eq!(env.client_key(), key.as_slice());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
