//! The interface between the shell (host) and an app view (guest component).
//!
//! Both ends compile against this crate. The two root interfaces are the whole
//! contract: the shell installs a [`ShellHost`] root, the view installs an
//! [`AppView`] root, and neither can reach anything of the other's that is not
//! a method here.
//!
//! What is deliberately absent matters as much as what is present: there is no
//! key, signing, or raw-network method. A view can ask the shell to call a
//! plugin function on its behalf; whether that ends in a signed transaction is
//! decided and carried out entirely on the host side.

use embedded_gpui::surface::SurfaceApi;
use embedded_gpui::{Ref, data, interface};

/// What a view is told about the session it is running in. Read-only.
#[data]
pub struct SessionInfo {
    /// The chain the shell is configured for.
    pub chain_id: String,
    /// The account whose view this is. Every plugin call the view makes is
    /// attributed to this account by the host; the view cannot change it.
    pub app: String,
    /// The connected user account, if any.
    pub user: Option<String>,
}

/// A call to a function exported by a psibase plugin.
#[data]
pub struct PluginCall {
    pub service: String,
    pub plugin: String,
    pub interface: String,
    pub function: String,
    /// The arguments as a JSON array, in declaration order.
    pub params: String,
}

/// The shell's root object: everything a view can reach on the host.
#[interface]
pub trait ShellHost {
    fn session(&mut self, cx: &mut gpui::Context<Self>) -> SessionInfo;

    /// Call a plugin function with this view's app as the sender. Resolves with
    /// the function's result encoded as JSON.
    async fn call_plugin(&mut self, call: PluginCall, cx: &mut gpui::Context<Self>) -> String;

    /// Read from this app's key-value storage. The host scopes the key by chain
    /// id and app account; the view only ever sees its own keys.
    fn storage_get(&mut self, key: String, cx: &mut gpui::Context<Self>) -> Option<String>;

    fn storage_set(&mut self, key: String, value: String, cx: &mut gpui::Context<Self>);
}

/// The view's root object: everything the shell can reach in the view.
#[interface]
pub trait AppView {
    /// Draw the app on the given host surface.
    fn mount(&mut self, surface: Ref<SurfaceApi>, cx: &mut gpui::Context<Self>);

    /// The session changed, e.g. the user connected an account or logged out.
    /// Anything the view shows that depends on the user is now stale.
    fn session_changed(&mut self, session: SessionInfo, cx: &mut gpui::Context<Self>);
}
