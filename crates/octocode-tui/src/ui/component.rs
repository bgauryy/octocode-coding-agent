//! The component and layer traits every UI package implements, and the draw context.
//!
//!
//! - A `Component` is a stateless renderer: it reads the store through `Ctx`, keeps its view state (scroll anchor,
//!   selection, list index) in `ViewState`, draws straight into the `Buffer`, and registers its clickable, hoverable
//!   and scrollable rectangles in `view.interact`.
//! - A `Layer` is an entry of the input stack (dialogs, pickers): it owns its view state, gets keys, pointer events
//!   and pastes first, and answers with `Consumed(actions)` or `Pass`.
//! - Animation has no global tick: after a draw, each visible component's `next_frame_in` is collected and the
//!   smallest is scheduled. With reduced motion animated components return `None`; without focus they slow (`glyphs::decor_every`).

use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::KeyEvent;
use ratatui::layout::Rect;

use crate::store::{Action, Store};
use crate::theme::Theme;

use super::ViewState;
use super::pointer::PointerEvent;

/// What a component draws with.
#[derive(Clone, Copy)]
pub struct Ctx<'a> {
    pub store: &'a Store,
    pub theme: &'a Theme,
    /// The draw's monotonic time; elapsed timers are computed from it.
    pub now: Instant,
    /// The draw's wall clock (ms since the epoch), for host timestamps (`startedAt`, `jobStartedAt`).
    pub wall_ms: f64,
    /// Host setting `reducedMotion`.
    pub reduced_motion: bool,
    /// Host setting `screenReader`.
    pub screen_reader: bool,
    /// Terminal focus.
    pub focused: bool,
}

impl<'a> Ctx<'a> {
    pub fn new(store: &'a Store, theme: &'a Theme, now: Instant, wall_ms: f64) -> Self {
        Self {
            store,
            theme,
            now,
            wall_ms,
            reduced_motion: store.session.meta.settings.reduced_motion,
            screen_reader: store.session.meta.settings.screen_reader,
            focused: store.app.focused,
        }
    }
}

/// A renderer.
pub trait Component {
    /// Rows this component wants at `width`.
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16;

    /// Draws into `area` of `buf`.
    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState);

    /// When this component next changes on its own (a spinner frame, a timer second); `None` when static.
    fn next_frame_in(&self, _ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        None
    }
}

/// What a layer did with an input.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum KeyOutcome {
    /// Handled; these actions go to `reduce` (possibly none: a view-state change).
    Consumed(Vec<Action>),
    /// Not handled; the next layer gets it.
    #[default]
    Pass,
}

impl KeyOutcome {
    pub fn consumed() -> Self {
        Self::Consumed(Vec::new())
    }

    pub fn action(action: Action) -> Self {
        Self::Consumed(vec![action])
    }
}

/// A key hint for the hint bar: least needed (`rank` low) drops first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hint {
    pub key: String,
    pub label: String,
    pub rank: u8,
}

/// An entry of the input stack.
pub trait Layer: Component {
    /// A key press (or repeat; or a release bound by a `release` chord).
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome;

    /// A pointer event whose target belongs to this layer (or any event while it is modal).
    fn handle_pointer(&mut self, _event: &PointerEvent, _store: &Store) -> KeyOutcome {
        KeyOutcome::Pass
    }

    /// A bracketed paste.
    fn handle_paste(&mut self, _text: &str, _store: &Store) -> KeyOutcome {
        KeyOutcome::Pass
    }

    /// Whether the layer blocks everything beneath it (input and pointer). Default: true.
    fn modal(&self) -> bool {
        true
    }

    /// Called after every reduce, so the layer can follow store changes (data arriving, a dialog being replaced).
    fn sync(&mut self, _store: &Store) {}

    /// Called by the loop after each draw and timer wake-up: a layer whose deadline passed answers itself (a
    /// confirmation's timeout answers No). `next_frame_in` asks for the wake-up.
    fn tick(&mut self, _now: Instant, _store: &Store) -> Vec<Action> {
        Vec::new()
    }

    /// Functional deadline when `tick` must fire (e.g. a dialog's auto-timeout), independent of terminal focus
    /// or visual animation cadence. The event loop wakes directly at this instant even while unfocused.
    fn next_deadline(&self, _store: &Store) -> Option<Instant> {
        None
    }
}
