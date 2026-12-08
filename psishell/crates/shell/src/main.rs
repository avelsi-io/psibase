//! psishell: a native window for psibase apps.
//!
//! The top bar is drawn by the shell. Below it is the app named in the bar,
//! drawn by that app's view, a sandboxed component, when the app ships one.
//! Typing another app's account name in the bar goes to that app.
//!
//! The shell owns everything that carries authority: which chain this is,
//! which app is showing, local storage, signing in, and the plugin host that
//! turns a view's request into a signed transaction. A view gets one object to
//! talk to, [`psishell_schema::ShellHost`], and can do nothing that is not a
//! method on it.

mod config;
mod host_root;
mod login;
mod storage;

use std::borrow::Cow;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use anyhow::Context as _;
use config::{Config, ViewLocation};
use embedded_gpui::{PluginHost, PluginHostHandle as _, PluginOptions, Surface};
use gpui::{
    App, Application, Bounds, Context, Decorations, Entity, MouseButton, PlatformTextSystem,
    SharedString, Subscription, Task, TitlebarOptions, WindowBounds, WindowOptions, div,
    prelude::*, px, rgb, size,
};
use host_root::HostRoot;
use psishell_schema::{AppView, AppViewCaller as _, SessionInfo};
use psishell_supervisor::{NodeFiles, Plugins, Supervisor, accounts};
use psishell_ui::{TextField, TextFieldEvent};
use storage::AppStorage;

/// Shown, and used as the storage namespace, when the shell is started without
/// a node. It is not a real chain.
const UNCONFIGURED_CHAIN_ID: &str = "unconfigured";

/// The colour the top bar turns, and the sign-in panel's header has, while the
/// shell is asking the user for something.
pub(crate) const PROMPT_ACCENT: u32 = 0x2d5a88;

/// Turns a view component on disk into a running view. In the shell this is
/// `PluginHost::load`; it is a parameter so the window can be tested without
/// one.
type ViewLoader = Rc<dyn Fn(PathBuf, &mut App) -> Task<anyhow::Result<Entity<PluginHost>>>>;

/// Run `work` against the plugin host (or something standing in for it) off
/// the UI thread. Plugin calls are synchronous and may block on the network.
fn with_locked<T: ?Sized + Send + 'static, R: Send + 'static>(
    target: &Arc<Mutex<T>>,
    cx: &App,
    work: impl FnOnce(&mut T) -> anyhow::Result<R> + Send + 'static,
) -> Task<anyhow::Result<R>> {
    let target = target.clone();
    cx.background_spawn(async move {
        let mut target = target
            .lock()
            .map_err(|_| anyhow::anyhow!("plugin host is unusable after an earlier panic"))?;
        work(&mut target)
    })
}

/// Everything that stays the same whichever app is showing: the chain, and
/// how to reach it. Resolved once, before the window opens.
struct Shell {
    config: Config,
    chain_id: String,
    supervisor: Option<Arc<Mutex<Supervisor>>>,
    /// For asking the node about apps and fetching their views. `None`
    /// without a node.
    node: Option<NodeFiles>,
}

/// What showing one app takes, gathered off the UI thread.
struct AppLoad {
    app: String,
    /// The account logged in to the app on this device, if any.
    user: Option<String>,
    /// The app's view component on disk, if it has one.
    view: Option<PathBuf>,
    /// Why the app's view could not be obtained, when that failed. Not having
    /// one is not a failure.
    view_error: Option<String>,
}

impl Shell {
    /// Find out which chain the node serves and set up the plugin host.
    /// Blocks on the network.
    fn connect(config: Config) -> anyhow::Result<Self> {
        let Some(backend) = &config.backend else {
            let chain_id = config
                .chain_id
                .clone()
                .unwrap_or_else(|| UNCONFIGURED_CHAIN_ID.to_string());
            return Ok(Self {
                config,
                chain_id,
                supervisor: None,
                node: None,
            });
        };

        let chain_id = psishell_supervisor::fetch_chain_id(&backend.node)?;
        // The id comes from the network and is about to become a directory name.
        config::validate_path_component("chain id reported by the node", &chain_id)?;
        if let Some(expected) = &config.chain_id
            && !expected.eq_ignore_ascii_case(&chain_id)
        {
            anyhow::bail!(
                "{} serves chain {chain_id}, but this shell is configured for chain {expected}",
                backend.node
            );
        }

        // Everything kept for this chain, including what was downloaded from it.
        let chain_dir = config.data_dir.join("chains").join(&chain_id);
        let cache_dir = chain_dir.join("cache");

        let supervisor = Supervisor::new(psishell_supervisor::Config {
            root_domain: backend.node.clone(),
            plugins: match &backend.local_apps {
                Some(dir) => Plugins::Directory(dir.clone()),
                None => Plugins::Node {
                    cache_dir: cache_dir.clone(),
                },
            },
            state_dir: chain_dir.join("host"),
        })?;
        let node = NodeFiles::new(&backend.node, cache_dir)?;

        Ok(Self {
            config,
            chain_id,
            supervisor: Some(Arc::new(Mutex::new(supervisor))),
            node: Some(node),
        })
    }

