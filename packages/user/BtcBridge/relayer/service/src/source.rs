//! Bitcoin data from either a Bitcoin Core node (JSON-RPC) or an Esplora HTTP API
use crate::bitcoin::{self, RpcError};
use local_agent::{Request, Run, Step};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Core,
    Esplora,
}

/// Where Bitcoin data comes from. `password` is never returned to the browser.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub kind: Kind,
    /// `http(s)://host[:port][/path]`
    pub url: String,
    pub user: String,
    pub password: String,
    /// The watch-only descriptor wallet that holds the deposit addresses (Core)
    pub wallet: String,
}

pub struct Proof {
    pub raw: String,
    pub block: String,
    pub siblings: Vec<String>,
    pub position: u32,
}

pub struct SignetBlock {
    pub header: String,
    pub coinbase: String,
    pub branch: Vec<String>,
}

struct Url {
    tls: bool,
    host: String,
    path: String,
}

fn parse_url(url: &str) -> Result<Url, String> {
    let (tls, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("Bitcoin source URL must start with http:// or https://".into());
    };
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    if host.is_empty() {
        return Err("Bitcoin source URL has no host".into());
    }
    let path = path.trim_end_matches('/');
    Ok(Url {
        tls,
        host: host.into(),
        path: if path.is_empty() {
            String::new()
        } else {
            format!("/{path}")
        },
    })
}

/// Plain `http://` may carry RPC credentials, so it is allowed only to this
/// machine or a private network: `localhost`, loopback (127.0.0.0/8, ::1),
/// RFC 1918 (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10)
/// and IPv6 unique local (fc00::/7) addresses. Any other host, including host
/// names other than `localhost`, needs `https://`.
pub fn validate_url(url: &str) -> Result<(), String> {
    let url = parse_url(url)?;
    if !url.tls && !private_host(&url.host) {
        return Err(
            "Use https:// for this host: http:// is allowed only to localhost and private network addresses"
                .into(),
        );
    }
    Ok(())
}

/// Whether two source URLs reach the same server: same scheme, host and port
pub fn same_server(a: &str, b: &str) -> bool {
    match (parse_url(a), parse_url(b)) {
        (Ok(a), Ok(b)) => a.tls == b.tls && a.host.eq_ignore_ascii_case(&b.host),
        _ => false,
    }
}

/// `host[:port]` without the port
fn host_name(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        return rest.split(']').next().unwrap_or("");
    }
    match authority.rsplit_once(':') {
        Some((host, _)) if !host.contains(':') => host,
        _ => authority,
    }
}

fn private_host(authority: &str) -> bool {
    use std::net::IpAddr;
    let host = host_name(authority);
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(a)) => a.is_loopback() || a.is_private() || a.is_link_local(),
        Ok(IpAddr::V6(a)) => {
            let first = a.segments()[0];
            a.is_loopback() || first & 0xffc0 == 0xfe80 || first & 0xfe00 == 0xfc00
        }
        Err(_) => false,
    }
}

impl Source {
    fn request(&self, method: &str, target: &str, content_type: &str, body: String) -> Step<Request> {
        let url = parse_url(&self.url)?;
        let mut headers = Vec::new();
        if !self.user.is_empty() || !self.password.is_empty() {
            let auth = bitcoin::base64(format!("{}:{}", self.user, self.password).as_bytes());
            headers.push(("Authorization".into(), format!("Basic {auth}")));
        }
        Ok(Request {
            node: false,
            tls: url.tls,
            host: url.host,
            method: method.into(),
            target: format!("{}{}", url.path, target),
            content_type: content_type.into(),
            headers,
            body,
        })
    }

    // ---------------------------------------------------------- Bitcoin Core

    fn call(&self, run: &mut Run, wallet: bool, method: &str, params: Value) -> Step<Result<Value, RpcError>> {
        let target = if wallet {
            format!("/wallet/{}", self.wallet)
        } else {
            "/".into()
        };
        let req = self.request("POST", &target, "application/json", bitcoin::rpc_body(method, params))?;
        let reply = run.http(req)?;
        Ok(bitcoin::rpc_result(reply.status, &reply.body)?)
    }

