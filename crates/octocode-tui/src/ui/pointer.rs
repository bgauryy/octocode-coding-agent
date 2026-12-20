//! The pointer state machine: raw mouse events in, semantic `PointerEvent`s out (Enter/Leave, Click, DoubleClick,
//! TripleClick, RightClick, MiddleClick, DragStart/DragMove/DragEnd, Scroll routed to the scrollable region under
//! the pointer). It also reports whether the frame must be redrawn: only when the hovered region changes or a drag
//! moves, so motion inside one region or over inert cells costs no draw.
//!
//! Click counting follows `mouse-gesture.ts`: the release in the press cell clicks the
//! pressed target (500 ms, same target and cell, 1-2-3-1; a press that wandered and came back still clicks; a drag or
//! focus loss resets the count); motion with no button, or a new press, ends a press whose release was lost. The
//! wheel goes to the topmost scrollable region (a modal's blocker absorbs it), else to the transcript, the primary
//! scroll view. Also here: the hover pass and policy, the tooltip pass (top layer after `TOOLTIP_DWELL`) and the opt-in
//! context menu (a right click, drawn as a small list layer above everything). The resize debounce and the
//! wheel-as-arrows burst detector are in `app/timing.rs`. Row and card hover is on by default except inside a
//! multiplexer and under a screen reader; Node has no tooltips, menus, middle click or horizontal wheel, so they come only with the host's `extras`
//! (`PointerOptions::from_settings`).

use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use ratatui::layout::{Position, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Widget};

use crate::protocol::HostSettings;
use crate::store::{Action, Store};
use crate::text::wrap::wrap_text;
use crate::text::{str_width, truncate};
use crate::theme::{Theme, Token};

use super::ViewState;
use super::component::Ctx;
#[cfg(test)]
use super::interact::HoverStyle;
use super::interact::{Accepts, HoverPolicy, InteractionRegistry, Region, Target, apply_hover};
use crate::keymap::{KeyContext, cmd};

mod menu;
mod paint;
pub use menu::*;
pub use paint::*;
/// Two clicks on the same cell of the same target within this time count as a double (three as a triple); a fourth
/// starts over (`DOUBLE_CLICK_INTERVAL_MS`).
pub const MULTI_CLICK: Duration = Duration::from_millis(500);
/// A press turns into a drag once the pointer moves this many cells (Chebyshev distance).
pub const DRAG_THRESHOLD: u16 = 1;
/// A region's tooltip shows after the pointer rests on it this long.
pub const TOOLTIP_DWELL: Duration = Duration::from_millis(500);
/// The widest a tooltip grows.
pub const TOOLTIP_MAX_WIDTH: u16 = 60;
/// The layer id of the context menu's blocker.
pub const MENU_LAYER: u64 = u64::MAX;
/// The z of the context menu (above every layer: layers sit at 100, 200, ...).
const MENU_Z: u16 = 9_000;
/// A menu row shows its key only when this much of the label still fits beside it.
const MENU_MIN_LABEL: usize = 6;
/// What a right or middle press may land on: anything that reacts to the pointer, not hover-only regions.
const PRESSABLE: Accepts = Accepts::CLICK
    .union(Accepts::DOUBLE)
    .union(Accepts::RIGHT)
    .union(Accepts::DRAG)
    .union(Accepts::SCROLL);

/// A semantic pointer event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PointerEvent {
    Enter {
        target: Target,
    },
    Leave {
        target: Target,
    },
    Click {
        target: Target,
        pos: Position,
    },
    DoubleClick {
        target: Target,
        pos: Position,
    },
    TripleClick {
        target: Target,
        pos: Position,
    },
    RightClick {
        target: Target,
        pos: Position,
    },
    MiddleClick {
        target: Target,
        pos: Position,
    },
    DragStart {
        target: Target,
        origin: Position,
        pos: Position,
    },
    DragMove {
        target: Target,
        origin: Position,
        pos: Position,
    },
    DragEnd {
        target: Target,
        origin: Position,
        pos: Position,
    },
    /// Wheel: `dy` > 0 scrolls down (toward newer content), `dx` > 0 right. `target` is the topmost region under the
    /// pointer that accepts scrolling.
    Scroll {
        target: Option<Target>,
        pos: Position,
        dx: i16,
        dy: i16,
    },
}