    /// Gather what showing `app` needs. Blocks on the network. Fails if there
    /// is no such app; an app without a view is not a failure.
    fn load_app(&self, app: &str) -> anyhow::Result<AppLoad> {
        config::validate_app_name(app)?;

        if let Some(node) = &self.node {
            // Validated above, so it is safe inside the query text.
            let query = format!("{{ getAccount(accountName: \"{app}\") {{ accountNum }} }}");
            let reply = node
                .graphql("accounts", &query)
                .with_context(|| format!("looking up the account {app}"))?;
            if reply["getAccount"].is_null() {
                anyhow::bail!("there is no account named {app} on this chain");
            }
        }

        let user = match &self.supervisor {
            Some(supervisor) => {
                let mut supervisor = supervisor.lock().map_err(|_| {
                    anyhow::anyhow!("plugin host is unusable after an earlier panic")
                })?;
                match accounts::current_user(&mut supervisor, app) {
                    Ok(user) => user,
                    Err(error) => {
                        log::warn!("psishell: could not read the current user: {error:#}");
                        None
                    }
                }
            }
            None => None,
        };

        let (view, view_error) = match (self.config.view_location(app), &self.node) {
            (ViewLocation::File(view), _) => (Some(view), None),
            (ViewLocation::Node, Some(node)) => match node.fetch(app, config::VIEW_PATH) {
                Ok(view) => (view, None),
                Err(error) => (
                    None,
                    Some(format!("could not fetch the app's view: {error:#}")),
                ),
            },
            (ViewLocation::Node | ViewLocation::None, _) => (None, None),
        };

        Ok(AppLoad {
            app: app.to_string(),
            user,
            view,
            view_error,
        })
    }
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("psishell: {error:#}");
            std::process::exit(2);
        }
    };

    let platform = gpui_platform::current_platform(false);
    let text_system = platform.text_system();
    if let Err(error) = load_ui_fonts(text_system.as_ref()) {
        eprintln!("psishell: {error:#}");
        std::process::exit(1);
    }

    Application::with_platform(platform).run(move |cx: &mut App| {
        // The shell is its one window: however that closes (the bar's button,
        // or the desktop asking), the process ends with it.
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();

        // Reaching the node blocks, so it happens off the UI thread.
        let connecting = cx.background_spawn(async move { Shell::connect(config) });
        cx.spawn(async move |cx| {
            let shell = match connecting.await {
                Ok(shell) => Arc::new(shell),
                Err(error) => {
                    log::error!("psishell: {error:#}");
                    cx.update(|cx| cx.quit());
                    return;
                }
            };
            cx.update(move |cx| {
                if let Err(error) = open_shell_window(shell, text_system, cx) {
                    log::error!("psishell: {error:#}");
                    cx.quit();
                }
            });
        })
        .detach();
    });
}

