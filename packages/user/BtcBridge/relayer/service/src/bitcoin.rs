//! Bitcoin data handling for the relayer. No I/O.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub fn sha256d(data: &[u8]) -> [u8; 32] {
    Sha256::digest(Sha256::digest(data)).into()
}

/// Decodes a txid/block hash in display order to internal byte order
fn internal(id: &str) -> Result<[u8; 32], String> {
    let mut bytes: [u8; 32] = hex::decode(id)
        .map_err(|e| format!("bad hash {id}: {e}"))?
        .try_into()
        .map_err(|_| format!("bad hash {id}"))?;
    bytes.reverse();
    Ok(bytes)
}
fn display(mut bytes: [u8; 32]) -> String {
    bytes.reverse();
    hex::encode(bytes)
}

/// The Merkle branch of `txid` among a block's `txids` (display order hex,
/// leaf to root, as `btcbridge.deposit` and `btcrelay.signetHeaders` take it)
/// and its position.
pub fn merkle_branch(txids: &[String], txid: &str) -> Result<(Vec<String>, u32), String> {
    let mut index = txids
        .iter()
        .position(|t| t == txid)
        .ok_or_else(|| format!("{txid} is not in the block"))?;
    let position = index as u32;
    let mut nodes = txids
        .iter()
        .map(|t| internal(t))
        .collect::<Result<Vec<_>, _>>()?;
    let mut branch = Vec::new();
    while nodes.len() > 1 {
        if nodes.len() % 2 == 1 {
            nodes.push(*nodes.last().unwrap());
        }
        branch.push(display(nodes[index ^ 1]));
        nodes = nodes
            .chunks(2)
            .map(|pair| {
                let mut both = pair[0].to_vec();
                both.extend_from_slice(&pair[1]);
                sha256d(&both)
            })
            .collect();
        index /= 2;
    }
    Ok((branch, position))
}

/// The Merkle root implied by a branch, in display order
pub fn merkle_root(txid: &str, branch: &[String], mut position: u32) -> Result<String, String> {
    let mut node = internal(txid)?;
    for sibling in branch {
        let sibling = internal(sibling)?;
        let mut both = Vec::with_capacity(64);
        if position & 1 == 1 {
            both.extend_from_slice(&sibling);
            both.extend_from_slice(&node);
        } else {
            both.extend_from_slice(&node);
            both.extend_from_slice(&sibling);
        }
        node = sha256d(&both);
        position >>= 1;
    }
    Ok(display(node))
}

/// The Merkle root field of an 80-byte header, in display order
pub fn header_merkle_root(header_hex: &str) -> Result<String, String> {
    let header = hex::decode(header_hex).map_err(|e| e.to_string())?;
    if header.len() != 80 {
        return Err("header must be 80 bytes".into());
    }
    Ok(display(header[36..68].try_into().unwrap()))
}

/// The block hash of an 80-byte header, in display order
pub fn header_hash(header_hex: &str) -> Result<String, String> {
    let header = hex::decode(header_hex).map_err(|e| e.to_string())?;
    if header.len() != 80 {
        return Err("header must be 80 bytes".into());
    }
    Ok(display(sha256d(&header)))
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|e| *e <= self.data.len())
            .ok_or("truncated transaction")?;
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    fn varint(&mut self) -> Result<u64, String> {
        let b = self.take(1)?[0];
        Ok(match b {
            0xfd => u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as u64,
            0xfe => u32::from_le_bytes(self.take(4)?.try_into().unwrap()) as u64,
            0xff => u64::from_le_bytes(self.take(8)?.try_into().unwrap()),
            n => n as u64,
        })
    }
    fn skip_var(&mut self) -> Result<(), String> {
        let n = self.varint()? as usize;
        self.take(n).map(|_| ())
    }
}

