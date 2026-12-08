//! The tokens app's view: balances and a send form.
//!
//! This is an ordinary GPUI program compiled to a wasm32-wasip2 component. It
//! holds no keys and builds no transactions: it asks the shell to call the
//! `tokens` plugin and renders whatever comes back.

// The guest half of embedded_gpui only exists on wasm32; compiling this crate
// for any other target yields an empty library.
#![cfg(target_arch = "wasm32")]

use embedded_gpui::surface::SurfaceApi;
use embedded_gpui::{Plugin, Ref, Remote, open_view, register_plugin, root, share_root, shared};
use gpui::{App, Context, Entity, MouseButton, SharedString, Window, div, prelude::*, px, rgb};
use psishell_schema::{AppView, PluginCall, SessionInfo, ShellHost, ShellHostCaller as _};
use psishell_ui::TextField;
use serde::Deserialize;

const LAST_RECIPIENT_KEY: &str = "last-recipient";

struct TokensPlugin {
    /// This component's root object, installed at this end's address 0.
    _root: Entity<ViewRoot>,
}

impl Plugin for TokensPlugin {
    fn new(cx: &mut App) -> Self {
        let view_root = cx.new(|_| ViewRoot {
            host: root::<ShellHost>(),
            view: None,
        });
        share_root(&view_root, cx);
        Self { _root: view_root }
    }
}

register_plugin!(TokensPlugin);

struct ViewRoot {
    /// The shell's root object: the single capability this component starts from.
    host: Remote<ShellHost>,
    /// The mounted view, once the shell has given it a surface.
    view: Option<Entity<TokensView>>,
}

#[shared]
impl AppView for ViewRoot {
    fn mount(&mut self, surface: Ref<SurfaceApi>, cx: &mut Context<Self>) {
        let host = self.host.clone();
        let mut mounted = None;
        let opened = open_view(surface, cx, |_, cx| {
            let view = cx.new(|cx| TokensView::new(host, cx));
            mounted = Some(view.clone());
            view
        });
        match opened {
            Ok(_) => self.view = mounted,
            Err(error) => eprintln!("[tokens view] mount failed: {error:#}"),
        }
    }

    fn session_changed(&mut self, session: SessionInfo, cx: &mut Context<Self>) {
        if let Some(view) = &self.view {
            view.update(cx, |view, cx| view.set_session(session, cx));
        }
    }
}

/// One row of `tokens:plugin/helpers.get-user-balances`.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Balance {
    token_id: u32,
    balance: String,
    symbol: Option<String>,
}

/// The result of `tokens:plugin/helpers.get-system-token`.
#[derive(Clone, Deserialize)]
struct SystemToken {
    id: u32,
    symbol: Option<String>,
}

enum NetworkToken {
    Loading,
    /// The network has not designated a system token.
    NotConfigured,
    Configured(SystemToken),
    Failed(String),
}

enum Balances {
    /// Waiting for the session, or for the plugin call.
    Loading,
    /// The shell has no connected user to show balances for.
    NoUser,
    Loaded(Vec<Balance>),
    Failed(String),
}

enum SendStatus {
    Sending,
    Sent,
    Failed(String),
}

struct TokensView {
    host: Remote<ShellHost>,
    session: Option<SessionInfo>,
    network_token: NetworkToken,
    balances: Balances,
    token_id: Entity<TextField>,
    recipient: Entity<TextField>,
    amount: Entity<TextField>,
    memo: Entity<TextField>,
    send_status: Option<SendStatus>,
}

impl TokensView {
    fn new(host: Remote<ShellHost>, cx: &mut Context<Self>) -> Self {
        let session = host.session(cx);
        let last_recipient = host.storage_get(LAST_RECIPIENT_KEY.to_string(), cx);
        cx.spawn(async move |this, cx| {
            let session = session.await;
            let last_recipient = last_recipient.await;
            this.update(cx, |view, cx| {
                match session {
                    Ok(session) => {
                        view.session = Some(session);
                        view.refresh_network_token(cx);
                        view.refresh_balances(cx);
                    }
                    Err(error) => {
                        view.balances = Balances::Failed(format!("{error:#}"));
                    }
                }
                if let Ok(Some(recipient)) = last_recipient {
                    view.recipient
                        .update(cx, |field, cx| field.set_text(recipient, cx));
                }
                cx.notify();
            })
            .ok();
        })
        .detach();

        Self {
            host,
            session: None,
            network_token: NetworkToken::Loading,
            balances: Balances::Loading,
            token_id: cx.new(|cx| TextField::new("token id, e.g. 1", cx)),
            recipient: cx.new(|cx| TextField::new("recipient account", cx)),
            amount: cx.new(|cx| TextField::new("amount, e.g. 10.5", cx)),
            memo: cx.new(|cx| TextField::new("memo (optional)", cx)),
            send_status: None,
        }
    }

