//! The sign-in prompt, drawn by the shell itself.
//!
//! On the web this is a page served by the `host` app. Here it is part of the
//! shell, so account names and private keys are typed into host chrome and
//! never pass through a view component. What it does with them is exactly what
//! the web page does: call `host:login-prompt` as the `host` app, on behalf of
//! the app the user is signing in to.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui::{
    Context, Entity, EventEmitter, MouseButton, SharedString, Task, Window, div, prelude::*, px,
    rgb,
};
use psishell_supervisor::{Supervisor, accounts};
use psishell_ui::{TextField, TextFieldEvent};

use crate::{PROMPT_ACCENT, with_locked};

/// How long after appearing the prompt ignores actions that commit to
/// something. An app that knows a prompt is about to appear could otherwise
/// get the user to click where one of its buttons will be.
pub const ARM_DELAY: Duration = Duration::from_millis(600);

/// The account operations the prompt performs. The plugin host provides them;
/// tests substitute a fake.
pub trait Accounts: Send + 'static {
    /// Accounts already imported onto this device.
    fn known_accounts(&mut self, app: &str) -> anyhow::Result<Vec<String>>;

    /// Make an existing account usable on this device. An empty key means the
    /// account needs none.
    fn import_account(&mut self, app: &str, account: &str, private_key: &str)
    -> anyhow::Result<()>;

    /// Connect a known account to `app` and log in as it.
    fn connect(&mut self, app: &str, account: &str) -> anyhow::Result<()>;
}

impl Accounts for Supervisor {
    fn known_accounts(&mut self, app: &str) -> anyhow::Result<Vec<String>> {
        accounts::known_accounts(self, app)
    }

    fn import_account(
        &mut self,
        app: &str,
        account: &str,
        private_key: &str,
    ) -> anyhow::Result<()> {
        accounts::import_account(self, app, account, private_key)
    }

    fn connect(&mut self, app: &str, account: &str) -> anyhow::Result<()> {
        accounts::connect(self, app, account)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoginPromptEvent {
    /// The user is now logged in to the app as this account.
    Connected(String),
    Cancelled,
}

enum Step {
    /// Finding out which accounts this device already knows.
    Loading,
    /// Pick one of the accounts already on this device.
    Choose(Vec<String>),
    /// Enter an account that is not on this device yet.
    Import,
}

pub struct LoginPrompt {
    accounts: Arc<Mutex<dyn Accounts>>,
    /// The app the user is signing in to.
    app: String,
    step: Step,
    /// Accounts already on this device; empty until loaded.
    known: Vec<String>,
    account: Entity<TextField>,
    private_key: Entity<TextField>,
    /// A plugin call is in flight; input is ignored until it settles.
    busy: bool,
    /// Whether [`ARM_DELAY`] has passed. Until then signing in is ignored;
    /// typing and cancelling are not.
    armed: bool,
    error: Option<SharedString>,
    task: Option<Task<()>>,
    _arming: Task<()>,
}

impl EventEmitter<LoginPromptEvent> for LoginPrompt {}

impl LoginPrompt {
    pub fn new(accounts: Arc<Mutex<dyn Accounts>>, app: String, cx: &mut Context<Self>) -> Self {
        let account = cx.new(|cx| TextField::new("Account name", cx));
        let private_key =
            cx.new(|cx| TextField::new("Private key (leave empty if none)", cx).masked());
        for field in [&account, &private_key] {
            cx.subscribe(field, |this, _, event, cx| match event {
                TextFieldEvent::Submit => this.import(cx),
            })
            .detach();
        }

        let arming = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(ARM_DELAY).await;
            this.update(cx, |this, cx| {
                this.armed = true;
                cx.notify();
            })
            .ok();
        });

        let mut this = Self {
            accounts,
            app,
            step: Step::Loading,
            known: Vec::new(),
            account,
            private_key,
            busy: false,
            armed: false,
            error: None,
            task: None,
            _arming: arming,
        };
        this.load_known_accounts(cx);
        this
    }