/// Load the fonts shipped with the shell and make sure the default UI font
/// resolves.
///
/// View components lay text out through the host's text system, and
/// embedded_gpui has no usable fallback when the default family is missing: the
/// view's worker thread panics on its first frame. Checking here turns that
/// into a startup error that says what to do.
fn load_ui_fonts(text_system: &dyn PlatformTextSystem) -> anyhow::Result<()> {
    // The flake's dev shell and package wrapper both set this.
    let font_dir = std::env::var_os("PSISHELL_FONT_DIR").map(PathBuf::from);

    if let Some(font_dir) = &font_dir {
        let mut fonts = Vec::new();
        let entries = std::fs::read_dir(font_dir)
            .with_context(|| format!("reading font directory {}", font_dir.display()))?;
        for entry in entries {
            let path = entry?.path();
            let is_font = path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| matches!(extension, "otf" | "ttf"));
            if is_font {
                let bytes = std::fs::read(&path)
                    .with_context(|| format!("reading font {}", path.display()))?;
                fonts.push(Cow::Owned(bytes));
            }
        }
        log::info!(
            "psishell: loaded {} font file(s) from {}",
            fonts.len(),
            font_dir.display()
        );
        text_system.add_fonts(fonts)?;
    }

    text_system
        .font_id(&gpui::font(".SystemUIFont"))
        .map(|_| ())
        .context(
            "the default UI font (IBM Plex Sans on Linux) is not available; \
             set PSISHELL_FONT_DIR to a directory containing it",
        )
}

fn open_shell_window(
    shell: Arc<Shell>,
    text_system: Arc<dyn PlatformTextSystem>,
    cx: &mut App,
) -> anyhow::Result<()> {
    log::info!("psishell: chain {}", shell.chain_id);
    let bounds = Bounds::centered(None, size(px(760.), px(640.)), cx);
    cx.open_window(
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("psishell".into()),
                ..Default::default()
            }),
            ..Default::default()
        },
        move |window, cx| {
            if matches!(window.window_decorations(), Decorations::Client { .. }) {
                log::info!("psishell: the desktop gives this window no title bar; the shell's bar has the close button");
            }
            let load_view: ViewLoader = Rc::new(move |path, cx| {
                PluginHost::load(path, PluginOptions::new(text_system.clone()), cx)
            });
            cx.new(|cx| {
                let first_app = shell.config.app.clone();
                let mut window = ShellWindow::new(shell, load_view, cx);
                window.navigate(first_app, cx);
                window
            })
        },
    )?;
    cx.activate(true);
    Ok(())
}

/// The app currently showing.
struct Page {
    root: Entity<HostRoot>,
    /// Where the app's view draws. `None` when the app has no native view.
    surface: Option<Entity<Surface>>,
    view_has_drawn: bool,
    /// Keeps the view component alive for as long as the page.
    _host: Option<Entity<PluginHost>>,
    _observers: Vec<Subscription>,
}

/// The window: the shell's bar, and under it the app named in the bar.
struct ShellWindow {
    shell: Arc<Shell>,
    load_view: ViewLoader,
    /// `None` until the first app has loaded, or if it could not be.
    page: Option<Page>,
    /// The app field in the bar. It shows the app on screen and is where the
    /// user types the name of another.
    address: Entity<TextField>,
    /// The app being navigated to, while that is under way.
    loading: Option<String>,
    /// Why the last navigation did not happen.
    navigation_error: Option<SharedString>,
    /// Replacing this abandons a navigation that is still under way.
    navigation: Option<Task<()>>,
    _address_events: Subscription,
}

impl ShellWindow {
    fn new(shell: Arc<Shell>, load_view: ViewLoader, cx: &mut Context<Self>) -> Self {
        let address = cx.new(|cx| TextField::new("app account", cx).select_on_click());
        let address_events = cx.subscribe(&address, |this, address, event, cx| match event {
            TextFieldEvent::Submit => {
                let app = address.read(cx).text().to_string();
                this.navigate(app, cx);
            }
        });
        Self {
            shell,
            load_view,
            page: None,
            address,
            loading: None,
            navigation_error: None,
            navigation: None,
            _address_events: address_events,
        }
    }

    /// Go to `app`: look it up, fetch its view, and show it in place of the
    /// current app. If it cannot be shown, the current app stays.
    fn navigate(&mut self, app: String, cx: &mut Context<Self>) {
        let app = app.trim().to_string();
        if let Err(error) = config::validate_app_name(&app) {
            self.fail_navigation(format!("{error:#}"), cx);
            return;
        }
        self.navigation_error = None;
        self.loading = Some(app.clone());
        cx.notify();

        let shell = self.shell.clone();
        let load_view = self.load_view.clone();
        let load = cx.background_spawn(async move { shell.load_app(&app) });
        self.navigation = Some(cx.spawn(async move |this, cx| {
            let load = match load.await {
                Ok(load) => load,
                Err(error) => {
                    this.update(cx, |this, cx| {
                        this.fail_navigation(format!("{error:#}"), cx)
                    })
                    .ok();
                    return;
                }
            };

            // A view that cannot be fetched or will not load is the app's
            // problem, not a reason to refuse to show the app: carry on
            // without it and say so.
            let mut view_error = load.view_error.clone();
            let host = match &load.view {
                Some(path) => {
                    log::info!("psishell: loading view {}", path.display());
                    let loading = cx.update(|cx| load_view(path.clone(), cx));
                    match loading.await {
                        Ok(host) => Some(host),
                        Err(error) => {
                            view_error = Some(format!("the app's view failed to load: {error:#}"));
                            None
                        }
                    }
                }
                None => None,
            };
            this.update(cx, |this, cx| this.show(load, host, view_error, cx))
                .ok();
        }));
    }