    /// The shell reports a different session, typically a different user.
    fn set_session(&mut self, session: SessionInfo, cx: &mut Context<Self>) {
        self.session = Some(session);
        self.send_status = None;
        self.refresh_balances(cx);
    }

    /// Public network information: needs no connected account.
    fn refresh_network_token(&mut self, cx: &mut Context<Self>) {
        let reply = self.host.call_plugin(
            PluginCall {
                service: "tokens".into(),
                plugin: "plugin".into(),
                interface: "helpers".into(),
                function: "get-system-token".into(),
                params: "[]".into(),
            },
            cx,
        );
        cx.spawn(async move |this, cx| {
            let network_token = match reply.await {
                Ok(json) => match serde_json::from_str::<Option<SystemToken>>(&json) {
                    Ok(Some(token)) => NetworkToken::Configured(token),
                    Ok(None) => NetworkToken::NotConfigured,
                    Err(error) => NetworkToken::Failed(format!("unexpected reply: {error}")),
                },
                Err(error) => NetworkToken::Failed(format!("{error:#}")),
            };
            this.update(cx, |view, cx| {
                view.network_token = network_token;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn refresh_balances(&mut self, cx: &mut Context<Self>) {
        let Some(user) = self.session.as_ref().and_then(|s| s.user.clone()) else {
            self.balances = Balances::NoUser;
            cx.notify();
            return;
        };
        self.balances = Balances::Loading;
        cx.notify();

        let reply = self.host.call_plugin(
            PluginCall {
                service: "tokens".into(),
                plugin: "plugin".into(),
                interface: "helpers".into(),
                function: "get-user-balances".into(),
                params: serde_json::json!([user]).to_string(),
            },
            cx,
        );
        cx.spawn(async move |this, cx| {
            let balances = match reply.await {
                Ok(json) => match serde_json::from_str::<Vec<Balance>>(&json) {
                    Ok(balances) => Balances::Loaded(balances),
                    Err(error) => Balances::Failed(format!("unexpected reply: {error}")),
                },
                Err(error) => Balances::Failed(format!("{error:#}")),
            };
            this.update(cx, |view, cx| {
                view.balances = balances;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        if matches!(self.send_status, Some(SendStatus::Sending)) {
            return;
        }
        let token_id = self.token_id.read(cx).text().trim().to_string();
        let recipient = self.recipient.read(cx).text().trim().to_string();
        let amount = self.amount.read(cx).text().trim().to_string();
        let memo = self.memo.read(cx).text().to_string();

        let Ok(token_id) = token_id.parse::<u32>() else {
            self.send_status = Some(SendStatus::Failed("token id must be a number".into()));
            cx.notify();
            return;
        };
        if recipient.is_empty() || amount.is_empty() {
            self.send_status = Some(SendStatus::Failed(
                "recipient and amount are required".into(),
            ));
            cx.notify();
            return;
        }

        self.send_status = Some(SendStatus::Sending);
        cx.notify();

        // All the view does is name the plugin function. Building, signing and
        // submitting the transaction happen on the host side of this call.
        let reply = self.host.call_plugin(
            PluginCall {
                service: "tokens".into(),
                plugin: "plugin".into(),
                interface: "user".into(),
                function: "credit".into(),
                params: serde_json::json!([token_id, recipient, amount, memo]).to_string(),
            },
            cx,
        );
        cx.spawn(async move |this, cx| {
            let outcome = reply.await;
            this.update(cx, |view, cx| {
                match outcome {
                    Ok(_) => {
                        view.send_status = Some(SendStatus::Sent);
                        view.host
                            .storage_set(LAST_RECIPIENT_KEY.to_string(), recipient, cx);
                        view.refresh_balances(cx);
                    }
                    Err(error) => {
                        view.send_status = Some(SendStatus::Failed(format!("{error:#}")));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn render_balances(&self) -> gpui::AnyElement {
        match &self.balances {
            Balances::Loading => note("Loading balances…").into_any_element(),
            Balances::NoUser => {
                note("Sign in from the bar above to see your balances.").into_any_element()
            }
            Balances::Failed(error) => div()
                .text_size(px(13.))
                .text_color(rgb(0xe07a7a))
                .child(format!("Could not load balances: {error}"))
                .into_any_element(),
            Balances::Loaded(balances) if balances.is_empty() => {
                note("This account holds no tokens.").into_any_element()
            }
            Balances::Loaded(balances) => div()
                .flex()
                .flex_col()
                .child(
                    table_row()
                        .text_color(rgb(0x7d8794))
                        .child(div().w(px(120.)).child("Token"))
                        .child(div().child("Balance")),
                )
                .children(balances.iter().map(|balance| {
                    let name = match &balance.symbol {
                        Some(symbol) => format!("{symbol} (#{})", balance.token_id),
                        None => format!("#{}", balance.token_id),
                    };
                    table_row()
                        .border_t_1()
                        .border_color(rgb(0x2c3138))
                        .child(div().w(px(120.)).child(name))
                        .child(div().child(balance.balance.clone()))
                }))
                .into_any_element(),
        }
    }
}

impl Render for TokensView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let status = self.send_status.as_ref().map(|status| match status {
            SendStatus::Sending => (rgb(0x9aa3af), SharedString::from("Sending…")),
            SendStatus::Sent => (rgb(0x8ec07c), SharedString::from("Sent.")),
            SendStatus::Failed(error) => (
                rgb(0xe07a7a),
                SharedString::from(format!("Not sent: {error}")),
            ),
        });

        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_4()
            .p_4()
            .bg(rgb(0x1b1e23))
            .text_color(rgb(0xe6ebf2))
            .child(
                section("Network token").child(match &self.network_token {
                    NetworkToken::Loading => note("Loading…").into_any_element(),
                    NetworkToken::NotConfigured => {
                        note("This network has no system token.").into_any_element()
                    }
                    NetworkToken::Configured(token) => div()
                        .text_size(px(13.))
                        .child(match &token.symbol {
                            Some(symbol) => format!("{symbol} (#{})", token.id),
                            None => format!("#{}", token.id),
                        })
                        .into_any_element(),
                    NetworkToken::Failed(error) => div()
                        .text_size(px(13.))
                        .text_color(rgb(0xe07a7a))
                        .child(format!("Could not load: {error}"))
                        .into_any_element(),
                }),
            )
            .child(section("Balances").child(self.render_balances()))
            .child(
                section("Send")
                    .child(labelled("Token", self.token_id.clone()))
                    .child(labelled("To", self.recipient.clone()))
                    .child(labelled("Amount", self.amount.clone()))
                    .child(labelled("Memo", self.memo.clone()))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .child(
                                div()
                                    .id("send")
                                    .px_4()
                                    .py_1()
                                    .rounded(px(6.))
                                    .bg(rgb(0x2d5a88))
                                    .hover(|style| style.bg(rgb(0x3f76ad)))
                                    .text_size(px(13.))
                                    .child("Send")
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|view, _, _, cx| view.send(cx)),
                                    ),
                            )
                            .when_some(status, |this, (color, message)| {
                                this.child(
                                    div().text_size(px(13.)).text_color(color).child(message),
                                )
                            }),
                    ),
            )
    }
}

fn section(title: &'static str) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap_2()
        .child(div().text_size(px(16.)).child(title))
}

fn note(text: &'static str) -> gpui::Div {
    div()
        .text_size(px(13.))
        .text_color(rgb(0x9aa3af))
        .child(text)
}

fn table_row() -> gpui::Div {
    div().flex().py_1().text_size(px(13.))
}

fn labelled(label: &'static str, field: Entity<TextField>) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap_2()
        .child(
            div()
                .w(px(64.))
                .text_size(px(13.))
                .text_color(rgb(0x9aa3af))
                .child(label),
        )
        .child(div().w(px(320.)).child(field))
}