    fn rpc(&self, run: &mut Run, method: &str, params: Value) -> Step<Value> {
        self.call(run, false, method, params)?
            .map_err(|(code, m)| format!("Bitcoin RPC {method}: {m} ({code})").into())
    }

    fn wallet_rpc(&self, run: &mut Run, method: &str, params: Value) -> Step<Value> {
        self.call(run, true, method, params)?
            .map_err(|(code, m)| format!("Bitcoin RPC {method}: {m} ({code})").into())
    }

    /// Loads, or creates, the watch-only descriptor wallet
    fn ensure_wallet(&self, run: &mut Run) -> Step<()> {
        let loaded = self.rpc(run, "listwallets", json!([]))?;
        if loaded.as_array().is_some_and(|l| l.iter().any(|w| w == self.wallet.as_str())) {
            return Ok(());
        }
        match self.call(run, false, "loadwallet", json!([self.wallet]))? {
            Ok(_) => Ok(()),
            Err((-35, _)) => Ok(()),
            Err((-18, _)) => {
                // disable_private_keys, blank, passphrase, avoid_reuse, descriptors
                self.rpc(run, "createwallet", json!([self.wallet, true, true, "", false, true]))?;
                Ok(())
            }
            Err((code, m)) => Err(format!("Bitcoin RPC loadwallet: {m} ({code})").into()),
        }
    }

    fn batch(&self, run: &mut Run, calls: &[(&str, Value)]) -> Step<Vec<Value>> {
        if calls.is_empty() {
            return Ok(vec![]);
        }
        let req = self.request("POST", "/", "application/json", bitcoin::rpc_batch_body(calls))?;
        let reply = run.http(req)?;
        Ok(bitcoin::rpc_batch_results(reply.status, &reply.body, calls.len())?)
    }