    fn load_known_accounts(&mut self, cx: &mut Context<Self>) {
        let app = self.app.clone();
        let accounts = with_locked(&self.accounts, cx, move |accounts| {
            accounts.known_accounts(&app)
        });
        self.task = Some(cx.spawn(async move |this, cx| {
            let accounts = accounts.await;
            this.update(cx, |this, cx| {
                match accounts {
                    Ok(accounts) if accounts.is_empty() => this.step = Step::Import,
                    Ok(accounts) => {
                        this.known = accounts.clone();
                        this.step = Step::Choose(accounts);
                    }
                    Err(error) => {
                        this.step = Step::Import;
                        this.error = Some(format!("Could not list accounts: {error:#}").into());
                    }
                }
                cx.notify();
            })
            .ok();
        }));
    }

    /// Sign in as an account that is already on this device.
    fn choose(&mut self, account: String, cx: &mut Context<Self>) {
        if self.busy || !self.armed {
            return;
        }
        let app = self.app.clone();
        let name = account.clone();
        let work = with_locked(&self.accounts, cx, move |accounts| {
            accounts.connect(&app, &name)
        });
        self.finish_with(account, work, cx);
    }

    /// Bring the entered account onto this device, then sign in as it.
    fn import(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.armed {
            return;
        }
        let account = self.account.read(cx).text().trim().to_string();
        let private_key = self.private_key.read(cx).text().to_string();
        if account.is_empty() {
            self.error = Some("Enter an account name.".into());
            cx.notify();
            return;
        }

        let app = self.app.clone();
        let name = account.clone();
        let work = with_locked(&self.accounts, cx, move |accounts| {
            accounts.import_account(&app, &name, &private_key)?;
            accounts.connect(&app, &name)
        });
        self.finish_with(account, work, cx);
    }

    fn finish_with(
        &mut self,
        account: String,
        work: Task<anyhow::Result<()>>,
        cx: &mut Context<Self>,
    ) {
        self.busy = true;
        self.error = None;
        cx.notify();
        self.task = Some(cx.spawn(async move |this, cx| {
            let outcome = work.await;
            this.update(cx, |this, cx| {
                this.busy = false;
                match outcome {
                    Ok(()) => {
                        // The key has done its job; do not keep it in the field.
                        this.private_key
                            .update(cx, |field, cx| field.set_text("", cx));
                        cx.emit(LoginPromptEvent::Connected(account));
                    }
                    Err(error) => this.error = Some(format!("{error:#}").into()),
                }
                cx.notify();
            })
            .ok();
        }));
    }

    fn cancel(&mut self, cx: &mut Context<Self>) {
        self.private_key
            .update(cx, |field, cx| field.set_text("", cx));
        cx.emit(LoginPromptEvent::Cancelled);
    }

    fn show_import(&mut self, cx: &mut Context<Self>) {
        self.step = Step::Import;
        self.error = None;
        cx.notify();
    }

    fn show_known(&mut self, cx: &mut Context<Self>) {
        self.step = Step::Choose(self.known.clone());
        self.error = None;
        cx.notify();
    }
}

