//! Decides a provider's work from a signhash snapshot. No I/O.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How far the chain's clock may be from this node's clock
pub const MAX_CLOCK_SKEW: u64 = 120;

/// The fields of a signing request that must never change once it is final
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub id: u64,
    pub key: u32,
    pub provider: String,
    pub path: Vec<u32>,
    pub hash: String,
    pub public_key: String,
    pub requested_block: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Work {
    pub deployment: String,
    pub block_num: u64,
    pub commit_num: u64,
    /// Keys to publish: (key id, extended public key)
    pub keys: Vec<(u32, String)>,
    /// Signatures to publish: (request id, r||s hex)
    pub signatures: Vec<(u64, String)>,
    /// Requests signed by this work, to journal before publication
    pub journal: Vec<JournalEntry>,
    /// Keys and requests that are not final yet
    pub waiting_keys: Vec<u32>,
    pub waiting_requests: Vec<u64>,
}

fn num(v: &Value, key: &str) -> Result<u64, String> {
    v.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("Missing integer {key}"))
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing string {key}"))
}

/// The chain's signing deployment, if signhash is initialized
pub fn deployment(snapshot: &Value) -> Option<&str> {
    snapshot["config"]["deployment"].as_str()
}

/// Checks that every root published in `keys` (signhash key rows of one
/// provider) derives from `master`. Returns how many it checked.
pub fn check_roots(master: &str, keys: &[Value]) -> Result<usize, String> {
    let mut checked = 0;
    for k in keys {
        let root = text(k, "public_root")?;
        if root.is_empty() {
            continue;
        }
        let id = u32::try_from(num(k, "id")?).map_err(|e| e.to_string())?;
        if signing_core::public_key(master, id)? != root {
            return Err(format!(
                "This key does not derive the root published for signhash key {id}"
            ));
        }
        checked += 1;
    }
    Ok(checked)
}