    fn fail_navigation(&mut self, reason: String, cx: &mut Context<Self>) {
        log::warn!("psishell: not navigating: {reason}");
        self.loading = None;
        self.navigation_error = Some(reason.into());
        cx.notify();
    }

    /// Put a loaded app on screen, replacing whatever was there.
    fn show(
        &mut self,
        load: AppLoad,
        host: Option<Entity<PluginHost>>,
        view_error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let storage =
            match AppStorage::open(&self.shell.config.data_dir, &self.shell.chain_id, &load.app) {
                Ok(storage) => storage,
                Err(error) => {
                    self.fail_navigation(format!("{error:#}"), cx);
                    return;
                }
            };
        log::info!(
            "psishell: showing the {} app, user {}, {}, storage at {}",
            load.app,
            load.user.as_deref().unwrap_or("(none)"),
            if host.is_some() {
                "with its view"
            } else {
                "which has no native view"
            },
            storage.path().display()
        );
        if let Some(error) = &view_error {
            log::error!("psishell: {error}");
        }

        let view = host.as_ref().map(|host| host.root::<AppView>(cx));
        let root = cx.new(|_| HostRoot {
            session: SessionInfo {
                chain_id: self.shell.chain_id.clone(),
                app: load.app.clone(),
                user: load.user,
            },
            storage,
            supervisor: self.shell.supervisor.clone(),
            view: view.clone(),
            status: view_error.map(SharedString::from),
            prompt: None,
            sign_in_requested: false,
            task: None,
        });

        let surface = match (&host, &view) {
            (Some(host), Some(view)) => {
                host.share_root(&root, cx);
                // The view draws only where the shell puts this surface.
                let surface = cx.new(Surface::new);
                view.mount(host.share(&surface, cx), cx);
                Some(surface)
            }
            _ => None,
        };

        let mut observers = vec![cx.observe(&root, |_, _, cx| cx.notify())];
        if let Some(surface) = &surface {
            observers.push(cx.observe(surface, |this, surface, cx| {
                if let Some(page) = &mut this.page
                    && page.surface.as_ref() == Some(&surface)
                    && !page.view_has_drawn
                    && surface.read(cx).has_scene()
                {
                    page.view_has_drawn = true;
                    log::info!("psishell: view drew its first frame");
                }
            }));
        }

        // Replacing the page drops the previous app's session and its view
        // component with it.
        self.page = Some(Page {
            root,
            surface,
            view_has_drawn: false,
            _host: host,
            _observers: observers,
        });
        self.loading = None;
        self.navigation_error = None;
        self.address
            .update(cx, |address, cx| address.set_text(load.app, cx));
        cx.notify();
    }
}