    /// Adds output descriptors (`addr(...)`, `raw(...)`) to the watch-only
    /// wallet, rescanning from `since` (Unix time)
    pub fn watch(&self, run: &mut Run, descriptors: &[String], since: u64) -> Step<()> {
        if self.kind != Kind::Core || descriptors.is_empty() {
            return Ok(());
        }
        self.ensure_wallet(run)?;
        let requests = descriptors
            .iter()
            .map(|d| {
                Ok(json!({
                    "desc": bitcoin::descriptor_with_checksum(d)?,
                    "timestamp": since,
                    "label": "btcbridge-deposit",
                }))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let results = self.wallet_rpc(run, "importdescriptors", json!([requests]))?;
        for r in results.as_array().ok_or("importdescriptors: unexpected reply")? {
            if r["success"].as_bool() != Some(true) {
                return Err(format!("importdescriptors: {}", r["error"]).into());
            }
        }
        Ok(())
    }

    // ---------------------------------------------------------- Esplora

    fn esplora_get(&self, run: &mut Run, target: &str) -> Step<Option<String>> {
        let req = self.request("GET", target, "", String::new())?;
        let reply = run.http(req)?;
        if reply.status == 404 {
            return Ok(None);
        }
        Ok(Some(reply.ok(&format!("Esplora {target}"))?.to_string()))
    }

    fn esplora(&self, run: &mut Run, target: &str) -> Step<String> {
        self.esplora_get(run, target)?
            .ok_or_else(|| format!("Esplora {target}: not found").into())
    }

    fn esplora_json(&self, run: &mut Run, target: &str) -> Step<Value> {
        let body = self.esplora(run, target)?;
        Ok(serde_json::from_str(&body).map_err(|e| format!("Esplora {target}: {e}"))?)
    }

    // ---------------------------------------------------------- common

    pub fn tip_height(&self, run: &mut Run) -> Step<u64> {
        match self.kind {
            Kind::Core => Ok(self.rpc(run, "getblockcount", json!([]))?.as_u64().ok_or("getblockcount")?),
            Kind::Esplora => Ok(self
                .esplora(run, "/blocks/tip/height")?
                .trim()
                .parse()
                .map_err(|_| "Esplora tip height")?),
        }
    }

    pub fn block_hash(&self, run: &mut Run, height: u64) -> Step<String> {
        match self.kind {
            Kind::Core => Ok(self.rpc(run, "getblockhash", json!([height]))?.as_str().ok_or("getblockhash")?.to_string()),
            Kind::Esplora => Ok(self.esplora(run, &format!("/block-height/{height}"))?.trim().to_string()),
        }
    }

    pub fn header(&self, run: &mut Run, hash: &str) -> Step<String> {
        match self.kind {
            Kind::Core => Ok(self.rpc(run, "getblockheader", json!([hash, false]))?.as_str().ok_or("getblockheader")?.to_string()),
            Kind::Esplora => Ok(self.esplora(run, &format!("/block/{hash}/header"))?.trim().to_string()),
        }
    }

    /// Raw headers at heights `from..to`
    pub fn headers(&self, run: &mut Run, from: u64, to: u64) -> Step<Vec<String>> {
        match self.kind {
            Kind::Core => {
                let hashes = self.batch(run, &(from..to).map(|h| ("getblockhash", json!([h]))).collect::<Vec<_>>())?;
                let calls: Vec<_> = hashes.iter().map(|h| ("getblockheader", json!([h, false]))).collect();
                self.batch(run, &calls)?
                    .into_iter()
                    .map(|h| h.as_str().map(String::from).ok_or_else(|| "getblockheader".into()))
                    .collect()
            }
            Kind::Esplora => (from..to)
                .map(|h| {
                    let hash = self.block_hash(run, h)?;
                    self.header(run, &hash)
                })
                .collect(),
        }
    }

    /// Signet blocks at heights `from..to`
    pub fn signet_blocks(&self, run: &mut Run, from: u64, to: u64) -> Step<Vec<SignetBlock>> {
        match self.kind {
            Kind::Core => {
                let hashes = self.batch(run, &(from..to).map(|h| ("getblockhash", json!([h]))).collect::<Vec<_>>())?;
                let headers = self.batch(run, &hashes.iter().map(|h| ("getblockheader", json!([h, false]))).collect::<Vec<_>>())?;
                let blocks = self.batch(run, &hashes.iter().map(|h| ("getblock", json!([h, 1]))).collect::<Vec<_>>())?;
                let mut txids = Vec::new();
                for b in &blocks {
                    let ids: Vec<String> = serde_json::from_value(b["tx"].clone()).map_err(|e| format!("getblock: {e}"))?;
                    txids.push(ids);
                }
                let calls: Vec<_> = txids
                    .iter()
                    .zip(&hashes)
                    .map(|(ids, h)| ("getrawtransaction", json!([ids.first(), false, h])))
                    .collect();
                let coinbases = self.batch(run, &calls)?;
                let mut result = Vec::new();
                for ((header, coinbase), ids) in headers.iter().zip(&coinbases).zip(&txids) {
                    let id = ids.first().ok_or("block has no transactions")?;
                    let (branch, _) = bitcoin::merkle_branch(ids, id)?;
                    result.push(SignetBlock {
                        header: header.as_str().ok_or("getblockheader")?.into(),
                        coinbase: coinbase.as_str().ok_or("getrawtransaction")?.into(),
                        branch,
                    });
                }
                Ok(result)
            }
            Kind::Esplora => (from..to)
                .map(|h| {
                    let hash = self.block_hash(run, h)?;
                    self.signet_block(run, &hash)
                })
                .collect(),
        }
    }

    /// Block time of a header
    pub fn block_time(&self, run: &mut Run, hash: &str) -> Step<u64> {
        let header = hex::decode(self.header(run, hash)?).map_err(|e| e.to_string())?;
        if header.len() != 80 {
            return Err("header must be 80 bytes".into());
        }
        Ok(u32::from_le_bytes(header[68..72].try_into().unwrap()) as u64)
    }

    fn block_txids(&self, run: &mut Run, hash: &str) -> Step<Vec<String>> {
        let block = self.rpc(run, "getblock", json!([hash, 1]))?;
        Ok(serde_json::from_value(block["tx"].clone()).map_err(|e| format!("getblock: {e}"))?)
    }

    /// A signet header with its coinbase transaction and the coinbase's Merkle branch
    pub fn signet_block(&self, run: &mut Run, hash: &str) -> Step<SignetBlock> {
        let header = self.header(run, hash)?;
        match self.kind {
            Kind::Core => {
                let txids = self.block_txids(run, hash)?;
                let coinbase_id = txids.first().ok_or("block has no transactions")?.clone();
                let coinbase = self
                    .rpc(run, "getrawtransaction", json!([coinbase_id, false, hash]))?
                    .as_str()
                    .ok_or("getrawtransaction")?
                    .to_string();
                let (branch, _) = bitcoin::merkle_branch(&txids, &coinbase_id)?;
                Ok(SignetBlock { header, coinbase, branch })
            }
            Kind::Esplora => {
                let coinbase_id = self.esplora(run, &format!("/block/{hash}/txid/0"))?.trim().to_string();
                let coinbase = self.esplora(run, &format!("/tx/{coinbase_id}/hex"))?.trim().to_string();
                let proof = self.esplora_json(run, &format!("/tx/{coinbase_id}/merkle-proof"))?;
                let branch: Vec<String> =
                    serde_json::from_value(proof["merkle"].clone()).map_err(|e| format!("merkle-proof: {e}"))?;
                if bitcoin::merkle_root(&coinbase_id, &branch, 0)? != bitcoin::header_merkle_root(&header)? {
                    return Err("Esplora coinbase proof does not match the header".into());
                }
                Ok(SignetBlock { header, coinbase, branch })
            }
        }
    }

    /// Confirmations of a transaction, or None if the source does not know it
    pub fn confirmations(&self, run: &mut Run, txid: &str, tip: u64) -> Step<Option<u64>> {
        match self.kind {
            Kind::Core => match self.core_tx(run, txid)? {
                Some(tx) => Ok(Some(tx["confirmations"].as_i64().unwrap_or(0).max(0) as u64)),
                None => Ok(None),
            },
            Kind::Esplora => match self.esplora_get(run, &format!("/tx/{txid}/status"))? {
                Some(body) => {
                    let status: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
                    Ok(Some(bitcoin::esplora_confirmations(&status, tip)))
                }
                None => Ok(None),
            },
        }
    }

    /// A transaction with `hex`, `blockhash` and `confirmations`: from the watch
    /// wallet, which sees deposits and the bridge's spends of them, otherwise
    /// from the node's mempool or transaction index
    fn core_tx(&self, run: &mut Run, txid: &str) -> Step<Option<Value>> {
        self.ensure_wallet(run)?;
        match self.call(run, true, "gettransaction", json!([txid, true]))? {
            Ok(tx) => return Ok(Some(tx)),
            Err((-5, _)) => {}
            Err((code, m)) => return Err(format!("Bitcoin RPC gettransaction: {m} ({code})").into()),
        }
        match self.call(run, false, "getrawtransaction", json!([txid, true]))? {
            Ok(tx) => Ok(Some(tx)),
            Err((-5, _)) => Ok(None),
            Err((code, m)) => Err(format!("Bitcoin RPC getrawtransaction: {m} ({code})").into()),
        }
    }

    /// The inclusion proof of a confirmed transaction
    pub fn proof(&self, run: &mut Run, txid: &str) -> Step<Proof> {
        match self.kind {
            Kind::Core => {
                let tx = self.core_tx(run, txid)?.ok_or_else(|| format!("unknown transaction {txid}"))?;
                let raw = tx["hex"].as_str().ok_or("transaction without hex")?.to_string();
                let block = tx["blockhash"].as_str().ok_or("transaction is not in a block")?.to_string();
                let txids = self.block_txids(run, &block)?;
                let (siblings, position) = bitcoin::merkle_branch(&txids, txid)?;
                Ok(Proof { raw, block, siblings, position })
            }
            Kind::Esplora => {
                let raw = self.esplora(run, &format!("/tx/{txid}/hex"))?.trim().to_string();
                let status = self.esplora_json(run, &format!("/tx/{txid}/status"))?;
                let block = status["block_hash"].as_str().ok_or("transaction is not in a block")?.to_string();
                let proof = self.esplora_json(run, &format!("/tx/{txid}/merkle-proof"))?;
                let siblings: Vec<String> =
                    serde_json::from_value(proof["merkle"].clone()).map_err(|e| format!("merkle-proof: {e}"))?;
                let position = proof["pos"].as_u64().ok_or("merkle-proof without pos")? as u32;
                Ok(Proof { raw, block, siblings, position })
            }
        }
    }

    /// Transactions paying any of `addresses` with at least `required` confirmations
    pub fn deposits(&self, run: &mut Run, addresses: &[String], required: u64, tip: u64) -> Step<Vec<String>> {
        let mut txids = Vec::new();
        match self.kind {
            Kind::Core => {
                if addresses.is_empty() {
                    return Ok(txids);
                }
                let unspent = self.wallet_rpc(run, "listunspent", json!([required, 9_999_999, addresses]))?;
                for u in unspent.as_array().ok_or("listunspent: unexpected reply")? {
                    txids.push(u["txid"].as_str().ok_or("listunspent: no txid")?.to_string());
                }
            }
            Kind::Esplora => {
                for a in addresses {
                    let utxos = self.esplora_json(run, &format!("/address/{a}/utxo"))?;
                    for u in utxos.as_array().ok_or("Esplora utxo: unexpected reply")? {
                        if bitcoin::esplora_confirmations(&u["status"], tip) >= required {
                            txids.push(u["txid"].as_str().ok_or("Esplora utxo: no txid")?.to_string());
                        }
                    }
                }
            }
        }
        txids.sort();
        txids.dedup();
        Ok(txids)
    }

    /// Broadcasts a transaction. Returns the source's error message on refusal.
    pub fn broadcast(&self, run: &mut Run, raw: &str) -> Step<Result<(), String>> {
        match self.kind {
            Kind::Core => Ok(self
                .call(run, false, "sendrawtransaction", json!([raw]))?
                .map(|_| ())
                .map_err(|(_, m)| m)),
            Kind::Esplora => {
                let req = self.request("POST", "/tx", "text/plain", raw.to_string())?;
                let reply = run.http(req)?;
                match reply.status {
                    200..=299 => Ok(Ok(())),
                    0 => Err("Esplora broadcast: no reply".into()),
                    _ => Ok(Err(reply.body)),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_source_urls() {
        let u = parse_url("https://mempool.space/signet/api/").unwrap();
        assert!(u.tls);
        assert_eq!(u.host, "mempool.space");
        assert_eq!(u.path, "/signet/api");
        let u = parse_url("http://127.0.0.1:18443").unwrap();
        assert!(!u.tls);
        assert_eq!(u.host, "127.0.0.1:18443");
        assert_eq!(u.path, "");
        assert!(parse_url("ftp://x").is_err());
        assert!(parse_url("http://").is_err());
    }

    #[test]
    fn plain_http_only_to_private_hosts() {
        for ok in [
            "http://127.0.0.1:18443",
            "http://127.8.9.10",
            "http://localhost:8332/",
            "http://10.0.0.5:8332",
            "http://172.16.1.1:8332",
            "http://172.31.255.1",
            "http://192.168.1.20:8332",
            "http://169.254.3.4",
            "http://[::1]:8332",
            "http://[fe80::1]:8332",
            "http://[fd12:3456::1]:8332",
            "https://mempool.space/signet/api",
            "https://203.0.113.9:8332",
        ] {
            assert!(validate_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://mempool.space/signet/api",
            "http://203.0.113.9:8332",
            "http://172.32.0.1",
            "http://bitcoind:8332",
            "http://[2001:db8::1]:8332",
            "http://localhost.example.com",
        ] {
            assert!(validate_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn same_server_compares_scheme_host_and_port() {
        assert!(same_server("http://127.0.0.1:18443", "http://127.0.0.1:18443/wallet"));
        assert!(same_server("https://Example.com/api", "https://example.com/other"));
        assert!(!same_server("http://127.0.0.1:18443", "http://127.0.0.1:18444"));
        assert!(!same_server("http://127.0.0.1:18443", "https://127.0.0.1:18443"));
        assert!(!same_server("http://127.0.0.1:18443", "http://10.0.0.1:18443"));
    }
}
