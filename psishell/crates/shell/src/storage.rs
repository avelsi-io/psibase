//! Local key-value storage, namespaced by chain and then by app.
//!
//! Layout: `<data-dir>/chains/<chain-id>/apps/<app>/kv.json`. A store is opened
//! for exactly one (chain, app) pair and has no way to address another, so data
//! from one network cannot be read while the shell is configured for a
//! different one.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result};

pub struct AppStorage {
    path: PathBuf,
    entries: BTreeMap<String, String>,
}

impl AppStorage {
    /// `chain_id` and `app` must already be validated as single path components.
    pub fn open(data_dir: &Path, chain_id: &str, app: &str) -> Result<Self> {
        let dir = data_dir
            .join("chains")
            .join(chain_id)
            .join("apps")
            .join(app);
        std::fs::create_dir_all(&dir)
            .with_context(|| format!("creating storage directory {}", dir.display()))?;
        let path = dir.join("kv.json");
        let entries = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("parsing {}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => {
                return Err(error).with_context(|| format!("reading {}", path.display()));
            }
        };
        Ok(Self { path, entries })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self, key: &str) -> Option<String> {
        self.entries.get(key).cloned()
    }

    pub fn set(&mut self, key: String, value: String) -> Result<()> {
        self.entries.insert(key, value);
        // Write-then-rename so a crash mid-write cannot leave a truncated store.
        let temporary = self.path.with_extension("json.tmp");
        std::fs::write(&temporary, serde_json::to_vec_pretty(&self.entries)?)
            .with_context(|| format!("writing {}", temporary.display()))?;
        std::fs::rename(&temporary, &self.path)
            .with_context(|| format!("replacing {}", self.path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("psishell-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn values_persist_across_reopen() {
        let dir = scratch_dir("persist");
        let mut storage = AppStorage::open(&dir, "chain-a", "tokens").unwrap();
        storage.set("recipient".into(), "alice".into()).unwrap();
        drop(storage);

        let storage = AppStorage::open(&dir, "chain-a", "tokens").unwrap();
        assert_eq!(storage.get("recipient").as_deref(), Some("alice"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn chains_and_apps_do_not_share_keys() {
        let dir = scratch_dir("isolation");
        let mut storage = AppStorage::open(&dir, "chain-a", "tokens").unwrap();
        storage.set("recipient".into(), "alice".into()).unwrap();

        let other_chain = AppStorage::open(&dir, "chain-b", "tokens").unwrap();
        assert_eq!(other_chain.get("recipient"), None);
        let other_app = AppStorage::open(&dir, "chain-a", "symbol").unwrap();
        assert_eq!(other_app.get("recipient"), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