impl PointerEvent {
    /// The target the event is about.
    pub fn target(&self) -> Option<&Target> {
        match self {
            Self::Enter { target }
            | Self::Leave { target }
            | Self::Click { target, .. }
            | Self::DoubleClick { target, .. }
            | Self::TripleClick { target, .. }
            | Self::RightClick { target, .. }
            | Self::MiddleClick { target, .. }
            | Self::DragStart { target, .. }
            | Self::DragMove { target, .. }
            | Self::DragEnd { target, .. } => Some(target),
            Self::Scroll { target, .. } => target.as_ref(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Press {
    target: Option<Target>,
    origin: Position,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LastClick {
    at: Instant,
    target: Target,
    pos: Position,
    count: u8,
}

/// What one raw event produced.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PointerUpdate {
    pub events: Vec<PointerEvent>,
    /// The frame must be redrawn (hover changed, or a drag moved).
    pub redraw: bool,
    /// A drag whose release never arrived was dropped: owners end it without finishing it (no selection copy).
    pub stranded: bool,
}

/// Which optional pointer behaviours are on. The host owns the settings; the client never reads them itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PointerOptions {
    /// What paints on hover.
    pub hover: HoverPolicy,
    /// A right click opens a context menu (with `extras`).
    pub context_menus: bool,
    /// `extras` (`rustTuiExtras`): tooltips, middle clicks and the horizontal wheel reach components.
    pub extras: bool,
}

impl PointerOptions {
    /// The options the host's settings ask for: row hover with `hover` (the host turns it off inside a multiplexer
    /// and under a screen reader), nothing under a screen reader; menus, tooltips, middle click and the horizontal
    /// wheel only with `extras`.
    pub fn from_settings(settings: &HostSettings) -> Self {
        Self {
            hover: HoverPolicy::for_settings(settings.screen_reader, settings.hover),
            context_menus: settings.extras,
            extras: settings.extras,
        }
    }

    /// The options for `store`'s host settings.
    pub fn for_store(store: &Store) -> Self {
        Self::from_settings(&store.session.meta.settings)
    }
}

/// Pointer state, kept in `ViewState`.
#[derive(Debug, Clone)]
pub struct PointerState {
    pub position: Option<Position>,
    /// The hovered region's target.
    pub hovered: Option<Target>,
    /// When the pointer entered the hovered region (tooltip dwell).
    pub hover_since: Option<Instant>,
    /// The modifiers of the latest mouse event (Alt multiplies the wheel by five, Shift extends a selection).
    pub modifiers: KeyModifiers,
    pub options: PointerOptions,
    /// The open context menu.
    pub menu: Option<ContextMenu>,
    press: Option<Press>,
    dragging: bool,
    last_click: Option<LastClick>,
    /// A press, drag or wheel hides the tooltip until the hover target changes.
    tooltip_hidden: bool,
}

impl Default for PointerState {
    fn default() -> Self {
        Self {
            position: None,
            hovered: None,
            hover_since: None,
            modifiers: KeyModifiers::NONE,
            options: PointerOptions::default(),
            menu: None,
            press: None,
            dragging: false,
            last_click: None,
            tooltip_hidden: false,
        }
    }
}

impl PointerState {
    #[cfg(test)]
    pub fn is_dragging(&self) -> bool {
        self.dragging
    }

    /// Whether hovering `target` paints its hover style under the current policy.
    pub fn hover_paints(&self, target: &Target) -> bool {
        self.options.hover.paints(target)
    }

    /// Ends a press whose release never arrived (motion with no button held, or a new press): a scrollbar drag hears
    /// its DragEnd, any other drag is only dropped (`stranded`: nothing is finished or copied), as in
    /// `endStrandedPress`.
    fn end_stranded_press(&mut self, pos: Position, update: &mut PointerUpdate) {
        let Some(press) = self.press.take() else {
            return;
        };
        if !std::mem::take(&mut self.dragging) {
            return;
        }
        update.stranded = true;
        if let Some(target @ Target::Scrollbar { .. }) = press.target {
            update.events.push(PointerEvent::DragEnd {
                target,
                origin: press.origin,
                pos,
            });
        }
    }

    /// Updates hover for `position`; returns Enter/Leave events.
    fn hover_at(
        &mut self,
        position: Position,
        registry: &InteractionRegistry,
        now: Instant,
    ) -> Vec<PointerEvent> {
        let next = registry
            .find(position, Accepts::HOVER)
            .map(|region| region.target.clone());
        if next == self.hovered {
            return Vec::new();
        }
        let mut events = Vec::new();
        if let Some(previous) = self.hovered.take() {
            events.push(PointerEvent::Leave { target: previous });
        }
        if let Some(target) = next.clone() {
            events.push(PointerEvent::Enter { target });
        }
        self.hovered = next;
        self.hover_since = self.hovered.as_ref().map(|_| now);
        self.tooltip_hidden = false;
        events
    }

    /// Clears hover (focus lost, capture off). Returns the Leave event, if any.
    pub fn clear_hover(&mut self) -> Option<PointerEvent> {
        self.hover_since = None;
        self.hovered
            .take()
            .map(|target| PointerEvent::Leave { target })
    }

    /// Focus left the terminal: drops the press, the drag, hover, the click history and the menu
    /// (`pointer-input.ts:50-73`). Returns what owners must hear: a Leave for the hovered region and a DragEnd for a
    /// scrollbar drag in flight (no selection copy happens: a drag cut short copies nothing).
    pub fn focus_lost(&mut self) -> Vec<PointerEvent> {
        let mut events = Vec::new();
        if self.dragging
            && let Some(press) = self.press.take()
            && let Some(target @ Target::Scrollbar { .. }) = press.target
        {
            let pos = self.position.unwrap_or(press.origin);
            events.push(PointerEvent::DragEnd {
                target,
                origin: press.origin,
                pos,
            });
        }
        self.press = None;
        self.dragging = false;
        self.last_click = None;
        self.menu = None;
        self.tooltip_hidden = false;
        events.extend(self.clear_hover());
        events
    }

    /// Re-resolves hover after a draw moved regions under a resting pointer. Returns whether it changed.
    pub fn rehover(&mut self, registry: &InteractionRegistry, now: Instant) -> bool {
        match self.position {
            Some(position) if !self.dragging => !self.hover_at(position, registry, now).is_empty(),
            _ => false,
        }
    }

    /// The click count for a release on `target` at `pos` (1, 2, 3, then 1 again), and the history update.
    fn register_click(&mut self, target: &Target, pos: Position, now: Instant) -> u8 {
        let count =
            match &self.last_click {
                Some(last)
                    if last.target == *target
                        && last.pos == pos
                        && now.saturating_duration_since(last.at) <= MULTI_CLICK =>
                {
                    if last.count >= 3 { 1 } else { last.count + 1 }
                }
                _ => 1,
            };
        self.last_click = Some(LastClick {
            at: now,
            target: target.clone(),
            pos,
            count,
        });
        count
    }

    fn click_event(target: Target, pos: Position, count: u8) -> PointerEvent {
        match count {
            1 => PointerEvent::Click { target, pos },
            2 => PointerEvent::DoubleClick { target, pos },
            _ => PointerEvent::TripleClick { target, pos },
        }
    }

    /// Turns one raw mouse event into semantic events.
    pub fn handle(
        &mut self,
        event: &MouseEvent,
        registry: &InteractionRegistry,
        now: Instant,
    ) -> PointerUpdate {
        let prev_pos = self.position;
        let pos = Position {
            x: event.column,
            y: event.row,
        };
        self.position = Some(pos);
        self.modifiers = event.modifiers;
        let mut update = PointerUpdate::default();
        match event.kind {
            MouseEventKind::Moved => {
                // Motion with no button held: the release of an earlier press never arrived, so its gesture is over.
                self.end_stranded_press(pos, &mut update);
                update.events.extend(self.hover_at(pos, registry, now));
                let edge_crossed = registry
                    .by_target(&Target::Transcript)
                    .map(|r| r.rect)
                    .is_some_and(|rect| {
                        let col = rect.right().saturating_sub(1);
                        let was_on = prev_pos
                            .is_some_and(|p| p.x == col && p.y >= rect.y && p.y < rect.bottom());
                        let now_on = pos.x == col && pos.y >= rect.y && pos.y < rect.bottom();
                        was_on != now_on
                    });
                update.redraw = !update.events.is_empty() || update.stranded || edge_crossed;
            }
            MouseEventKind::Down(MouseButton::Left) => {
                self.end_stranded_press(pos, &mut update);
                let target = registry
                    .find(pos, Accepts::CLICK | Accepts::DOUBLE | Accepts::DRAG)
                    .map(|region| region.target.clone());
                self.press = Some(Press {
                    target,
                    origin: pos,
                });
                self.tooltip_hidden = true;
                update.redraw = self.hovered.is_some() || update.stranded;
            }
            MouseEventKind::Down(button) => {
                self.tooltip_hidden = true;
                update.redraw = self.hovered.is_some();
                // Node ignores the right and middle buttons: a right click opens the opt-in menu, a middle click
                // reaches components only with extras.
                let enabled = if button == MouseButton::Right {
                    self.options.context_menus
                } else {
                    self.options.extras
                };
                if enabled
                    && let Some(target) = registry
                        .find(pos, PRESSABLE)
                        .map(|region| region.target.clone())
                {
                    update.events.push(if button == MouseButton::Right {
                        PointerEvent::RightClick { target, pos }
                    } else {
                        PointerEvent::MiddleClick { target, pos }
                    });
                }
            }
            MouseEventKind::Drag(MouseButton::Left) => {
                let Some(press) = self.press.clone() else {
                    return update;
                };
                let Some(target) = press.target else {
                    return update;
                };
                let moved = press
                    .origin
                    .x
                    .abs_diff(pos.x)
                    .max(press.origin.y.abs_diff(pos.y));
                if !self.dragging && moved >= DRAG_THRESHOLD {
                    self.dragging = true;
                    self.last_click = None;
                    update.events.push(PointerEvent::DragStart {
                        target,
                        origin: press.origin,
                        pos,
                    });
                    update.redraw = true;
                } else if self.dragging {
                    update.events.push(PointerEvent::DragMove {
                        target,
                        origin: press.origin,
                        pos,
                    });
                    update.redraw = true;
                }
            }
            MouseEventKind::Drag(_) => {}
            MouseEventKind::Up(MouseButton::Left) => {
                let Some(press) = self.press.take() else {
                    return update;
                };
                let dragged = std::mem::take(&mut self.dragging);
                if dragged {
                    if let Some(target) = press.target.clone() {
                        update.events.push(PointerEvent::DragEnd {
                            target,
                            origin: press.origin,
                            pos,
                        });
                    }
                    update.redraw = true;
                }
                // The release in the press cell clicks the pressed target: content that moved
                // under a resting pointer does not retarget it, a press that wandered and came back still clicks,
                // and a target no longer drawn gets nothing.
                match press.target {
                    Some(target)
                        if pos == press.origin && registry.by_target(&target).is_some() =>
                    {
                        let count = self.register_click(&target, pos, now);
                        update.events.push(Self::click_event(target, pos, count));
                    }
                    _ if pos != press.origin => self.last_click = None,
                    _ => {}
                }
                if dragged {
                    update.events.extend(self.hover_at(pos, registry, now));
                }
            }
            MouseEventKind::Up(_) => {}
            MouseEventKind::ScrollUp
            | MouseEventKind::ScrollDown
            | MouseEventKind::ScrollLeft
            | MouseEventKind::ScrollRight => {
                let (dx, dy) = match event.kind {
                    MouseEventKind::ScrollUp => (0, -1),
                    MouseEventKind::ScrollDown => (0, 1),
                    MouseEventKind::ScrollLeft => (-1, 0),
                    _ => (1, 0),
                };
                self.tooltip_hidden = true;
                // Node drops the horizontal wheel; it reaches components only with extras.
                if dx != 0 && !self.options.extras {
                    update.redraw = self.hovered.is_some();
                    return update;
                }
                // The topmost region that scrolls (a modal's blocker absorbs the wheel), else the transcript, the
                // primary scroll view (`routeWheel`): the wheel over the editor or the footer scrolls it.
                let target = registry
                    .find(pos, Accepts::SCROLL)
                    .map(|region| region.target.clone())
                    .or_else(|| {
                        registry
                            .by_target(&Target::Transcript)
                            .map(|_| Target::Transcript)
                    });
                update.events.push(PointerEvent::Scroll {
                    target,
                    pos,
                    dx,
                    dy,
                });
            }
        }
        update
    }

    // -----------------------------------------------------------------------------------------------------------
    // Context menu
    // -----------------------------------------------------------------------------------------------------------

    /// Pointer events while a menu is open (all of them: the menu's blocker covers the screen), and the right click
    /// that opens one. `None` leaves the event to the usual routes.
    #[cfg(test)]
    pub fn menu_pointer(&mut self, event: &PointerEvent, store: &Store) -> Option<Vec<Action>> {
        self.menu_pointer_with_selection(event, store, None)
    }

    /// Like [`Self::menu_pointer`], offering `"Copy selection"` when `selection` is active.
    pub fn menu_pointer_with_selection(
        &mut self,
        event: &PointerEvent,
        store: &Store,
        selection: Option<String>,
    ) -> Option<Vec<Action>> {
        if let Some(menu) = self.menu.as_mut() {
            return Some(match event {
                PointerEvent::Enter {
                    target: Target::MenuItem(index),
                } => {
                    menu.selected = (*index).min(menu.items.len().saturating_sub(1));
                    Vec::new()
                }
                PointerEvent::Click {
                    target: Target::MenuItem(index),
                    ..
                }
                | PointerEvent::DoubleClick {
                    target: Target::MenuItem(index),
                    ..
                }
                | PointerEvent::TripleClick {
                    target: Target::MenuItem(index),
                    ..
                } => {
                    let actions = menu
                        .items
                        .get(*index)
                        .map(|item| item.actions.clone())
                        .unwrap_or_default();
                    self.menu = None;
                    actions
                }
                // Anything else outside the rows closes it and goes no further.
                PointerEvent::Click { .. }
                | PointerEvent::DoubleClick { .. }
                | PointerEvent::TripleClick { .. }
                | PointerEvent::RightClick { .. }
                | PointerEvent::MiddleClick { .. }
                | PointerEvent::DragStart { .. } => {
                    self.menu = None;
                    Vec::new()
                }
                _ => Vec::new(),
            });
        }
        let PointerEvent::RightClick { target, pos } = event else {
            return None;
        };
        if !self.options.context_menus {
            return None;
        }
        let items = menu::menu_items_with_selection(target, store, selection);
        if items.is_empty() {
            return None;
        }
        self.menu = Some(ContextMenu {
            anchor: *pos,
            items,
            selected: 0,
        });
        self.tooltip_hidden = true;
        Some(Vec::new())
    }

    /// Keys while a menu is open: it is modal. `None` when no menu is open.
    pub fn menu_key(&mut self, key: &KeyEvent, store: &Store) -> Option<Vec<Action>> {
        let menu = self.menu.as_mut()?;
        if key.kind == KeyEventKind::Release {
            return Some(Vec::new());
        }
        let last = menu.items.len().saturating_sub(1);
        match store.keymap.command(KeyContext::List, key) {
            Some(cmd::SELECT_UP) => menu.selected = menu.selected.saturating_sub(1),
            Some(cmd::SELECT_DOWN) => menu.selected = (menu.selected + 1).min(last),
            Some(cmd::SELECT_HOME) | Some(cmd::SELECT_PAGE_UP) => menu.selected = 0,
            Some(cmd::SELECT_END) | Some(cmd::SELECT_PAGE_DOWN) => menu.selected = last,
            Some(cmd::SELECT_CONFIRM) => {
                let actions = menu
                    .items
                    .get(menu.selected)
                    .map(|item| item.actions.clone())
                    .unwrap_or_default();
                self.menu = None;
                return Some(actions);
            }
            Some(cmd::SELECT_CANCEL) => self.menu = None,
            _ if key.code == KeyCode::Esc => self.menu = None,
            _ => {}
        }
        Some(Vec::new())
    }

    /// Closes the menu (mouse capture released, focus lost).
    pub fn close_menu(&mut self) {
        self.menu = None;
    }
}

#[cfg(test)]
mod tests;