impl Render for LoginPrompt {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Dimmed until the prompt will act on them.
        let commit_opacity = if self.armed { 1.0 } else { 0.45 };
        let body = match &self.step {
            Step::Loading => div()
                .text_color(rgb(0x9aa3af))
                .child("Looking for accounts on this device…")
                .into_any_element(),
            Step::Choose(accounts) => div()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .text_color(rgb(0x9aa3af))
                        .child("Choose an account on this device:"),
                )
                .children(accounts.iter().cloned().map(|account| {
                    let label = account.clone();
                    let selector = format!("account-{account}");
                    div()
                        .id(SharedString::from(selector.clone()))
                        .debug_selector(move || selector)
                        .px_3()
                        .py_2()
                        .rounded(px(6.))
                        .bg(rgb(0x2a2f36))
                        .hover(|style| style.bg(rgb(0x363c45)))
                        .opacity(commit_opacity)
                        .child(label)
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| this.choose(account.clone(), cx)),
                        )
                }))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .pt_2()
                        .child(
                            button("use-another", "Use another account", false).on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.show_import(cx)),
                            ),
                        )
                        .child(button("cancel", "Cancel", false).on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| this.cancel(cx)),
                        )),
                )
                .into_any_element(),
            Step::Import => div()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .debug_selector(|| "account-field".into())
                        .child(self.account.clone()),
                )
                .child(
                    div()
                        .debug_selector(|| "key-field".into())
                        .child(self.private_key.clone()),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(rgb(0x7d8794))
                        .child("The key is checked against the account and stored on this device."),
                )
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .pt_2()
                        .child(
                            button("import", "Sign in", true)
                                .opacity(commit_opacity)
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| this.import(cx)),
                                ),
                        )
                        .when(!self.known.is_empty(), |row| {
                            row.child(button("back", "Back", false).on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.show_known(cx)),
                            ))
                        })
                        .child(button("cancel", "Cancel", false).on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| this.cancel(cx)),
                        )),
                )
                .into_any_element(),
        };

        // The panel hangs from the top bar with no gap, and its header is the
        // colour the bar turns while a prompt is open, so the two read as one
        // shape. The bar is the one place an app's view cannot draw; a prompt
        // that is not joined to it did not come from the shell.
        div()
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .bg(rgb(0x16181c))
            .child(
                div()
                    .w(px(440.))
                    .flex()
                    .flex_col()
                    .rounded_b(px(10.))
                    .overflow_hidden()
                    .bg(rgb(0x22262c))
                    .text_sm()
                    .child(
                        div()
                            .px_5()
                            .py_2()
                            .bg(rgb(PROMPT_ACCENT))
                            .child(format!("psishell · sign in to the {} app", self.app)),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_3()
                            .p_5()
                            .child(body)
                            .when(self.busy, |card| {
                                card.child(div().text_color(rgb(0x9aa3af)).child("Signing in…"))
                            })
                            .when_some(self.error.clone(), |card, error| {
                                card.child(div().text_color(rgb(0xe07a7a)).child(error))
                            }),
                    ),
            )
    }
}

