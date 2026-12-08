//! Widgets used on both sides of the host/view boundary. They are plain GPUI,
//! so the same code runs natively in the shell and as wasm in a view.

mod text_field;

pub use text_field::{TextField, TextFieldEvent};
