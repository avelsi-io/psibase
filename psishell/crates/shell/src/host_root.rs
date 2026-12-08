//! One app's session: the object its view talks to, and the owner of
//! everything about the session that carries authority.

use std::sync::{Arc, Mutex};

use embedded_gpui::{Remote, shared};
use gpui::{AppContext as _, Context, Entity, SharedString, Task};
use psishell_schema::{AppView, AppViewCaller as _, PluginCall, SessionInfo, ShellHost};
use psishell_supervisor::{Call, Origin, Outcome, PromptRequest, Supervisor, accounts};

use crate::login::{LoginPrompt, LoginPromptEvent};
use crate::storage::AppStorage;
use crate::with_locked;

/// The host's root object: the view's entire world, and the owner of the
/// session. There is one per app shown; navigating to another app makes a new
/// one.
pub struct HostRoot {
    pub session: SessionInfo,
    pub storage: AppStorage,
    pub supervisor: Option<Arc<Mutex<Supervisor>>>,
    /// The view's root object, to tell it when the session changes. `None`
    /// when the app has no native view.
    pub view: Option<Remote<AppView>>,
    /// What the host last did, shown in the chrome so the user can see what the
    /// app asked for and how it went.
    pub status: Option<SharedString>,
    /// The sign-in prompt, while the user is being asked to sign in.
    pub prompt: Option<Entity<LoginPrompt>>,
    /// The app did something that needs the user signed in. The shell does not
    /// open the prompt for that; it points at "Sign in" in the bar and waits
    /// for the user to choose it.
    pub sign_in_requested: bool,
    /// Keeps a host-initiated plugin call (connect, log out) running.
    pub task: Option<Task<()>>,
}

/// Who started something that led to a prompt.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Initiator {
    /// The user, by clicking in the shell's own chrome.
    User,
    /// The app's view, by making a plugin call.
    App,
}

impl HostRoot {
    pub fn set_status(&mut self, status: impl Into<SharedString>, cx: &mut Context<Self>) {
        let status = status.into();
        log::info!("psishell: {status}");
        self.status = Some(status);
        cx.notify();
    }

    /// The user asked, in the chrome, to sign in. This goes through the
    /// accounts plugin exactly as an app's own "log in" button would, so the
    /// prompt that results is the one the plugins decided on.
    pub fn request_sign_in(&mut self, cx: &mut Context<Self>) {
        let Some(supervisor) = &self.supervisor else {
            return;
        };
        if self.prompt.is_some() {
            return;
        }
        let app = self.session.app.clone();
        let request = with_locked(supervisor, cx, move |supervisor| {
            accounts::request_connect(supervisor, &app)
        });
        self.task = Some(cx.spawn(async move |this, cx| {
            let request = request.await;
            this.update(cx, |this, cx| match request {
                Ok(request) => {
                    this.handle_prompt(request, Initiator::User, cx);
                }
                Err(error) => this.set_status(format!("sign-in failed: {error:#}"), cx),
            })
            .ok();
        }));
    }

    /// A plugin asked for the user to be prompted. Returns what to tell
    /// whoever made the call that was abandoned for it.
    fn handle_prompt(
        &mut self,
        request: PromptRequest,
        initiator: Initiator,
        cx: &mut Context<Self>,
    ) -> &'static str {
        // A session is for one app, so a prompt can only be about that app.
        if request.active_app != self.session.app {
            self.set_status(
                format!(
                    "ignored a prompt for app {:?}; this session is for {:?}",
                    request.active_app, self.session.app
                ),
                cx,
            );
            return "the request needs a prompt for a different app";
        }