/// The outputs (value, scriptPubKey hex) of a serialized transaction, with or
/// without witness data
pub fn outputs(raw_hex: &str) -> Result<Vec<(u64, String)>, String> {
    let data = hex::decode(raw_hex).map_err(|e| e.to_string())?;
    let mut r = Reader {
        data: &data,
        pos: 0,
    };
    r.take(4)?;
    let mut inputs = r.varint()?;
    if inputs == 0 {
        // Segwit marker and flag
        if r.take(1)?[0] != 1 {
            return Err("bad segwit flag".into());
        }
        inputs = r.varint()?;
    }
    for _ in 0..inputs {
        r.take(36)?;
        r.skip_var()?;
        r.take(4)?;
    }
    let count = r.varint()?;
    let mut result = Vec::new();
    for _ in 0..count {
        let value = u64::from_le_bytes(r.take(8)?.try_into().unwrap());
        let n = r.varint()? as usize;
        result.push((value, hex::encode(r.take(n)?)));
    }
    Ok(result)
}

/// Whether a scriptPubKey is P2WSH, the form of every deposit address
pub fn is_p2wsh(script_hex: &str) -> bool {
    script_hex.len() == 68 && script_hex.starts_with("0020")
}

/// Appends the BIP 380 checksum to an output descriptor
pub fn descriptor_with_checksum(desc: &str) -> Result<String, String> {
    const INPUT: &str = "0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#\"\\ ";
    const CHARSET: &[u8] = b"qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    fn polymod(c: u64, val: u64) -> u64 {
        let c0 = c >> 35;
        let mut c = ((c & 0x7ffffffff) << 5) ^ val;
        for (bit, k) in [
            0xf5dee51989u64,
            0xa9fdca3312,
            0x1bab10e32d,
            0x3706b1677a,
            0x644d626ffd,
        ]
        .iter()
        .enumerate()
        {
            if c0 & (1 << bit) != 0 {
                c ^= k;
            }
        }
        c
    }
    let mut c = 1u64;
    let mut cls = 0u64;
    let mut clscount = 0;
    for ch in desc.chars() {
        let pos = INPUT
            .find(ch)
            .ok_or_else(|| format!("invalid descriptor character {ch:?}"))? as u64;
        c = polymod(c, pos & 31);
        cls = cls * 3 + (pos >> 5);
        clscount += 1;
        if clscount == 3 {
            c = polymod(c, cls);
            cls = 0;
            clscount = 0;
        }
    }
    if clscount > 0 {
        c = polymod(c, cls);
    }
    for _ in 0..8 {
        c = polymod(c, 0);
    }
    c ^= 1;
    let sum: String = (0..8)
        .map(|j| CHARSET[((c >> (5 * (7 - j))) & 31) as usize] as char)
        .collect();
    Ok(format!("{desc}#{sum}"))
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

pub fn rpc_body(method: &str, params: Value) -> String {
    json!({"jsonrpc": "2.0", "id": "x-btcrelay", "method": method, "params": params}).to_string()
}

/// An RPC error: (code, message)
pub type RpcError = (i64, String);

/// The result of a JSON-RPC reply. Bitcoin Core replies to errors with
/// HTTP 4xx/5xx and an error object, so the body decides.
pub fn rpc_result(status: u16, body: &str) -> Result<Result<Value, RpcError>, String> {
    if status == 0 {
        return Err("Bitcoin RPC: no reply".into());
    }
    if status == 401 || status == 403 {
        return Err(format!("Bitcoin RPC: HTTP {status}: check the RPC credentials"));
    }
    let v: Value = serde_json::from_str(body)
        .map_err(|_| format!("Bitcoin RPC: HTTP {status}: {}", local_agent::truncate(body, 200)))?;
    match &v["error"] {
        Value::Null => Ok(Ok(v["result"].clone())),
        e => Ok(Err((
            e["code"].as_i64().unwrap_or(0),
            e["message"].as_str().unwrap_or("unknown error").to_string(),
        ))),
    }
}

pub fn rpc_batch_body(calls: &[(&str, Value)]) -> String {
    Value::Array(
        calls
            .iter()
            .enumerate()
            .map(|(n, (method, params))| {
                json!({"jsonrpc": "2.0", "id": n, "method": method, "params": params})
            })
            .collect(),
    )
    .to_string()
}

