//! A minimal single-line text field.
//!
//! Adapted from the `InputLine` in embedded_gpui's example plugin (Apache-2.0).
//! Text is appended and deleted at the end only; there is no cursor movement,
//! selection or IME composition.

use std::ops::Range;

use gpui::{
    App, Bounds, Context, ElementInputHandler, EntityInputHandler, EventEmitter, FocusHandle,
    KeyDownEvent, MouseButton, Pixels, SharedString, UTF16Selection, Window, canvas, div,
    prelude::*, px, rgb,
};

/// How many placeholder dots a masked field shows at most, so the length of a
/// long secret is not readable off the screen.
const MAX_MASK_DOTS: usize = 24;

pub struct TextField {
    focus_handle: FocusHandle,
    placeholder: SharedString,
    text: String,
    masked: bool,
    /// Clicking into the field selects everything in it, as an address bar
    /// does, so that typing replaces what was there.
    select_on_click: bool,
    /// The whole text is selected: the next edit replaces it.
    all_selected: bool,
}

pub enum TextFieldEvent {
    /// Enter was pressed in the field.
    Submit,
}

impl EventEmitter<TextFieldEvent> for TextField {}

impl TextField {
    pub fn new(placeholder: impl Into<SharedString>, cx: &mut Context<Self>) -> Self {
        Self {
            focus_handle: cx.focus_handle(),
            placeholder: placeholder.into(),
            text: String::new(),
            masked: false,
            select_on_click: false,
            all_selected: false,
        }
    }

    /// Select the whole text when the field is clicked, so that typing
    /// replaces it. For fields that show a value the user will usually want
    /// to replace rather than extend.
    pub fn select_on_click(mut self) -> Self {
        self.select_on_click = true;
        self
    }

    /// Show dots instead of the text, for secrets.
    pub fn masked(mut self) -> Self {
        self.masked = true;
        self
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn set_text(&mut self, text: impl Into<String>, cx: &mut Context<Self>) {
        self.text = text.into();
        self.all_selected = false;
        cx.notify();
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(&self.focus_handle, cx);
    }

    fn insert(&mut self, text: &str, cx: &mut Context<Self>) {
        if std::mem::take(&mut self.all_selected) {
            self.text.clear();
        }
        // One line only: pasted text may span several.
        self.text
            .extend(text.chars().filter(|c| *c != '\n' && *c != '\r'));
        cx.notify();
    }

    fn delete_backward(&mut self, cx: &mut Context<Self>) {
        if std::mem::take(&mut self.all_selected) {
            self.text.clear();
        } else {
            self.text.pop();
        }
        cx.notify();
    }

    fn shown(&self, focused: bool) -> String {
        let mut shown = if self.masked {
            "\u{2022}".repeat(self.text.chars().count().min(MAX_MASK_DOTS))
        } else {
            self.text.clone()
        };
        // No caret while everything is selected: the highlight shows where
        // typing will go.
        if focused && !self.all_selected {
            shown.push('\u{258f}');
        }
        shown
    }
}

impl EntityInputHandler for TextField {
    fn text_for_range(
        &mut self,
        _range: Range<usize>,
        _adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        None
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let end = self.text.encode_utf16().count();
        Some(UTF16Selection {
            range: end..end,
            reversed: false,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        None
    }

    fn unmark_text(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {}

    fn replace_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.insert(text, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        new_text: &str,
        _new_selected_range: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.insert(new_text, cx);
    }

    fn bounds_for_range(
        &mut self,
        _range_utf16: Range<usize>,
        _element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        None
    }

    fn character_index_for_point(
        &mut self,
        _point: gpui::Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

impl Render for TextField {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let focused = self.focus_handle.is_focused(window);
        let entity = cx.entity();
        let focus_handle = self.focus_handle.clone();
        // A selection only means something while the field has the keyboard.
        if !focused {
            self.all_selected = false;
        }
        let show_placeholder = self.text.is_empty() && !focused;
        let highlighted = self.all_selected;
        let shown: SharedString = if show_placeholder {
            self.placeholder.clone()
        } else {
            self.shown(focused).into()
        };
        div()
            .id(("text-field", cx.entity_id()))
            .track_focus(&self.focus_handle)
            .relative()
            .w_full()
            .h(px(30.))
            .px(px(8.))
            .flex()
            .items_center()
            .overflow_hidden()
            .rounded(px(6.))
            .bg(rgb(0x14171b))
            .border_1()
            .border_color(if focused {
                rgb(0x69a2d6)
            } else {
                rgb(0x454b54)
            })
            .text_size(px(13.))
            .text_color(if show_placeholder {
                rgb(0x6f7883)
            } else {
                rgb(0xe6ebf2)
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    window.focus(&this.focus_handle, cx);
                    this.all_selected = this.select_on_click && !this.text.is_empty();
                    cx.notify();
                }),
            )
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _window, cx| {
                let keystroke = &event.keystroke;
                let shortcut = keystroke.modifiers.control || keystroke.modifiers.platform;
                match keystroke.key.as_str() {
                    "backspace" => this.delete_backward(cx),
                    "enter" => cx.emit(TextFieldEvent::Submit),
                    "v" if shortcut => {
                        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                            this.insert(&text, cx);
                        }
                    }
                    _ => {}
                }
            }))
            .child(
                div()
                    .when(highlighted, |text| text.bg(rgb(0x2d5a88)))
                    .child(shown),
            )
            .child(
                // Registers the input handler each paint while focused, which is what
                // routes printable keys into `replace_text_in_range`.
                canvas(
                    |_bounds, _window, _cx| (),
                    move |bounds: Bounds<Pixels>, _prepaint, window: &mut Window, cx: &mut App| {
                        window.handle_input(
                            &focus_handle,
                            ElementInputHandler::new(bounds, entity.clone()),
                            cx,
                        );
                    },
                )
                .absolute()
                .inset_0(),
            )
    }
}