        match (request.prompt_app.as_str(), request.prompt_name.as_str()) {
            // Signing in can mean typing a private key. That only ever happens
            // after the user chose "Sign in" in the bar: an app can make the
            // shell point at the button, never make it ask for a key.
            ("host", "connect") if initiator == Initiator::App => {
                if self.prompt.is_none() {
                    self.sign_in_requested = true;
                    self.set_status(
                        format!(
                            "the {} app needs you signed in: choose Sign in above",
                            self.session.app
                        ),
                        cx,
                    );
                }
                "you need to sign in first: choose Sign in in the bar, then try again"
            }
            ("host", "connect") => {
                let Some(supervisor) = self.supervisor.clone() else {
                    return "no node configured";
                };
                if self.prompt.is_none() {
                    let app = self.session.app.clone();
                    let prompt = cx.new(|cx| LoginPrompt::new(supervisor, app, cx));
                    cx.subscribe(&prompt, |this, _, event, cx| match event {
                        LoginPromptEvent::Connected(user) => {
                            this.prompt = None;
                            this.sign_in_requested = false;
                            this.set_user(Some(user.clone()), cx);
                            this.set_status(format!("signed in as {user}"), cx);
                        }
                        LoginPromptEvent::Cancelled => {
                            this.prompt = None;
                            this.set_status("sign-in cancelled", cx);
                        }
                    })
                    .detach();
                    self.prompt = Some(prompt);
                    self.set_status("asking the user to sign in", cx);
                }
                "the shell is asking you to sign in"
            }
            (prompt_app, prompt_name) => {
                self.set_status(
                    format!(
                        "the {prompt_app} app asked for its {prompt_name:?} prompt, \
                         which psishell cannot show yet"
                    ),
                    cx,
                );
                "this needs a prompt that psishell cannot show yet"
            }
        }
    }

    pub fn log_out(&mut self, cx: &mut Context<Self>) {
        let Some(supervisor) = &self.supervisor else {
            return;
        };
        let app = self.session.app.clone();
        let work = with_locked(supervisor, cx, move |supervisor| {
            accounts::logout(supervisor, &app)
        });
        self.task = Some(cx.spawn(async move |this, cx| {
            let outcome = work.await;
            this.update(cx, |this, cx| match outcome {
                Ok(()) => {
                    this.set_user(None, cx);
                    this.set_status("logged out", cx);
                }
                Err(error) => this.set_status(format!("log out failed: {error:#}"), cx),
            })
            .ok();
        }));
    }

    fn set_user(&mut self, user: Option<String>, cx: &mut Context<Self>) {
        self.session.user = user;
        if let Some(view) = &self.view {
            // Fire and forget: the view refreshes itself.
            view.session_changed(self.session.clone(), cx);
        }
        cx.notify();
    }
}

#[shared]
impl ShellHost for HostRoot {
    fn session(&mut self, _cx: &mut Context<Self>) -> SessionInfo {
        log::info!(
            "psishell: the {} view connected and asked for its session",
            self.session.app
        );
        self.session.clone()
    }

    fn call_plugin(
        &mut self,
        call: PluginCall,
        cx: &mut Context<Self>,
    ) -> Task<anyhow::Result<String>> {
        let label = format!(
            "{}:{}/{}.{}",
            call.service, call.plugin, call.interface, call.function
        );
        let call = Call {
            service: call.service,
            plugin: call.plugin,
            interface: call.interface,
            function: call.function,
            params: call.params,
        };
        let Some(supervisor) = &self.supervisor else {
            let message = "no node configured: start psishell with --node";
            self.set_status(format!("{label} failed: {message}"), cx);
            return Task::ready(Err(anyhow::anyhow!(message)));
        };

        // The origin is the session's app, never something the view supplies.
        let origin = Origin::app(self.session.app.clone());
        let work = with_locked(supervisor, cx, move |supervisor| {
            supervisor.call(&origin, &call)
        });
        self.status = Some(format!("{label} …").into());
        cx.notify();

        cx.spawn(async move |this, cx| {
            let outcome = work.await;
            this.update(cx, |this, cx| match outcome {
                Ok(Outcome::Done(json)) => {
                    this.set_status(format!("{label} ok"), cx);
                    Ok(json)
                }
                // As on the web, the abandoned call is not resumed. The view is
                // told why, and hears about the new session if the user signs in.
                Ok(Outcome::Prompt(request)) => Err(anyhow::anyhow!(this.handle_prompt(
                    request,
                    Initiator::App,
                    cx
                ))),
                Err(error) => {
                    this.set_status(format!("{label} failed: {error:#}"), cx);
                    Err(error)
                }
            })?
        })
    }