/// The results of a batch reply, in call order
pub fn rpc_batch_results(status: u16, body: &str, n: usize) -> Result<Vec<Value>, String> {
    if status == 0 {
        return Err("Bitcoin RPC: no reply".into());
    }
    if status == 401 || status == 403 {
        return Err(format!("Bitcoin RPC: HTTP {status}: check the RPC credentials"));
    }
    let v: Value = serde_json::from_str(body)
        .map_err(|_| format!("Bitcoin RPC: HTTP {status}: {}", local_agent::truncate(body, 200)))?;
    let replies = v.as_array().ok_or("Bitcoin RPC: batch reply is not an array")?;
    let mut results = vec![Value::Null; n];
    let mut seen = vec![false; n];
    for r in replies {
        let id = r["id"].as_u64().filter(|id| (*id as usize) < n).ok_or("Bitcoin RPC: bad batch id")? as usize;
        if !r["error"].is_null() {
            return Err(format!(
                "Bitcoin RPC: {} ({})",
                r["error"]["message"].as_str().unwrap_or("unknown error"),
                r["error"]["code"]
            ));
        }
        results[id] = r["result"].clone();
        seen[id] = true;
    }
    if seen.iter().any(|s| !s) {
        return Err("Bitcoin RPC: incomplete batch reply".into());
    }
    Ok(results)
}

/// Confirmations of an Esplora transaction status object
pub fn esplora_confirmations(status: &Value, tip: u64) -> u64 {
    if status["confirmed"].as_bool() != Some(true) {
        return 0;
    }
    match status["block_height"].as_u64() {
        Some(h) if h <= tip => tip - h + 1,
        _ => 0,
    }
}

