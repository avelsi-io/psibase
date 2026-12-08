//! The NFT app's view: one button that mints an NFT.
//!
//! This is an ordinary GPUI program compiled to a wasm32-wasip2 component. It
//! holds no keys and builds no transactions: it asks the shell to call the
//! `nft` plugin and shows what comes back.

// The guest half of embedded_gpui only exists on wasm32; compiling this crate
// for any other target yields an empty library.
#![cfg(target_arch = "wasm32")]

use embedded_gpui::surface::SurfaceApi;
use embedded_gpui::{Plugin, Ref, Remote, open_view, register_plugin, root, share_root, shared};
use gpui::{App, Context, Entity, MouseButton, SharedString, Window, div, prelude::*, px, rgb};
use psishell_schema::{AppView, PluginCall, SessionInfo, ShellHost, ShellHostCaller as _};

struct NftPlugin {
    /// This component's root object, installed at this end's address 0.
    _root: Entity<ViewRoot>,
}

impl Plugin for NftPlugin {
    fn new(cx: &mut App) -> Self {
        let view_root = cx.new(|_| ViewRoot {
            host: root::<ShellHost>(),
            view: None,
        });
        share_root(&view_root, cx);
        Self { _root: view_root }
    }
}

register_plugin!(NftPlugin);

struct ViewRoot {
    /// The shell's root object: the single capability this component starts from.
    host: Remote<ShellHost>,
    /// The mounted view, once the shell has given it a surface.
    view: Option<Entity<NftView>>,
}

#[shared]
impl AppView for ViewRoot {
    fn mount(&mut self, surface: Ref<SurfaceApi>, cx: &mut Context<Self>) {
        let host = self.host.clone();
        let mut mounted = None;
        let opened = open_view(surface, cx, |_, cx| {
            let view = cx.new(|cx| NftView::new(host, cx));
            mounted = Some(view.clone());
            view
        });
        match opened {
            Ok(_) => self.view = mounted,
            Err(error) => eprintln!("[nft view] mount failed: {error:#}"),
        }
    }

    fn session_changed(&mut self, session: SessionInfo, cx: &mut Context<Self>) {
        if let Some(view) = &self.view {
            view.update(cx, |view, cx| {
                view.user = session.user;
                view.mint = Mint::Idle;
                cx.notify();
            });
        }
    }
}

enum Mint {
    Idle,
    Minting,
    Minted(u32),
    Failed(String),
}

struct NftView {
    host: Remote<ShellHost>,
    /// The signed-in account, once the shell has said who it is.
    user: Option<String>,
    mint: Mint,
}

impl NftView {
    fn new(host: Remote<ShellHost>, cx: &mut Context<Self>) -> Self {
        let session = host.session(cx);
        cx.spawn(async move |this, cx| {
            if let Ok(session) = session.await {
                this.update(cx, |view, cx| {
                    view.user = session.user;
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();

        Self {
            host,
            user: None,
            mint: Mint::Idle,
        }
    }

    fn mint(&mut self, cx: &mut Context<Self>) {
        if matches!(self.mint, Mint::Minting) {
            return;
        }
        self.mint = Mint::Minting;
        cx.notify();

        // All the view does is name the plugin function. Building, signing and
        // submitting the transaction happen on the shell's side of this call.
        let reply = self.host.call_plugin(
            PluginCall {
                service: "nft".into(),
                plugin: "plugin".into(),
                interface: "issuer".into(),
                function: "mint".into(),
                params: "[]".into(),
            },
            cx,
        );
        cx.spawn(async move |this, cx| {
            // `mint` returns the new NFT's id, which arrives as a JSON number.
            let outcome = match reply.await {
                Ok(json) => match json.trim().parse::<u32>() {
                    Ok(id) => Mint::Minted(id),
                    Err(_) => Mint::Failed(format!("unexpected reply: {json}")),
                },
                Err(error) => Mint::Failed(format!("{error:#}")),
            };
            this.update(cx, |view, cx| {
                view.mint = outcome;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

impl Render for NftView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let who: SharedString = match &self.user {
            Some(user) => format!("Signed in as {user}.").into(),
            None => "Sign in from the bar above to mint.".into(),
        };
        let result = match &self.mint {
            Mint::Idle => None,
            Mint::Minting => Some((rgb(0x9aa3af), SharedString::from("Minting…"))),
            Mint::Minted(id) => Some((
                rgb(0x8ec07c),
                SharedString::from(format!("Minted NFT #{id}.")),
            )),
            Mint::Failed(error) => Some((
                rgb(0xe07a7a),
                SharedString::from(format!("Not minted: {error}")),
            )),
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_3()
            .p_4()
            .bg(rgb(0x1b1e23))
            .text_color(rgb(0xe6ebf2))
            .text_size(px(13.))
            .child(div().text_size(px(16.)).child("NFT"))
            .child(div().text_color(rgb(0x9aa3af)).child(who))
            .child(
                div().flex().child(
                    div()
                        .id("mint")
                        .px_4()
                        .py_1()
                        .rounded(px(6.))
                        .bg(rgb(0x2d5a88))
                        .hover(|style| style.bg(rgb(0x3f76ad)))
                        .child("Mint an NFT")
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|view, _, _, cx| view.mint(cx)),
                        ),
                ),
            )
            .children(result.map(|(color, message)| div().text_color(color).child(message)))
    }
}