    fn storage_get(&mut self, key: String, _cx: &mut Context<Self>) -> Option<String> {
        self.storage.get(&key)
    }

    fn storage_set(&mut self, key: String, value: String, _cx: &mut Context<Self>) {
        if let Err(error) = self.storage.set(key, value) {
            log::error!("psishell: storage write failed: {error:#}");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use gpui::TestAppContext;
    use psishell_supervisor::{Config, Plugins};

    use super::*;

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("psishell-root-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// A session for the tokens app, with a plugin host that never reaches a
    /// node: enough for a prompt to open.
    fn tokens_session(name: &str, cx: &mut TestAppContext) -> Entity<HostRoot> {
        let dir = scratch_dir(name);
        let supervisor = Supervisor::new(Config {
            root_domain: "http://node.localhost:1".into(),
            plugins: Plugins::Directory(dir.join("apps")),
            state_dir: dir.join("host"),
        })
        .unwrap();
        let storage = AppStorage::open(&dir, "test-chain", "tokens").unwrap();
        cx.new(|_| HostRoot {
            session: SessionInfo {
                chain_id: "test-chain".into(),
                app: "tokens".into(),
                user: None,
            },
            storage,
            supervisor: Some(Arc::new(Mutex::new(supervisor))),
            view: None,
            status: None,
            prompt: None,
            sign_in_requested: false,
            task: None,
        })
    }

    fn connect_request(active_app: &str) -> PromptRequest {
        PromptRequest {
            prompt_app: "host".into(),
            prompt_name: "connect".into(),
            active_app: active_app.into(),
            context: None,
        }
    }

    #[gpui::test]
    fn an_app_can_make_the_shell_point_at_sign_in_but_not_open_it(cx: &mut TestAppContext) {
        let root = tokens_session("app-initiated", cx);
        root.update(cx, |root, cx| {
            root.handle_prompt(connect_request("tokens"), Initiator::App, cx);
        });
        root.read_with(cx, |root, _| {
            assert!(root.sign_in_requested);
            assert!(root.prompt.is_none(), "an app's call opened the key prompt");
        });
    }

    #[gpui::test]
    fn the_user_choosing_sign_in_opens_the_prompt(cx: &mut TestAppContext) {
        let root = tokens_session("user-initiated", cx);
        root.update(cx, |root, cx| {
            root.handle_prompt(connect_request("tokens"), Initiator::User, cx);
        });
        root.read_with(cx, |root, _| assert!(root.prompt.is_some()));
    }

    #[gpui::test]
    fn a_prompt_about_another_app_is_ignored(cx: &mut TestAppContext) {
        let root = tokens_session("other-app", cx);
        root.update(cx, |root, cx| {
            root.handle_prompt(connect_request("nft"), Initiator::User, cx);
            root.handle_prompt(connect_request("nft"), Initiator::App, cx);
        });
        root.read_with(cx, |root, _| {
            assert!(root.prompt.is_none());
            assert!(!root.sign_in_requested);
        });
    }

    #[gpui::test]
    fn a_prompt_the_shell_does_not_have_is_reported_not_shown(cx: &mut TestAppContext) {
        let root = tokens_session("unknown-prompt", cx);
        let request = PromptRequest {
            prompt_app: "perms".into(),
            prompt_name: "permissions".into(),
            active_app: "tokens".into(),
            context: None,
        };
        root.update(cx, |root, cx| {
            root.handle_prompt(request, Initiator::App, cx);
        });
        root.read_with(cx, |root, _| {
            assert!(root.prompt.is_none());
            let status = root.status.as_ref().unwrap().to_string();
            assert!(
                status.contains("perms") && status.contains("permissions"),
                "{status}"
            );
        });
    }
}