/// Errors from a broadcast that mean the transaction is already known or
/// already superseded, not that the broadcast should be retried
pub fn benign_broadcast_error(message: &str) -> bool {
    let m = message.to_lowercase();
    ["already", "conflict", "spent", "missing", "insufficient fee"]
        .iter()
        .any(|s| m.contains(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Bitcoin mainnet block 100000: four transactions
    const TXIDS: [&str; 4] = [
        "8c14f0db3df150123e6f3dbbf30f8b955a8249b62ac1d1ff16284aefa3d06d87",
        "fff2525b8931402dd09222c50775608f75787bd2b87e56995a7bdd30f79702c4",
        "6359f0868171b1d194cbee1af2f16ea598ae8fad666d9b012c8ed2b79a236ec4",
        "e9a66845e05d5abc0ad04ec80f774a7e585c6e8db975962d069a522137b80c1d",
    ];
    const ROOT: &str = "f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766";
    const HEADER: &str = "0100000050120119172a610421a6c3011dd330d9df07b63616c2cc1f1cd00200000000006657a9252aacd5c0b2940996ecff952228c3067cc38d4885efb5a4ac4247e9f337221b4d4c86041b0f2b5710";

    #[test]
    fn merkle_branches_reach_the_header_root() {
        assert_eq!(header_merkle_root(HEADER).unwrap(), ROOT);
        assert_eq!(
            header_hash(HEADER).unwrap(),
            "000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506"
        );
        let ids: Vec<String> = TXIDS.iter().map(|s| s.to_string()).collect();
        for (n, txid) in TXIDS.iter().enumerate() {
            let (branch, pos) = merkle_branch(&ids, txid).unwrap();
            assert_eq!(pos, n as u32);
            assert_eq!(branch.len(), 2);
            assert_eq!(merkle_root(txid, &branch, pos).unwrap(), ROOT);
        }
        // Odd count: the last node pairs with itself
        let three = &ids[..3];
        let (branch, pos) = merkle_branch(three, &ids[2]).unwrap();
        assert_eq!(branch[0], ids[2]);
        assert_eq!(pos, 2);
        // A lone coinbase has an empty branch
        let (branch, _) = merkle_branch(&ids[..1], &ids[0]).unwrap();
        assert!(branch.is_empty());
        assert!(merkle_branch(&ids, &"00".repeat(32)).is_err());
    }

    #[test]
    fn parses_outputs_with_and_without_witness() {
        // Legacy: block 100000's second transaction
        let legacy = "0100000001032e38e9c0a84c6046d687d10556dcacc41d275ec55fc00779ac88fdf357a187000000008c493046022100c352d3dd993a981beba4a63ad15c209275ca9470abfcd57da93b58e4eb5dce82022100840792bc1f456062819f15d33ee7055cf7b5ee1af1ebcc6028d9cdb1c3af7748014104f46db5e9d61a9dc27b8d64ad23e7383a4e6ca164593c2527c038c0857eb67ee8e825dca65046b82c9331586c82e0fd1f633f25f87c161bc6f8a630121df2b3d3ffffffff0200e32321000000001976a914c398efa9c392ba6013c5e04ee729755ef7f58b3288ac000fe208010000001976a914948c765a6914d43f2a7ac177da2c2f6b52de3d7c88ac00000000";
        let outs = outputs(legacy).unwrap();
        assert_eq!(outs.len(), 2);
        assert_eq!(outs[0].0, 556_000_000);
        assert_eq!(outs[1].0, 4_444_000_000);
        assert_eq!(outs[0].1, "76a914c398efa9c392ba6013c5e04ee729755ef7f58b3288ac");
        // Segwit, one input with a witness, a P2WSH output and a P2WPKH output
        let p2wsh = format!("0020{}", "11".repeat(32));
        let segwit = format!(
            "02000000000101{}{}00{}02{}22{}{}16{}{}{}",
            "22".repeat(32),
            "01000000",
            "fdffffff",
            "e803000000000000",
            p2wsh,
            "d007000000000000",
            "0014",
            "33".repeat(20),
            "0102aabb00000000"
        );
        let outs = outputs(&segwit).unwrap();
        assert_eq!(outs, vec![(1000, p2wsh.clone()), (2000, format!("0014{}", "33".repeat(20)))]);
        assert!(is_p2wsh(&outs[0].1));
        assert!(!is_p2wsh(&outs[1].1));
        assert!(outputs("0200").is_err());
    }

    #[test]
    fn descriptor_checksums_match_bitcoin_core() {
        // From `bitcoin-cli getdescriptorinfo`
        assert_eq!(
            descriptor_with_checksum("addr(bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080)").unwrap(),
            "addr(bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080)#8pk5s7ya"
        );
    }

    #[test]
    fn encodes_base64() {
        assert_eq!(base64(b"user:pass"), "dXNlcjpwYXNz");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(base64(b"a"), "YQ==");
    }

    #[test]
    fn reads_rpc_replies() {
        assert_eq!(
            rpc_result(200, r#"{"result":5,"error":null,"id":"x"}"#).unwrap(),
            Ok(json!(5))
        );
        assert_eq!(
            rpc_result(500, r#"{"result":null,"error":{"code":-5,"message":"No such mempool or blockchain transaction"},"id":"x"}"#).unwrap(),
            Err((-5, "No such mempool or blockchain transaction".to_string()))
        );
        assert!(rpc_result(401, "").unwrap_err().contains("credentials"));
        assert!(rpc_result(0, "").is_err());

        let body = rpc_batch_body(&[("getblockhash", json!([1])), ("getblockhash", json!([2]))]);
        let calls: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(calls[1]["id"], 1);
        assert_eq!(calls[1]["params"], json!([2]));
        // Replies may come in any order
        assert_eq!(
            rpc_batch_results(200, r#"[{"result":"b","error":null,"id":1},{"result":"a","error":null,"id":0}]"#, 2).unwrap(),
            vec![json!("a"), json!("b")]
        );
        assert!(rpc_batch_results(200, r#"[{"result":"a","error":null,"id":0}]"#, 2).is_err());
        assert!(rpc_batch_results(
            200,
            r#"[{"result":null,"error":{"code":-8,"message":"Block height out of range"},"id":0}]"#,
            1
        )
        .unwrap_err()
        .contains("out of range"));
    }

    #[test]
    fn reads_esplora_status() {
        let s: Value = serde_json::from_str(
            r#"{"confirmed":true,"block_height":100,"block_hash":"00","block_time":1}"#,
        )
        .unwrap();
        assert_eq!(esplora_confirmations(&s, 105), 6);
        assert_eq!(esplora_confirmations(&json!({"confirmed": false}), 105), 0);
        assert!(benign_broadcast_error("txn-already-known"));
        assert!(benign_broadcast_error("bad-txns-inputs-missingorspent"));
        assert!(!benign_broadcast_error("non-mandatory-script-verify-flag"));
    }
}
