//! Command-line and environment configuration.

use std::path::PathBuf;

use anyhow::{Context as _, Result, bail};

pub struct Config {
    /// The one chain this shell instance is for. `None` means it is taken from
    /// the node on startup.
    pub chain_id: Option<String>,
    /// The account whose app is shown first.
    pub app: String,
    /// Use this view component for `app` instead of the app's own.
    pub view_override: Option<PathBuf>,
    /// Root of the shell's local storage.
    pub data_dir: PathBuf,
    /// Where plugin calls go. Without it the shell still runs, but every
    /// plugin call fails.
    pub backend: Option<Backend>,
}

pub struct Backend {
    /// The node's root domain, e.g. `http://psibase.localhost:8080`. Apps'
    /// plugins and views are fetched from it.
    pub node: String,
    /// Read apps' plugins and views from this directory instead of fetching
    /// them: plugins as `<service>/<plugin>.wasm`, a view as
    /// `<service>/gpui/view.wasm`. For work that is not published to the node.
    pub local_apps: Option<PathBuf>,
}

/// Where an app's native view is, relative to the app: the path on the app's
/// subdomain, and within its directory under `--plugins`.
///
/// It sits in a subdirectory because the files directly under an app are its
/// plugins, named by file stem: `view.wasm` there would be the plugin
/// `<app>:view`.
pub const VIEW_PATH: &str = "gpui/view.wasm";

/// Where to get the view of the app being shown.
#[derive(Debug, PartialEq, Eq)]
pub enum ViewLocation {
    /// A file on disk: named with `--view`, or found under `--plugins`.
    File(PathBuf),
    /// Ask the node; the app may or may not serve one.
    Node,
    /// There is no view: nowhere to look, or the local directory has none.
    None,
}

const USAGE: &str = "\
psishell [--node <url>] [--plugins <dir>] [--chain-id <id>] [--app <account>]
         [--view <component.wasm>] [--data-dir <dir>]

  --node      root domain of a psibase node, e.g. http://psibase.localhost:8080;
              apps' plugins and views are fetched from it and cached
  --plugins   read apps' plugins and views from this directory instead of
              fetching them (see scripts/collect-plugins.sh, build-view.sh);
              needs --node, which is still where calls and queries go
  --chain-id  the chain this shell is for; if --node is given too, the node
              must report the same id or the shell refuses to start
  --app       account whose app to show first (default: tokens)
  --view      a view component to use for that app instead of its own

Environment: PSISHELL_NODE, PSISHELL_PLUGINS, PSISHELL_CHAIN_ID, PSISHELL_APP,
             PSISHELL_VIEW, PSISHELL_DATA_DIR, PSISHELL_FONT_DIR";

impl Config {
    pub fn from_env() -> Result<Self> {
        let mut chain_id = std::env::var("PSISHELL_CHAIN_ID").ok();
        let mut app = std::env::var("PSISHELL_APP").ok();
        let mut node = std::env::var("PSISHELL_NODE").ok();
        let mut plugins = std::env::var_os("PSISHELL_PLUGINS").map(PathBuf::from);
        let mut view = std::env::var_os("PSISHELL_VIEW").map(PathBuf::from);
        let mut data_dir = std::env::var_os("PSISHELL_DATA_DIR").map(PathBuf::from);

        let mut args = std::env::args().skip(1);
        while let Some(flag) = args.next() {
            if flag == "--help" || flag == "-h" {
                println!("{USAGE}");
                std::process::exit(0);
            }
            let value = args
                .next()
                .with_context(|| format!("{flag} needs a value\n\n{USAGE}"))?;
            match flag.as_str() {
                "--chain-id" => chain_id = Some(value),
                "--app" => app = Some(value),
                "--node" => node = Some(value),
                "--plugins" => plugins = Some(PathBuf::from(value)),
                "--view" => view = Some(PathBuf::from(value)),
                "--data-dir" => data_dir = Some(PathBuf::from(value)),
                _ => bail!("unknown argument {flag}\n\n{USAGE}"),
            }
        }

        if let Some(chain_id) = &chain_id {
            validate_path_component("chain id", chain_id)?;
        }
        let app = app.unwrap_or_else(|| "tokens".to_string());
        validate_app_name(&app)?;

        let backend = match (node, plugins) {
            (Some(node), local_apps) => Some(Backend { node, local_apps }),
            (None, None) => None,
            (None, Some(_)) => bail!("--plugins needs --node\n\n{USAGE}"),
        };

        let data_dir = match data_dir {
            Some(dir) => dir,
            None => default_data_dir()?,
        };

        Ok(Self {
            chain_id,
            app,
            view_override: view,
            data_dir,
            backend,
        })
    }

