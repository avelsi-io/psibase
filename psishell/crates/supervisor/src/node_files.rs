//! Fetching an app's files from the node, with a local cache.
//!
//! A node serves each service's files on that service's subdomain: the plugin
//! `tokens:plugin` is `http://tokens.<root>/plugin.wasm`. Files are cached per
//! chain and revalidated with the node's ETag, so an unchanged file costs one
//! small request and a changed one is picked up the next time it is asked for.
//!
//! Nothing here verifies what the node sends. The ETag says whether the node's
//! copy changed, not whether it is the copy the chain agreed on.

use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result, bail};

use crate::host_env::{HttpResponse, build_agent, http_request};

pub struct NodeFiles {
    agent: ureq::Agent,
    scheme: String,
    /// Host and port of the root domain, e.g. `psibase.localhost:8080`.
    authority: String,
    /// Must be specific to the chain the node serves.
    cache_dir: PathBuf,
}

impl NodeFiles {
    pub fn new(root_domain: &str, cache_dir: PathBuf) -> Result<Self> {
        let root_domain = root_domain.trim_end_matches('/');
        let (scheme, authority) = root_domain
            .split_once("://")
            .with_context(|| format!("node address {root_domain:?} has no scheme"))?;
        if authority.is_empty() || authority.contains('/') {
            bail!("node address {root_domain:?} must be a bare origin, like http://host:port");
        }
        Ok(Self {
            agent: build_agent(root_domain)?,
            scheme: scheme.to_string(),
            authority: authority.to_string(),
            cache_dir,
        })
    }

    fn url(&self, service: &str, path: &str) -> String {
        format!("{}://{service}.{}/{path}", self.scheme, self.authority)
    }

    /// Fetch `path` from `service`'s subdomain and return where the up-to-date
    /// copy is on disk, or `None` if the service has no such file.
    pub fn fetch(&self, service: &str, path: &str) -> Result<Option<PathBuf>> {
        validate_service(service)?;
        validate_path(path)?;

        let file = self.cache_dir.join(service).join(path);
        let etag_file = etag_path(&file);
        let cached_etag = match (file.is_file(), std::fs::read_to_string(&etag_file)) {
            (true, Ok(etag)) if !etag.is_empty() => Some(etag),
            _ => None,
        };

        // Without this the node sends the brotli-compressed form it stores.
        let mut headers = vec![("Accept-Encoding".to_string(), "identity".to_string())];
        if let Some(etag) = &cached_etag {
            headers.push(("If-None-Match".to_string(), etag.clone()));
        }

        let url = self.url(service, path);
        let response = http_request(&self.agent, "GET", &url, &headers, None)
            .with_context(|| format!("fetching {url}"))?;
        match response.status {
            304 if cached_etag.is_some() => Ok(Some(file)),
            200 => {
                if let Some(encoding) = header(&response, "content-encoding")
                    && !encoding.eq_ignore_ascii_case("identity")
                {
                    bail!("{url} was sent with unsupported encoding {encoding:?}");
                }
                let dir = file.parent().context("cache path has no parent")?;
                std::fs::create_dir_all(dir)
                    .with_context(|| format!("creating {}", dir.display()))?;
                // The tag goes away first and comes back last, so an interrupted
                // update leaves a file that will be fetched again, never a new
                // tag beside old contents.
                let _ = std::fs::remove_file(&etag_file);
                write_atomically(&file, &response.body)?;
                if let Some(etag) = header(&response, "etag") {
                    write_atomically(&etag_file, etag.as_bytes())?;
                }
                Ok(Some(file))
            }
            404 => {
                let _ = std::fs::remove_file(&etag_file);
                let _ = std::fs::remove_file(&file);
                Ok(None)
            }
            status => bail!("{url} returned HTTP {status}"),
        }
    }

    /// Run a GraphQL query against `service` and return the `data` object.
    pub fn graphql(&self, service: &str, query: &str) -> Result<serde_json::Value> {
        validate_service(service)?;
        let url = self.url(service, "graphql");
        let headers = [(
            "Content-Type".to_string(),
            "application/graphql".to_string(),
        )];
        let response = http_request(&self.agent, "POST", &url, &headers, Some(query.as_bytes()))
            .with_context(|| format!("querying {url}"))?;
        if response.status != 200 {
            bail!("{url} returned HTTP {}", response.status);
        }
        let mut reply: serde_json::Value = serde_json::from_slice(&response.body)
            .with_context(|| format!("{url} did not return JSON"))?;
        if let Some(errors) = reply.get("errors").filter(|errors| !errors.is_null()) {
            bail!("{url} reported errors: {errors}");
        }
        Ok(reply["data"].take())
    }
}

fn header<'a>(response: &'a HttpResponse, name: &str) -> Option<&'a str> {
    response
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn etag_path(file: &Path) -> PathBuf {
    let mut name = file.file_name().unwrap_or_default().to_os_string();
    name.push(".etag");
    file.with_file_name(name)
}

fn write_atomically(path: &Path, contents: &[u8]) -> Result<()> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".tmp");
    let temporary = path.with_file_name(name);
    std::fs::write(&temporary, contents)
        .with_context(|| format!("writing {}", temporary.display()))?;
    std::fs::rename(&temporary, path).with_context(|| format!("replacing {}", path.display()))
}