impl Render for ShellWindow {
    fn render(&mut self, window: &mut gpui::Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Some desktops (GNOME on Wayland among them) give this window no
        // title bar, so the shell's bar has to do that job: somewhere to grab
        // the window by, and a way to close it.
        let needs_window_controls =
            matches!(window.window_decorations(), Decorations::Client { .. });

        let root = self.page.as_ref().map(|page| page.root.read(cx));
        let current_app = root.map(|root| root.session.app.clone());
        let user = root.and_then(|root| root.session.user.clone());
        let status = root.and_then(|root| root.status.clone());
        let prompt = root.and_then(|root| root.prompt.clone());
        let sign_in_requested = root.is_some_and(|root| root.sign_in_requested);
        let can_sign_in = root.is_some_and(|root| root.supervisor.is_some());
        let surface = self.page.as_ref().and_then(|page| page.surface.clone());
        let chain_configured = self.shell.chain_id != UNCONFIGURED_CHAIN_ID;
        // While the shell is asking for something the bar changes colour and
        // the panel below is joined to it. See `LoginPrompt::render`.
        let asking = prompt.is_some();

        let typed = self.address.read(cx).text().trim().to_string();
        let typed_elsewhere =
            self.loading.is_none() && !typed.is_empty() && Some(&typed) != current_app.as_ref();

        let account_control = if !can_sign_in || asking {
            None
        } else if user.is_some() {
            Some(chrome_button("log-out", "Log out", false).on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    if let Some(page) = &this.page {
                        page.root.update(cx, |root, cx| root.log_out(cx));
                    }
                }),
            ))
        } else {
            // Highlighted when the app needs the user signed in: the shell
            // points here instead of opening the prompt on the app's say-so.
            let label = if sign_in_requested {
                "Sign in to continue"
            } else {
                "Sign in"
            };
            Some(
                chrome_button("sign-in", label, sign_in_requested).on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        if let Some(page) = &this.page {
                            page.root.update(cx, |root, cx| root.request_sign_in(cx));
                        }
                    }),
                ),
            )
        };

        let content = match (&prompt, &self.loading, &surface, &current_app) {
            // While the user is signing in, the prompt takes the view's place:
            // the view is neither drawn nor sent input.
            (Some(prompt), _, _, _) => prompt.clone().into_any_element(),
            (None, Some(app), _, _) => notice(format!("Loading the {app} app…"), None),
            (None, None, Some(surface), _) => surface.clone().into_any_element(),
            (None, None, None, Some(app)) => notice(
                format!("The {app} app has no native view."),
                Some(format!(
                    "An app's view is the file {} that it serves.",
                    config::VIEW_PATH
                )),
            ),
            (None, None, None, None) => notice(
                "No app is showing.".to_string(),
                Some("Type an app's account name in the bar and press Enter.".to_string()),
            ),
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x16181c))
            .text_color(rgb(0xe6ebf2))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_4()
                    .px_3()
                    .py_1()
                    .text_sm()
                    .map(|bar| {
                        if asking {
                            bar.bg(rgb(PROMPT_ACCENT))
                        } else {
                            bar.bg(rgb(0x22262c))
                                .border_b_1()
                                .border_color(rgb(0x3a3f47))
                        }
                    })
                    .child(chrome_field(
                        "chain",
                        if chain_configured {
                            abbreviate(&self.shell.chain_id)
                        } else {
                            "not configured".to_string()
                        },
                        chain_configured,
                    ))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(div().text_color(rgb(0x7d8794)).child("app"))
                            .child(
                                div()
                                    .w(px(150.))
                                    .debug_selector(|| "address".into())
                                    .child(self.address.clone()),
                            )
                            .when(typed_elsewhere, |field| {
                                field.child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(0x9aa3af))
                                        .child("Enter to go"),
                                )
                            }),
                    )
                    .child(chrome_field(
                        "user",
                        user.clone().unwrap_or_else(|| "not signed in".to_string()),
                        user.is_some(),
                    ))
                    .children(account_control)
                    // The rest of the bar is empty: dragging it moves the window.
                    .child(
                        div()
                            .flex_1()
                            .h(px(30.))
                            .when(needs_window_controls, |grip| {
                                grip.on_mouse_down(MouseButton::Left, |_, window, _| {
                                    window.start_window_move();
                                })
                            }),
                    )
                    .when(needs_window_controls, |bar| bar.child(close_button())),
            )
            .child(div().flex_1().min_h_0().child(content))
            .child(
                div()
                    .px_3()
                    .py_1()
                    .bg(rgb(0x22262c))
                    .border_t_1()
                    .border_color(rgb(0x3a3f47))
                    .text_xs()
                    .map(|footer| match (&self.navigation_error, status) {
                        (Some(error), _) => footer
                            .text_color(rgb(0xe07a7a))
                            .child(SharedString::from(format!("psishell: {error}"))),
                        (None, Some(status)) => footer
                            .text_color(rgb(0x9aa3af))
                            .child(SharedString::from(format!("psishell: {status}"))),
                        (None, None) => footer.text_color(rgb(0x9aa3af)).child("psishell"),
                    }),
            )
    }
}