    /// Where the view of `app` should come from. An app without one is not an
    /// error: not every app ships a native view.
    pub fn view_location(&self, app: &str) -> ViewLocation {
        if let Some(view) = &self.view_override
            && app == self.app
        {
            return ViewLocation::File(view.clone());
        }
        match &self.backend {
            None => ViewLocation::None,
            Some(Backend {
                local_apps: Some(dir),
                ..
            }) => {
                let view = dir.join(app).join(VIEW_PATH);
                if view.is_file() {
                    ViewLocation::File(view)
                } else {
                    ViewLocation::None
                }
            }
            Some(_) => ViewLocation::Node,
        }
    }
}

fn default_data_dir() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("XDG_DATA_HOME").filter(|dir| !dir.is_empty()) {
        return Ok(PathBuf::from(dir).join("psishell"));
    }
    let home = std::env::var_os("HOME").context("neither XDG_DATA_HOME nor HOME is set")?;
    Ok(PathBuf::from(home).join(".local/share/psishell"))
}

/// An app is named by its account. The name is typed by the user and becomes
/// part of a host name, a query and a directory, so only plain account names
/// are accepted.
pub fn validate_app_name(app: &str) -> Result<()> {
    let valid = !app.is_empty()
        && app.len() <= 64
        && app.starts_with(|c: char| c.is_ascii_lowercase())
        && app
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !valid {
        bail!("{app:?} is not an account name (lowercase letters, digits and hyphens)");
    }
    Ok(())
}

/// Chain ids become directory names, so they must not be able to escape the
/// directory they are placed in.
pub fn validate_path_component(what: &str, value: &str) -> Result<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        bail!("invalid {what} {value:?}: expected 1-128 characters of [A-Za-z0-9_-]");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `node`: whether a node is configured. `local_apps`: the `--plugins`
    /// directory, which only means something with a node.
    fn config(node: bool, local_apps: Option<PathBuf>, view_override: Option<PathBuf>) -> Config {
        Config {
            chain_id: None,
            app: "tokens".into(),
            view_override,
            data_dir: PathBuf::from("unused"),
            backend: node.then(|| Backend {
                node: "http://psibase.localhost:8080".into(),
                local_apps,
            }),
        }
    }

    #[test]
    fn the_view_comes_from_the_node_unless_told_otherwise() {
        // No node: nowhere to look.
        assert_eq!(
            config(false, None, None).view_location("tokens"),
            ViewLocation::None
        );
        // A node and nothing else: ask it.
        assert_eq!(
            config(true, None, None).view_location("tokens"),
            ViewLocation::Node
        );
    }

    #[test]
    fn a_local_directory_replaces_the_node_as_the_place_to_look() {
        let apps =
            std::env::temp_dir().join(format!("psishell-view-lookup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&apps);
        std::fs::create_dir_all(apps.join("tokens")).unwrap();

        // The app's directory holds no view: there is none, and the node is
        // not consulted behind the developer's back.
        assert_eq!(
            config(true, Some(apps.clone()), None).view_location("tokens"),
            ViewLocation::None
        );

        let view = apps.join("tokens").join(VIEW_PATH);
        std::fs::create_dir_all(view.parent().unwrap()).unwrap();
        std::fs::write(&view, b"").unwrap();
        assert_eq!(
            config(true, Some(apps.clone()), None).view_location("tokens"),
            ViewLocation::File(view)
        );

        std::fs::remove_dir_all(&apps).unwrap();
    }

    #[test]
    fn an_explicit_view_wins_everywhere() {
        let chosen = PathBuf::from("/elsewhere/custom.wasm");
        for (node, local_apps) in [
            (false, None),
            (true, None),
            (true, Some(PathBuf::from("/some/apps"))),
        ] {
            assert_eq!(
                config(node, local_apps, Some(chosen.clone())).view_location("tokens"),
                ViewLocation::File(chosen.clone())
            );
        }
    }

    #[test]
    fn an_explicit_view_is_only_for_the_app_named_at_startup() {
        let chosen = PathBuf::from("/elsewhere/custom.wasm");
        // Navigating to another app gets that app's own view, not the override.
        assert_eq!(
            config(true, None, Some(chosen)).view_location("nft"),
            ViewLocation::Node
        );
    }

    #[test]
    fn path_components_cannot_escape() {
        assert!(validate_path_component("chain id", "00000002DAADF746").is_ok());
        for bad in ["", "..", "a/b", "../x", "a b", "a.b"] {
            assert!(validate_path_component("chain id", bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn app_names_are_plain_account_names() {
        for good in ["tokens", "nft", "auth-sig", "a1"] {
            assert!(validate_app_name(good).is_ok(), "{good:?}");
        }
        for bad in [
            "",
            "Tokens",
            "-nft",
            "1nft",
            "a.b",
            "a/b",
            "..",
            "a b",
            "tokens.evil.example",
            "a\"b",
        ] {
            assert!(validate_app_name(bad).is_err(), "{bad:?}");
        }
    }
}