fn button(id: &'static str, label: &'static str, primary: bool) -> gpui::Stateful<gpui::Div> {
    let (background, hover) = if primary {
        (rgb(0x2d5a88), rgb(0x3f76ad))
    } else {
        (rgb(0x3a3f45), rgb(0x4a5058))
    };
    div()
        .id(id)
        // Lets tests find the button; compiles to nothing in release builds.
        .debug_selector(|| id.to_string())
        .px_3()
        .py_1()
        .rounded(px(6.))
        .bg(background)
        .hover(move |style| style.bg(hover))
        .child(label)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gpui::{Modifiers, TestAppContext, VisualTestContext};

    use super::*;

    /// Stands in for the plugin host: records what the prompt asked for.
    #[derive(Default)]
    struct FakeAccounts {
        known: Vec<String>,
        imported: Vec<(String, String)>,
        connected: Vec<String>,
        /// Make `import_account` fail with this message.
        import_error: Option<&'static str>,
    }

    impl Accounts for FakeAccounts {
        fn known_accounts(&mut self, _app: &str) -> anyhow::Result<Vec<String>> {
            Ok(self.known.clone())
        }

        fn import_account(
            &mut self,
            _app: &str,
            account: &str,
            private_key: &str,
        ) -> anyhow::Result<()> {
            if let Some(message) = self.import_error {
                anyhow::bail!(message);
            }
            self.imported
                .push((account.to_string(), private_key.to_string()));
            Ok(())
        }

        fn connect(&mut self, app: &str, account: &str) -> anyhow::Result<()> {
            self.connected.push(format!("{account}@{app}"));
            Ok(())
        }
    }

    struct Harness<'a> {
        fake: Arc<Mutex<FakeAccounts>>,
        prompt: Entity<LoginPrompt>,
        events: Rc<RefCell<Vec<LoginPromptEvent>>>,
        cx: &'a mut VisualTestContext,
    }

    /// Open the prompt and wait until it accepts sign-in actions.
    fn open(fake: FakeAccounts, cx: &mut TestAppContext) -> Harness<'_> {
        let harness = open_unarmed(fake, cx);
        harness.cx.executor().advance_clock(ARM_DELAY);
        harness.cx.run_until_parked();
        harness
    }

    /// Open the prompt as the user first sees it: before [`ARM_DELAY`] is up.
    fn open_unarmed(fake: FakeAccounts, cx: &mut TestAppContext) -> Harness<'_> {
        let fake = Arc::new(Mutex::new(fake));
        let accounts = fake.clone();
        let (prompt, cx) =
            cx.add_window_view(|_, cx| LoginPrompt::new(accounts, "tokens".into(), cx));
        let events = Rc::new(RefCell::new(Vec::new()));
        cx.update(|_, cx| {
            let events = events.clone();
            cx.subscribe(&prompt, move |_, event: &LoginPromptEvent, _| {
                events.borrow_mut().push(event.clone());
            })
            .detach();
        });
        cx.run_until_parked();
        Harness {
            fake,
            prompt,
            events,
            cx,
        }
    }

    impl Harness<'_> {
        fn click(&mut self, selector: &'static str) {
            let bounds = self
                .cx
                .debug_bounds(selector)
                .unwrap_or_else(|| panic!("no element {selector:?} on screen"));
            self.cx.simulate_click(bounds.center(), Modifiers::none());
            self.cx.run_until_parked();
        }

        fn is_shown(&mut self, selector: &'static str) -> bool {
            self.cx.debug_bounds(selector).is_some()
        }

        fn error(&mut self) -> Option<String> {
            self.prompt.read_with(self.cx, |prompt, _| {
                prompt.error.as_ref().map(|e| e.to_string())
            })
        }

        fn key_field_text(&mut self) -> String {
            self.prompt.read_with(self.cx, |prompt, cx| {
                prompt.private_key.read(cx).text().to_string()
            })
        }
    }

    #[gpui::test]
    fn a_click_that_lands_as_the_prompt_appears_does_not_sign_in(cx: &mut TestAppContext) {
        let fake = FakeAccounts {
            known: vec!["carol".into()],
            ..Default::default()
        };
        let mut harness = open_unarmed(fake, cx);

        // The account is on screen, but a click this early is ignored.
        harness.click("account-carol");
        assert!(harness.fake.lock().unwrap().connected.is_empty());
        assert!(harness.events.borrow().is_empty());

        // Still short of the delay.
        harness.cx.executor().advance_clock(ARM_DELAY / 2);
        harness.click("account-carol");
        assert!(harness.fake.lock().unwrap().connected.is_empty());

        // Once it has passed, the same click signs in.
        harness.cx.executor().advance_clock(ARM_DELAY);
        harness.cx.run_until_parked();
        harness.click("account-carol");
        assert_eq!(harness.fake.lock().unwrap().connected, ["carol@tokens"]);
        assert_eq!(
            *harness.events.borrow(),
            [LoginPromptEvent::Connected("carol".into())]
        );
    }

    #[gpui::test]
    fn the_form_cannot_be_submitted_before_the_prompt_arms(cx: &mut TestAppContext) {
        let mut harness = open_unarmed(FakeAccounts::default(), cx);

        // Typing is allowed straight away; committing is not.
        harness.click("account-field");
        harness.cx.simulate_input("alice");
        harness.cx.simulate_keystrokes("enter");
        harness.click("import");
        assert!(harness.fake.lock().unwrap().imported.is_empty());

        harness.cx.executor().advance_clock(ARM_DELAY);
        harness.cx.run_until_parked();
        harness.click("import");
        assert_eq!(
            harness.fake.lock().unwrap().imported,
            [("alice".to_string(), String::new())]
        );
    }

    #[gpui::test]
    fn cancelling_is_never_delayed(cx: &mut TestAppContext) {
        let mut harness = open_unarmed(FakeAccounts::default(), cx);
        harness.click("cancel");
        assert_eq!(*harness.events.borrow(), [LoginPromptEvent::Cancelled]);
    }

    #[gpui::test]
    fn a_new_device_goes_straight_to_the_import_form(cx: &mut TestAppContext) {
        let mut harness = open(FakeAccounts::default(), cx);
        assert!(harness.is_shown("account-field"));
        assert!(harness.is_shown("key-field"));
        // Nothing to go back to when the device knows no accounts.
        assert!(!harness.is_shown("back"));
    }

    #[gpui::test]
    fn typing_an_account_and_key_imports_then_signs_in(cx: &mut TestAppContext) {
        let mut harness = open(FakeAccounts::default(), cx);

        harness.click("account-field");
        harness.cx.simulate_input("carol");
        harness.click("key-field");
        harness.cx.simulate_input("c2VjcmV0");
        harness.click("import");

        let fake = harness.fake.lock().unwrap();
        assert_eq!(
            fake.imported,
            [("carol".to_string(), "c2VjcmV0".to_string())]
        );
        assert_eq!(fake.connected, ["carol@tokens"]);
        drop(fake);
        assert_eq!(
            *harness.events.borrow(),
            [LoginPromptEvent::Connected("carol".into())]
        );
        // The key is not left sitting in the field once it has been used.
        assert_eq!(harness.key_field_text(), "");
    }

    #[gpui::test]
    fn enter_in_a_field_submits_the_form(cx: &mut TestAppContext) {
        let mut harness = open(FakeAccounts::default(), cx);

        harness.click("account-field");
        harness.cx.simulate_input("alice");
        harness.cx.simulate_keystrokes("enter");

        assert_eq!(
            harness.fake.lock().unwrap().imported,
            [("alice".to_string(), String::new())]
        );
        assert_eq!(
            *harness.events.borrow(),
            [LoginPromptEvent::Connected("alice".into())]
        );
    }

    #[gpui::test]
    fn a_known_account_signs_in_with_one_click_and_no_import(cx: &mut TestAppContext) {
        let fake = FakeAccounts {
            known: vec!["alice".into(), "carol".into()],
            ..Default::default()
        };
        let mut harness = open(fake, cx);
        assert!(!harness.is_shown("account-field"));

        harness.click("account-carol");

        let fake = harness.fake.lock().unwrap();
        assert!(fake.imported.is_empty());
        assert_eq!(fake.connected, ["carol@tokens"]);
        drop(fake);
        assert_eq!(
            *harness.events.borrow(),
            [LoginPromptEvent::Connected("carol".into())]
        );
    }

    #[gpui::test]
    fn use_another_account_opens_the_form_and_back_returns(cx: &mut TestAppContext) {
        let fake = FakeAccounts {
            known: vec!["alice".into()],
            ..Default::default()
        };
        let mut harness = open(fake, cx);

        harness.click("use-another");
        assert!(harness.is_shown("account-field"));
        assert!(!harness.is_shown("account-alice"));

        harness.click("back");
        assert!(harness.is_shown("account-alice"));
        assert!(harness.events.borrow().is_empty());
    }

    #[gpui::test]
    fn a_rejected_key_shows_the_error_and_does_not_sign_in(cx: &mut TestAppContext) {
        let fake = FakeAccounts {
            import_error: Some("Key cannot authorize account: carol"),
            ..Default::default()
        };
        let mut harness = open(fake, cx);

        harness.click("account-field");
        harness.cx.simulate_input("carol");
        harness.click("import");

        assert!(harness.fake.lock().unwrap().connected.is_empty());
        assert!(harness.events.borrow().is_empty());
        assert_eq!(
            harness.error().as_deref(),
            Some("Key cannot authorize account: carol")
        );
        // Still on the form, so the user can correct the key and retry.
        assert!(harness.is_shown("import"));
    }

    #[gpui::test]
    fn an_empty_account_name_is_refused_without_calling_the_host(cx: &mut TestAppContext) {
        let mut harness = open(FakeAccounts::default(), cx);

        harness.click("import");

        let fake = harness.fake.lock().unwrap();
        assert!(fake.imported.is_empty() && fake.connected.is_empty());
        drop(fake);
        assert_eq!(harness.error().as_deref(), Some("Enter an account name."));
        assert!(harness.events.borrow().is_empty());
    }

    #[gpui::test]
    fn cancel_reports_cancelled_and_clears_the_key(cx: &mut TestAppContext) {
        let mut harness = open(FakeAccounts::default(), cx);

        harness.click("key-field");
        harness.cx.simulate_input("c2VjcmV0");
        harness.click("cancel");

        assert_eq!(*harness.events.borrow(), [LoginPromptEvent::Cancelled]);
        assert_eq!(harness.key_field_text(), "");
        assert!(harness.fake.lock().unwrap().connected.is_empty());
    }
}