/// A message shown where an app's view would be.
fn notice(headline: String, detail: Option<String>) -> gpui::AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_2()
        .text_sm()
        .text_color(rgb(0x9aa3af))
        .child(headline)
        .children(detail.map(|detail| div().text_xs().text_color(rgb(0x7d8794)).child(detail)))
        .into_any_element()
}

fn chrome_field(label: &'static str, value: String, present: bool) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap_1()
        .child(div().text_color(rgb(0x7d8794)).child(label))
        .child(
            div()
                .text_color(if present {
                    rgb(0xe6ebf2)
                } else {
                    rgb(0xd9a441)
                })
                .child(value),
        )
}

fn chrome_button(
    id: &'static str,
    label: &'static str,
    highlighted: bool,
) -> gpui::Stateful<gpui::Div> {
    let (background, hover) = if highlighted {
        (rgb(PROMPT_ACCENT), rgb(0x3f76ad))
    } else {
        (rgb(0x3a3f45), rgb(0x4a5058))
    };
    div()
        .id(id)
        // Lets tests find the button; compiles to nothing in release builds.
        .debug_selector(|| id.to_string())
        .px_2()
        .rounded(px(6.))
        .bg(background)
        .hover(move |style| style.bg(hover))
        .child(label)
}

/// Closes the window, and with it the shell.
fn close_button() -> impl IntoElement {
    div()
        .id("close-window")
        .debug_selector(|| "close-window".into())
        .w(px(28.))
        .h(px(24.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.))
        .text_size(px(16.))
        .hover(|style| style.bg(rgb(0xb3403a)))
        // A multiplication sign: unlike the dedicated "close" symbols it is in
        // every Latin font, including the one the shell ships.
        .child("\u{00d7}")
        .on_mouse_down(MouseButton::Left, |_, window, _| window.remove_window())
}