/// Checks the snapshot the way the reference daemon does and returns the
/// provider's final, actionable work. `journal(id)` returns the entry recorded
/// when request `id` was signed before, if any. Signs at most `limit` items.
pub fn plan(
    snapshot: &Value,
    provider: &str,
    master: &str,
    pinned: &str,
    local_time: u64,
    limit: usize,
    journal: impl Fn(u64) -> Option<JournalEntry>,
) -> Result<Work, String> {
    let deployment = deployment(snapshot).ok_or("Signing service is not initialized")?;
    if deployment != pinned {
        return Err(format!(
            "Signing deployment identity mismatch: chain has {deployment}, this provider is pinned to {pinned}"
        ));
    }
    let providers = snapshot["config"]["providers"]
        .as_array()
        .ok_or("Missing providers")?;
    if !providers.iter().any(|p| p == provider) {
        return Err(format!("{provider} is not a provider of this signing deployment"));
    }
    let block_num = num(snapshot, "block_num")?;
    let commit_num = num(snapshot, "commit_num")?;
    if num(snapshot, "now")?.abs_diff(local_time) > MAX_CLOCK_SKEW || commit_num > block_num {
        return Err("Stale or invalid Psibase finality state".into());
    }
    let mut work = Work {
        deployment: deployment.into(),
        block_num,
        commit_num,
        ..Default::default()
    };
    let keys = snapshot["keys"].as_array().ok_or("Missing signing keys")?;
    for k in keys {
        if k["provider"] != provider {
            return Err("Signing provider mismatch".into());
        }
        let id = u32::try_from(num(k, "id")?).map_err(|e| e.to_string())?;
        if num(k, "requested_block")? > commit_num {
            work.waiting_keys.push(id);
            continue;
        }
        let public = signing_core::public_key(master, id)?;
        let root = text(k, "public_root")?;
        if root.is_empty() {
            if work.keys.len() + work.signatures.len() < limit {
                work.keys.push((id, public));
            }
        } else if root != public {
            return Err(format!(
                "Published public key {id} differs from local custody key"
            ));
        }
    }
    let requests = snapshot["requests"]
        .as_array()
        .ok_or("Missing signing requests")?;
    for r in requests {
        let id = num(r, "id")?;
        if num(r, "requested_block")? > commit_num {
            work.waiting_requests.push(id);
            continue;
        }
        let key = u32::try_from(num(r, "key")?).map_err(|e| e.to_string())?;
        let k = keys
            .iter()
            .find(|k| k["id"] == key)
            .ok_or("Unknown requested key")?;
        if r["provider"] != provider || text(k, "public_root")?.is_empty() {
            return Err("Signing request provider/key mismatch".into());
        }
        let path: Vec<u32> =
            serde_json::from_value(r["path"].clone()).map_err(|e| e.to_string())?;
        let hash = text(r, "hash")?;
        let root = signing_core::public_key(master, key)?;
        if signing_core::child_public(&root, &path)? != text(r, "public_key")? {
            return Err("Requested public key differs from derived key".into());
        }
        let entry = JournalEntry {
            id,
            key,
            provider: provider.into(),
            path: path.clone(),
            hash: hash.into(),
            public_key: text(r, "public_key")?.into(),
            requested_block: num(r, "requested_block")?,
        };
        if let Some(old) = journal(id) {
            if old != entry {
                return Err(format!("Finalized signing request {id} changed"));
            }
        }
        if work.keys.len() + work.signatures.len() >= limit {
            continue;
        }
        let signature = signing_core::sign(master, key, &path, hash)?;
        work.journal.push(entry);
        work.signatures.push((id, signature));
    }
    Ok(work)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SEED: &str = "0707070707070707070707070707070707070707070707070707070707070707";
    fn master() -> String {
        signing_core::master_from_seed(SEED).unwrap()
    }
    const DEPLOYMENT: &str = "aa00000000000000000000000000000000000000000000000000000000000000";

    fn snapshot(keys: Value, requests: Value, commit: u64) -> Value {
        json!({
            "config": {"deployment": DEPLOYMENT, "providers": ["sigone", "sigtwo"], "next_key": 3, "next_request": 2},
            "keys": keys, "requests": requests,
            "block_num": 20, "commit_num": commit, "now": 1000
        })
    }

    #[test]
    fn publishes_final_keys_only() {
        let s = snapshot(
            json!([
                {"id": 1, "owner": "btcbridge", "provider": "sigone", "public_root": "", "requested_block": 5, "published_block": 0},
                {"id": 2, "owner": "btcbridge", "provider": "sigone", "public_root": "", "requested_block": 15, "published_block": 0}
            ]),
            json!([]),
            10,
        );
        let w = plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| None).unwrap();
        assert_eq!(w.keys, vec![(1, signing_core::public_key(&master(), 1).unwrap())]);
        assert_eq!(w.waiting_keys, vec![2]);
    }

    #[test]
    fn signs_like_the_daemon() {
        let root = signing_core::public_key(&master(), 1).unwrap();
        let hash = "ab".repeat(32);
        let public = signing_core::child_public(&root, &[0, 9]).unwrap();
        let request = json!({"id": 1, "key": 1, "provider": "sigone", "path": [0, 9], "hash": hash,
            "public_key": public, "requested_block": 7, "signature": "", "complete": false});
        let s = snapshot(
            json!([{"id": 1, "owner": "btcbridge", "provider": "sigone", "public_root": root, "requested_block": 5, "published_block": 6}]),
            json!([request]),
            10,
        );
        let w = plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| None).unwrap();
        assert_eq!(w.signatures.len(), 1);
        let sig = &w.signatures[0].1;
        assert_eq!(sig, &signing_core::sign(&master(), 1, &[0, 9], &hash).unwrap());
        signing_core::verify(&public, &hash, sig).unwrap();
        assert_eq!(w.journal[0].hash, hash);

        // A journaled request that changed is refused
        let mut changed = w.journal[0].clone();
        changed.hash = "cd".repeat(32);
        let e = plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| Some(changed.clone())).unwrap_err();
        assert!(e.contains("changed"), "{e}");
        // The same request is signed again
        let same = w.journal[0].clone();
        assert!(plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| Some(same.clone())).is_ok());
    }

    #[test]
    fn refuses_bad_state() {
        let s = snapshot(json!([]), json!([]), 10);
        let other = "bb".repeat(32);
        assert!(plan(&s, "sigone", &master(), &other, 1000, 16, |_| None).unwrap_err().contains("mismatch"));
        assert!(plan(&s, "sigtri", &master(), DEPLOYMENT, 1000, 16, |_| None).unwrap_err().contains("not a provider"));
        assert!(plan(&s, "sigone", &master(), DEPLOYMENT, 2000, 16, |_| None).unwrap_err().contains("Stale"));
        let s = snapshot(json!([]), json!([]), 21);
        assert!(plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| None).unwrap_err().contains("Stale"));
        // A published root that differs from the local seed's
        let s = snapshot(
            json!([{"id": 1, "owner": "o", "provider": "sigone", "public_root": signing_core::public_key(&master(), 2).unwrap(), "requested_block": 5, "published_block": 6}]),
            json!([]),
            10,
        );
        assert!(plan(&s, "sigone", &master(), DEPLOYMENT, 1000, 16, |_| None).unwrap_err().contains("differs"));
    }

    #[test]
    fn checks_published_roots() {
        let root = |id| signing_core::public_key(&master(), id).unwrap();
        let keys = vec![
            json!({"id": 1, "public_root": root(1)}),
            json!({"id": 2, "public_root": ""}),
            json!({"id": 3, "public_root": root(3)}),
        ];
        assert_eq!(check_roots(&master(), &keys).unwrap(), 2);
        let other = signing_core::new_master(&[9; 32]).unwrap();
        assert!(check_roots(&other, &keys).unwrap_err().contains("key 1"));
        assert_eq!(check_roots(&other, &keys[1..2]).unwrap(), 0);
    }

    #[test]
    fn derivation_matches_daemon_vector() {
        // Produced by the reference daemon's signing-core (gofractally
        // claude/btc-bridge-retire): hardened branch for key 1, then path [0, 9].
        let root = signing_core::public_key(&master(), 1).unwrap();
        assert_eq!(root, "xpub69Z4u3mvsWZypZHKtc8hgjQT4g2QftZaLxEEzQCXapeG21cRDmsHCPgDYnwQ4m1HHEufB4ZGCdH1Qysb2DvNM6YGiBCmWxTz9DgEnEzYX4k");
        assert_eq!(
            signing_core::child_public(&root, &[0, 9]).unwrap(),
            "021097a7ed72c8afbefaaf88dabd722a2893db8eecabebe73c25f6cd2b86fda72d"
        );
        assert_eq!(
            signing_core::sign(&master(), 1, &[0, 9], &"ab".repeat(32)).unwrap(),
            "c3b86e17d00eb0dbc74604daaf61f12a0444358ff9c0aef2d3a564c307e45e2a464d68965f9c7d10a67330b915c2dbd656bd453f3d08b5814e1f7dbbc1e93a46"
        );
    }
}