/// Service names come from the user and from the node (through `dyn-ld` and
/// component imports) and become part of a URL, a query and a file path.
pub(crate) fn validate_service(service: &str) -> Result<()> {
    let valid = !service.is_empty()
        && service.len() <= 64
        && service
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !valid {
        bail!("invalid service name {service:?}");
    }
    Ok(())
}

/// A relative path of plain segments: no `..`, no empty or hidden segments.
fn validate_path(path: &str) -> Result<()> {
    let valid = !path.is_empty()
        && path.split('/').all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && segment
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        });
    if !valid {
        bail!("invalid file path {path:?}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead as _, BufReader, Write as _};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use super::*;

    /// One scripted reply, and the request line plus headers it was given for.
    struct Exchange {
        reply: &'static str,
        request: Arc<Mutex<Vec<String>>>,
    }

    /// Serve `replies` in order, one connection each, on a loopback port.
    fn serve(replies: Vec<&'static str>) -> (String, Vec<Arc<Mutex<Vec<String>>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let exchanges: Vec<Exchange> = replies
            .into_iter()
            .map(|reply| Exchange {
                reply,
                request: Arc::default(),
            })
            .collect();
        let requests = exchanges.iter().map(|e| e.request.clone()).collect();
        std::thread::spawn(move || {
            for exchange in exchanges {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut lines = Vec::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let line = line.trim_end().to_string();
                    if line.is_empty() {
                        break;
                    }
                    lines.push(line);
                }
                *exchange.request.lock().unwrap() = lines;
                stream.write_all(exchange.reply.as_bytes()).unwrap();
            }
        });
        (format!("http://node.localhost:{port}"), requests)
    }

    fn cache_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("psishell-node-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    const FIRST: &str =
        "HTTP/1.1 200 OK\r\nETag: AAA\r\nContent-Length: 5\r\nConnection: close\r\n\r\nfirst";
    const NOT_MODIFIED: &str =
        "HTTP/1.1 304 Not Modified\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const SECOND: &str =
        "HTTP/1.1 200 OK\r\nETag: BBB\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecond";
    const MISSING: &str =
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    #[test]
    fn a_file_is_cached_revalidated_updated_and_removed() {
        let (root, requests) = serve(vec![FIRST, NOT_MODIFIED, SECOND, MISSING]);
        let cache = cache_dir("lifecycle");
        let files = NodeFiles::new(&root, cache.clone()).unwrap();
        let read = |path: Option<PathBuf>| path.map(|path| std::fs::read(path).unwrap());

        // First sight: downloaded, from the service's own subdomain, uncompressed.
        assert_eq!(
            read(files.fetch("tokens", "plugin.wasm").unwrap()).as_deref(),
            Some(b"first".as_slice())
        );
        let first = requests[0].lock().unwrap().clone();
        assert_eq!(first[0], "GET /plugin.wasm HTTP/1.1");
        assert!(
            first
                .iter()
                .any(|line| line.starts_with("Host: tokens.node.localhost"))
        );
        assert!(first.iter().any(|line| line == "Accept-Encoding: identity"));
        assert!(!first.iter().any(|line| line.starts_with("If-None-Match")));

        // Unchanged on the node: the cached copy is used, after asking.
        assert_eq!(
            read(files.fetch("tokens", "plugin.wasm").unwrap()).as_deref(),
            Some(b"first".as_slice())
        );
        assert!(
            requests[1]
                .lock()
                .unwrap()
                .iter()
                .any(|line| line == "If-None-Match: AAA")
        );

        // Changed on the node: the new contents replace the old.
        assert_eq!(
            read(files.fetch("tokens", "plugin.wasm").unwrap()).as_deref(),
            Some(b"second".as_slice())
        );

        // Gone from the node: reported as absent, and not left in the cache.
        assert_eq!(files.fetch("tokens", "plugin.wasm").unwrap(), None);
        assert!(!cache.join("tokens/plugin.wasm").exists());
        assert!(
            requests[3]
                .lock()
                .unwrap()
                .iter()
                .any(|line| line == "If-None-Match: BBB")
        );

        std::fs::remove_dir_all(&cache).unwrap();
    }

    #[test]
    fn names_that_could_leave_the_cache_or_the_host_are_refused() {
        let files = NodeFiles::new("http://node.localhost:1", cache_dir("names")).unwrap();
        for service in ["", "..", "a/b", "a.b", "Tokens", "tokens+1", "a b"] {
            assert!(files.fetch(service, "plugin.wasm").is_err(), "{service:?}");
        }
        for path in [
            "",
            "/plugin.wasm",
            "../x.wasm",
            "a//b",
            "gpui/../x",
            ".hidden",
            "a b",
        ] {
            assert!(files.fetch("tokens", path).is_err(), "{path:?}");
        }
    }

    #[test]
    fn a_compressed_reply_is_an_error_not_a_corrupt_file() {
        let (root, _) = serve(vec![
            "HTTP/1.1 200 OK\r\nContent-Encoding: br\r\nContent-Length: 3\r\nConnection: close\r\n\r\nxyz",
        ]);
        let cache = cache_dir("encoding");
        let files = NodeFiles::new(&root, cache.clone()).unwrap();
        assert!(files.fetch("tokens", "plugin.wasm").is_err());
        assert!(!cache.join("tokens/plugin.wasm").exists());
    }
}