/// Chain ids are long; show enough of both ends to tell two apart.
fn abbreviate(id: &str) -> String {
    const EDGE: usize = 8;
    let count = id.chars().count();
    if count <= EDGE * 2 + 1 {
        return id.to_string();
    }
    let head: String = id.chars().take(EDGE).collect();
    let tail: String = id.chars().skip(count - EDGE).collect();
    format!("{head}…{tail}")
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use gpui::{Modifiers, TestAppContext, VisualTestContext};

    use super::*;

    /// A shell with no node behind it: apps have no user and, unless the
    /// config names one, no view.
    fn offline_shell(name: &str, view_override: Option<PathBuf>) -> Arc<Shell> {
        let data_dir =
            std::env::temp_dir().join(format!("psishell-window-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data_dir);
        Arc::new(Shell {
            config: Config {
                chain_id: None,
                app: "tokens".into(),
                view_override,
                data_dir,
                backend: None,
            },
            chain_id: "test-chain".into(),
            supervisor: None,
            node: None,
        })
    }

    /// A view loader that records what it was asked to load and always fails.
    fn failing_loader() -> (ViewLoader, Rc<RefCell<Vec<PathBuf>>>) {
        let asked = Rc::new(RefCell::new(Vec::new()));
        let loader: ViewLoader = Rc::new({
            let asked = asked.clone();
            move |path, _| {
                asked.borrow_mut().push(path);
                Task::ready(Err(anyhow::anyhow!("not a component")))
            }
        });
        (loader, asked)
    }

    fn open(
        shell: Arc<Shell>,
        load_view: ViewLoader,
        cx: &mut TestAppContext,
    ) -> (Entity<ShellWindow>, &mut VisualTestContext) {
        let (window, cx) = cx.add_window_view(|_, cx| {
            let first_app = shell.config.app.clone();
            let mut window = ShellWindow::new(shell, load_view, cx);
            window.navigate(first_app, cx);
            window
        });
        cx.run_until_parked();
        (window, cx)
    }

    fn showing(window: &Entity<ShellWindow>, cx: &mut VisualTestContext) -> Option<String> {
        window.read_with(cx, |window, cx| {
            window
                .page
                .as_ref()
                .map(|page| page.root.read(cx).session.app.clone())
        })
    }

    fn address_text(window: &Entity<ShellWindow>, cx: &mut VisualTestContext) -> String {
        window.read_with(cx, |window, cx| window.address.read(cx).text().to_string())
    }

    fn click_address(cx: &mut VisualTestContext) {
        let bounds = cx.debug_bounds("address").expect("no address field");
        cx.simulate_click(bounds.center(), Modifiers::none());
        cx.run_until_parked();
    }

    #[gpui::test]
    fn the_first_app_is_shown_and_named_in_the_bar(cx: &mut TestAppContext) {
        let (loader, _) = failing_loader();
        let (window, cx) = open(offline_shell("first", None), loader, cx);
        assert_eq!(showing(&window, cx).as_deref(), Some("tokens"));
        assert_eq!(address_text(&window, cx), "tokens");
    }

    #[gpui::test]
    fn typing_an_app_and_pressing_enter_goes_to_it(cx: &mut TestAppContext) {
        let (loader, _) = failing_loader();
        let (window, cx) = open(offline_shell("navigate", None), loader, cx);

        // Clicking the field selects the current name, so typing replaces it.
        click_address(cx);
        cx.simulate_input("nft");
        assert_eq!(address_text(&window, cx), "nft");
        // Nothing moves until Enter.
        assert_eq!(showing(&window, cx).as_deref(), Some("tokens"));

        cx.simulate_keystrokes("enter");
        assert_eq!(showing(&window, cx).as_deref(), Some("nft"));
        assert_eq!(address_text(&window, cx), "nft");
    }

    #[gpui::test]
    fn each_app_gets_its_own_session_and_storage(cx: &mut TestAppContext) {
        let (loader, _) = failing_loader();
        let (window, cx) = open(offline_shell("sessions", None), loader, cx);
        let storage_path = |window: &Entity<ShellWindow>, cx: &mut VisualTestContext| {
            window.read_with(cx, |window, cx| {
                let page = window.page.as_ref().unwrap();
                page.root.read(cx).storage.path().to_path_buf()
            })
        };
        let tokens_storage = storage_path(&window, cx);

        window.update(cx, |window, cx| window.navigate("nft".into(), cx));
        cx.run_until_parked();
        let nft_storage = storage_path(&window, cx);

        assert_ne!(tokens_storage, nft_storage);
        assert!(tokens_storage.ends_with("chains/test-chain/apps/tokens/kv.json"));
        assert!(nft_storage.ends_with("chains/test-chain/apps/nft/kv.json"));
    }

    #[gpui::test]
    fn a_name_that_is_not_an_account_goes_nowhere(cx: &mut TestAppContext) {
        let (loader, _) = failing_loader();
        let (window, cx) = open(offline_shell("invalid", None), loader, cx);

        for bad in ["Tokens", "tokens.evil.example", "../etc", "a b", ""] {
            window.update(cx, |window, cx| window.navigate(bad.into(), cx));
            cx.run_until_parked();
            assert_eq!(showing(&window, cx).as_deref(), Some("tokens"), "{bad:?}");
            window.read_with(cx, |window, _| {
                assert!(window.navigation_error.is_some(), "{bad:?}");
                assert!(window.loading.is_none(), "{bad:?}");
            });
        }

        // A good name afterwards works and clears the complaint.
        window.update(cx, |window, cx| window.navigate("nft".into(), cx));
        cx.run_until_parked();
        assert_eq!(showing(&window, cx).as_deref(), Some("nft"));
        window.read_with(cx, |window, _| assert!(window.navigation_error.is_none()));
    }

    #[gpui::test]
    fn an_app_whose_view_will_not_load_is_still_shown(cx: &mut TestAppContext) {
        let broken = PathBuf::from("/nowhere/broken-view.wasm");
        let (loader, asked) = failing_loader();
        let (window, cx) = open(offline_shell("broken", Some(broken.clone())), loader, cx);

        assert_eq!(*asked.borrow(), [broken]);
        assert_eq!(showing(&window, cx).as_deref(), Some("tokens"));
        window.read_with(cx, |window, cx| {
            let page = window.page.as_ref().unwrap();
            assert!(page.surface.is_none());
            let status = page.root.read(cx).status.as_ref().unwrap().to_string();
            assert!(status.contains("failed to load"), "{status}");
        });

        // The override is for the app named at startup only.
        window.update(cx, |window, cx| window.navigate("nft".into(), cx));
        cx.run_until_parked();
        assert_eq!(asked.borrow().len(), 1);
        assert_eq!(showing(&window, cx).as_deref(), Some("nft"));
    }
}
