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
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Widget};

use crate::protocol::{HostSettings, OpenTarget};
use crate::store::{Action, EditorAction, Outgoing, Store, TranscriptAction};
use crate::text::wrap::wrap_text;
use crate::text::{str_width, truncate};
use crate::theme::{Theme, Token};

use super::ViewState;
use super::component::Ctx;
use super::interact::{
    Accepts, HoverPolicy, HoverStyle, InteractionRegistry, Region, Target, apply_hover,
};
use crate::keymap::{KeyContext, cmd};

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

/// One row of the context menu.
#[derive(Debug, Clone, PartialEq)]
pub struct MenuItem {
    pub label: String,
    /// A command whose bound key is shown right-aligned.
    pub command: Option<&'static str>,
    /// What choosing the row does.
    pub actions: Vec<Action>,
}

/// An open context menu.
#[derive(Debug, Clone, PartialEq)]
pub struct ContextMenu {
    pub anchor: Position,
    pub items: Vec<MenuItem>,
    pub selected: usize,
}

/// The rows a right click on `target` offers; empty when there is nothing useful (no menu opens).
pub fn menu_items(target: &Target, store: &Store) -> Vec<MenuItem> {
    let item = |label: &str, command: Option<&'static str>, actions: Vec<Action>| MenuItem {
        label: label.to_string(),
        command,
        actions,
    };
    match target {
        Target::Link { url } => vec![
            item(
                "Open link",
                None,
                vec![Action::Send(Outgoing::Open(OpenTarget::Url {
                    url: url.clone(),
                }))],
            ),
            item("Copy link", None, vec![Action::Copy(url.clone())]),
        ],
        Target::Path { path, line } => {
            let full = match line {
                Some(line) => format!("{path}:{line}"),
                None => path.clone(),
            };
            vec![
                item(
                    "Open file",
                    None,
                    vec![Action::Send(Outgoing::Open(OpenTarget::Path {
                        path: path.clone(),
                        line: *line,
                    }))],
                ),
                item("Copy path", None, vec![Action::Copy(full)]),
            ]
        }
        Target::Editor => {
            let mut rows = Vec::new();
            if !store.editor.is_empty() {
                rows.push(item(
                    "Clear prompt",
                    None,
                    vec![Action::Editor(EditorAction::Clear)],
                ));
            }
            rows.push(item(
                "Edit in external editor",
                Some(cmd::EDITOR_EXTERNAL),
                vec![Action::OpenExternalEditor],
            ));
            rows
        }
        Target::Transcript | Target::ToggleCell(_) | Target::ThinkingToggle(..) => vec![
            item(
                "Search transcript",
                Some(cmd::SEARCH),
                vec![Action::Transcript(TranscriptAction::OpenSearch)],
            ),
            item(
                "Copy last response",
                Some(cmd::MESSAGE_COPY),
                vec![Action::Send(Outgoing::command("/copy"))],
            ),
            item(
                "Expand or collapse tools",
                Some(cmd::TOOLS_EXPAND),
                vec![Action::Transcript(TranscriptAction::ToggleExpandAll)],
            ),
            item(
                "Show or hide thinking",
                Some(cmd::THINKING_TOGGLE),
                vec![Action::Transcript(TranscriptAction::ToggleThinking)],
            ),
        ],
        _ => Vec::new(),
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
                update.redraw = !update.events.is_empty() || update.stranded;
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
                // The release in the press cell clicks the pressed target (`mouse-gesture.ts`): content that moved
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
    pub fn menu_pointer(&mut self, event: &PointerEvent, store: &Store) -> Option<Vec<Action>> {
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
        let items = menu_items(target, store);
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

/// Paints the hovered target's hover style over every region it registered this frame (a card's toggle rows, both
/// halves of a wrapped link) when the hover policy lets it. Runs after the draw: hover never re-renders a component.
pub fn paint_hover(view: &ViewState, buf: &mut Buffer, theme: &Theme) {
    let Some(target) = view
        .pointer
        .hovered
        .as_ref()
        .filter(|target| view.pointer.hover_paints(target))
    else {
        return;
    };
    for region in view.interact.regions_for(target) {
        apply_hover(buf, region, theme);
    }
}

/// Draws the context menu above everything and registers its rows (call after the layers, before the hover pass).
pub fn paint_menu(ctx: &Ctx<'_>, view: &mut ViewState, buf: &mut Buffer) {
    let Some(menu) = view.pointer.menu.take() else {
        return;
    };
    draw_menu(ctx, &menu, view, buf);
    view.pointer.menu = Some(menu);
}

fn draw_menu(ctx: &Ctx<'_>, menu: &ContextMenu, view: &mut ViewState, buf: &mut Buffer) {
    let area = buf.area;
    if area.width < 6 || area.height < 3 || menu.items.is_empty() {
        return;
    }
    let keymap = &ctx.store.keymap;
    let shortcuts: Vec<String> = menu
        .items
        .iter()
        .map(|item| {
            item.command
                .map(|command| keymap.shortcut_text(command))
                .filter(|text| text != "unbound")
                .unwrap_or_default()
        })
        .collect();
    let label_width = menu
        .items
        .iter()
        .map(|item| str_width(&item.label))
        .max()
        .unwrap_or(0);
    let key_width = shortcuts
        .iter()
        .map(|text| str_width(text))
        .max()
        .unwrap_or(0);
    let inner = label_width + if key_width > 0 { key_width + 2 } else { 0 };
    let width = u16::try_from(inner + 4)
        .unwrap_or(area.width)
        .min(area.width);
    let rows = u16::try_from(menu.items.len())
        .unwrap_or(area.height)
        .min(area.height.saturating_sub(2));
    let height = rows + 2;
    let x = menu
        .anchor
        .x
        .min(area.right().saturating_sub(width))
        .max(area.x);
    let y = menu
        .anchor
        .y
        .min(area.bottom().saturating_sub(height))
        .max(area.y);
    let rect = Rect::new(x, y, width, height);

    view.interact.set_z(MENU_Z);
    view.interact.blocker(area, MENU_LAYER);
    Clear.render(rect, buf);
    Block::default()
        .borders(Borders::ALL)
        .border_style(ctx.theme.style(Token::Border))
        .render(rect, buf);
    let text = ctx.theme.style(Token::Text);
    let muted = ctx.theme.style(Token::Muted);
    let selected_bg = ctx.theme.style(Token::SelectedBg);
    let content_width = usize::from(width.saturating_sub(4));
    // Keep the selected row visible when the menu is taller than the screen.
    let first = menu
        .selected
        .saturating_sub(usize::from(rows).saturating_sub(1));
    for (row, index) in (first..menu.items.len())
        .take(usize::from(rows))
        .enumerate()
    {
        let item = &menu.items[index];
        let row_y = rect.y + 1 + u16::try_from(row).unwrap_or(0);
        let row_rect = Rect::new(rect.x + 1, row_y, width - 2, 1);
        // The key shows only beside a readable label; on a narrow screen the label keeps the row.
        let key = shortcuts[index].as_str();
        let key_width = str_width(key);
        let show_key = key_width > 0 && key_width + 2 + MENU_MIN_LABEL <= content_width;
        let (key, label_room) = if show_key {
            (key, content_width - key_width - 2)
        } else {
            ("", content_width)
        };
        let label = truncate(&item.label, label_room).into_owned();
        let pad = content_width
            .saturating_sub(str_width(&label))
            .saturating_sub(str_width(key));
        let is_selected = index == menu.selected;
        let base = if is_selected {
            text.patch(selected_bg).add_modifier(Modifier::BOLD)
        } else {
            text
        };
        let line = Line::from(vec![
            Span::styled(" ", base),
            Span::styled(label, base),
            Span::styled(" ".repeat(pad), base),
            Span::styled(key.to_string(), if is_selected { base } else { muted }),
            Span::styled(" ", base),
        ]);
        buf.set_line(row_rect.x, row_y, &line, row_rect.width);
        view.interact.add(
            Region::new(row_rect, Target::MenuItem(index))
                .hover(HoverStyle::Bg(Token::SelectedBg))
                .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER),
        );
    }
}

/// Draws the tooltip of the hovered region once the pointer rested on it for `TOOLTIP_DWELL`: wrapped to at most
/// `TOOLTIP_MAX_WIDTH`, above the pointer (below when there is no room), kept on screen. A press or wheel hides it;
/// it asks for the frame that shows it, and for none afterwards. Only with extras while hover paints,
/// never under a screen reader or while unfocused.
pub fn paint_tooltip(ctx: &Ctx<'_>, view: &mut ViewState, buf: &mut Buffer, now: Instant) {
    let pointer = &view.pointer;
    if pointer.tooltip_hidden
        || pointer.menu.is_some()
        || pointer.dragging
        || !crate::ui::accessibility::tooltip_allowed(ctx)
        || pointer.options.hover != HoverPolicy::All
    {
        return;
    }
    let (Some(target), Some(since), Some(position)) = (
        pointer.hovered.as_ref(),
        pointer.hover_since,
        pointer.position,
    ) else {
        return;
    };
    let Some(tooltip) = view
        .interact
        .by_target(target)
        .and_then(|region| region.tooltip.clone())
    else {
        return;
    };
    let dwell = now.saturating_duration_since(since);
    if dwell < TOOLTIP_DWELL {
        view.request_frame_in(TOOLTIP_DWELL - dwell);
        return;
    }
    let area = buf.area;
    if area.width < 3 || area.height == 0 {
        return;
    }
    let max_width = usize::from(TOOLTIP_MAX_WIDTH.min(area.width.saturating_sub(2)));
    let lines: Vec<String> = wrap_text(&tooltip, max_width)
        .into_iter()
        .take(usize::from(area.height))
        .collect();
    if lines.is_empty() {
        return;
    }
    let widest = lines.iter().map(|line| str_width(line)).max().unwrap_or(0);
    let width = u16::try_from(widest + 2)
        .unwrap_or(area.width)
        .min(area.width);
    let height = u16::try_from(lines.len()).unwrap_or(area.height);
    let x = position
        .x
        .min(area.right().saturating_sub(width))
        .max(area.x);
    let y = if position.y >= area.y + height {
        position.y - height
    } else {
        (position.y + 1).min(area.bottom().saturating_sub(height))
    };
    let style = ctx
        .theme
        .style(Token::SelectedBg)
        .patch(ctx.theme.style(Token::Text));
    for (row, line) in lines.iter().enumerate() {
        let pad = usize::from(width).saturating_sub(2 + str_width(line));
        let text = format!(" {line}{} ", " ".repeat(pad));
        buf.set_line(
            x,
            y + u16::try_from(row).unwrap_or(0),
            &Line::from(Span::styled(text, style)),
            width,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::interact::Region;

    fn mouse(kind: MouseEventKind, x: u16, y: u16) -> MouseEvent {
        MouseEvent {
            kind,
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        }
    }

    fn registry() -> InteractionRegistry {
        let mut registry = InteractionRegistry::default();
        registry.add(Region::scrollable(
            Rect::new(0, 0, 80, 20),
            Target::Transcript,
        ));
        registry.add(Region::new(Rect::new(0, 3, 40, 1), Target::JumpToBottom));
        registry
    }

    fn click(
        state: &mut PointerState,
        registry: &InteractionRegistry,
        at: Instant,
    ) -> Vec<PointerEvent> {
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            registry,
            at,
        );
        state
            .handle(
                &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
                registry,
                at,
            )
            .events
    }

    #[test]
    fn counts_double_and_triple_clicks_within_500ms() {
        let registry = registry();
        let mut state = PointerState::default();
        let start = Instant::now();
        let pos = Position { x: 5, y: 3 };
        assert_eq!(
            click(&mut state, &registry, start),
            vec![PointerEvent::Click {
                target: Target::JumpToBottom,
                pos
            }]
        );
        assert_eq!(
            click(&mut state, &registry, start + Duration::from_millis(200)),
            vec![PointerEvent::DoubleClick {
                target: Target::JumpToBottom,
                pos
            }]
        );
        assert_eq!(
            click(&mut state, &registry, start + Duration::from_millis(350)),
            vec![PointerEvent::TripleClick {
                target: Target::JumpToBottom,
                pos
            }]
        );
        // The cycle wraps: a fourth click in time is a single again.
        assert_eq!(
            click(&mut state, &registry, start + Duration::from_millis(600)),
            vec![PointerEvent::Click {
                target: Target::JumpToBottom,
                pos
            }]
        );
        // Too slow: a fresh single click.
        assert_eq!(
            click(&mut state, &registry, start + Duration::from_millis(1_200)),
            vec![PointerEvent::Click {
                target: Target::JumpToBottom,
                pos
            }]
        );
    }

    #[test]
    fn a_drag_starts_only_past_the_threshold() {
        let registry = registry();
        let mut state = PointerState::default();
        let now = Instant::now();
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 10, 10),
            &registry,
            now,
        );
        let same_cell = state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 10, 10),
            &registry,
            now,
        );
        assert!(same_cell.events.is_empty());
        assert!(!same_cell.redraw);
        let started = state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 12, 10),
            &registry,
            now,
        );
        assert!(matches!(
            started.events.as_slice(),
            [PointerEvent::DragStart {
                target: Target::Transcript,
                ..
            }]
        ));
        let moved = state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 13, 11),
            &registry,
            now,
        );
        assert!(matches!(
            moved.events.as_slice(),
            [PointerEvent::DragMove { .. }]
        ));
        let ended = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 13, 11),
            &registry,
            now,
        );
        assert!(matches!(
            ended.events.first(),
            Some(PointerEvent::DragEnd { .. })
        ));
        assert!(!state.is_dragging());
    }

    #[test]
    fn hover_enters_and_leaves_and_motion_inside_a_region_needs_no_frame() {
        let registry = registry();
        let mut state = PointerState::default();
        let now = Instant::now();
        let enter = state.handle(&mouse(MouseEventKind::Moved, 5, 3), &registry, now);
        assert_eq!(
            enter.events,
            vec![PointerEvent::Enter {
                target: Target::JumpToBottom
            }]
        );
        assert!(enter.redraw);
        let inside = state.handle(&mouse(MouseEventKind::Moved, 20, 3), &registry, now);
        assert!(inside.events.is_empty());
        assert!(!inside.redraw);
        // The transcript viewport does not accept hover: moving onto it leaves without entering anything.
        let leave = state.handle(&mouse(MouseEventKind::Moved, 5, 8), &registry, now);
        assert_eq!(
            leave.events,
            vec![PointerEvent::Leave {
                target: Target::JumpToBottom
            }]
        );
        let inert = state.handle(&mouse(MouseEventKind::Moved, 6, 9), &registry, now);
        assert!(!inert.redraw);
    }

    #[test]
    fn scroll_goes_to_the_scrollable_region_under_the_pointer() {
        let registry = registry();
        let mut state = PointerState::default();
        let update = state.handle(
            &mouse(MouseEventKind::ScrollDown, 5, 3),
            &registry,
            Instant::now(),
        );
        assert_eq!(
            update.events,
            vec![PointerEvent::Scroll {
                target: Some(Target::Transcript),
                pos: Position { x: 5, y: 3 },
                dx: 0,
                dy: 1
            }]
        );
        // Node drops the horizontal wheel: without extras nothing is reported.
        let sideways = state.handle(
            &mouse(MouseEventKind::ScrollLeft, 5, 3),
            &registry,
            Instant::now(),
        );
        assert!(sideways.events.is_empty());
        state.options.extras = true;
        let sideways = state.handle(
            &mouse(MouseEventKind::ScrollLeft, 5, 3),
            &registry,
            Instant::now(),
        );
        assert!(matches!(
            sideways.events.as_slice(),
            [PointerEvent::Scroll {
                target: Some(Target::Transcript),
                dx: -1,
                dy: 0,
                ..
            }]
        ));
    }

    #[test]
    fn the_wheel_outside_every_scroll_region_scrolls_the_transcript() {
        let mut registry = registry();
        // The editor below the transcript takes clicks, not the wheel.
        registry.add(Region::new(Rect::new(0, 21, 80, 2), Target::Editor));
        let mut state = PointerState::default();
        let now = Instant::now();
        for (x, y) in [(5, 22), (5, 30)] {
            let update = state.handle(&mouse(MouseEventKind::ScrollUp, x, y), &registry, now);
            assert_eq!(
                update.events,
                vec![PointerEvent::Scroll {
                    target: Some(Target::Transcript),
                    pos: Position { x, y },
                    dx: 0,
                    dy: -1
                }]
            );
        }
        // A modal's blocker absorbs it.
        registry.set_z(100);
        registry.blocker(Rect::new(0, 0, 80, 30), 4);
        let update = state.handle(&mouse(MouseEventKind::ScrollUp, 5, 22), &registry, now);
        assert!(matches!(
            update.events.as_slice(),
            [PointerEvent::Scroll {
                target: Some(Target::Blocker { layer: 4 }),
                ..
            }]
        ));
        // No transcript on screen (the banner shows): nothing to scroll.
        let mut bare = InteractionRegistry::default();
        bare.add(Region::new(Rect::new(0, 21, 80, 2), Target::Editor));
        let update = state.handle(&mouse(MouseEventKind::ScrollDown, 5, 22), &bare, now);
        assert!(matches!(
            update.events.as_slice(),
            [PointerEvent::Scroll { target: None, .. }]
        ));
    }

    #[test]
    fn a_release_in_the_press_cell_clicks_the_pressed_target_even_when_content_moved() {
        let mut state = PointerState::default();
        let now = Instant::now();
        let before = registry();
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &before,
            now,
        );
        // Streaming output moved the pill down a row before the release: the click still lands on it.
        let mut after = InteractionRegistry::default();
        after.add(Region::scrollable(
            Rect::new(0, 0, 80, 20),
            Target::Transcript,
        ));
        after.add(Region::new(Rect::new(0, 4, 40, 1), Target::JumpToBottom));
        after.add(Region::new(
            Rect::new(0, 3, 40, 1),
            Target::ToggleCell(crate::store::CellId::Tool("t".to_string())),
        ));
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
            &after,
            now,
        );
        assert_eq!(
            up.events,
            vec![PointerEvent::Click {
                target: Target::JumpToBottom,
                pos: Position { x: 5, y: 3 }
            }]
        );
        // A target that is no longer drawn gets nothing.
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &before,
            now,
        );
        let mut gone = InteractionRegistry::default();
        gone.add(Region::scrollable(
            Rect::new(0, 0, 80, 20),
            Target::Transcript,
        ));
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
            &gone,
            now,
        );
        assert!(up.events.is_empty(), "{:?}", up.events);
        // A release in another cell with no motion reported between is no click either.
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &before,
            now,
        );
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 6, 3),
            &before,
            now,
        );
        assert!(up.events.is_empty(), "{:?}", up.events);
    }

    #[test]
    fn a_lost_release_ends_the_gesture_on_motion_or_the_next_press() {
        let mut registry = registry();
        let bar = Target::Scrollbar {
            owner: crate::ui::interact::ScrollOwner::Transcript,
        };
        registry.add(
            Region::new(Rect::new(79, 0, 1, 20), bar.clone())
                .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
        );
        let mut state = PointerState::default();
        let now = Instant::now();
        // A selection drag on the transcript whose release never came: motion ends it without a DragEnd (no copy).
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 10, 10),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 14, 10),
            &registry,
            now,
        );
        assert!(state.is_dragging());
        let moved = state.handle(&mouse(MouseEventKind::Moved, 15, 10), &registry, now);
        assert!(moved.stranded);
        assert!(moved.redraw);
        assert!(
            moved
                .events
                .iter()
                .all(|event| !matches!(event, PointerEvent::DragEnd { .. }))
        );
        assert!(!state.is_dragging());
        // The late release clicks nothing.
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 15, 10),
            &registry,
            now,
        );
        assert!(up.events.is_empty());
        // A scrollbar drag cut short by a new press hears its end, then the new press starts fresh.
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 79, 2),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 79, 6),
            &registry,
            now,
        );
        let press = state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        assert!(press.stranded);
        assert!(matches!(
            press.events.as_slice(),
            [PointerEvent::DragEnd { target, .. }] if *target == bar
        ));
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        assert!(matches!(
            up.events.as_slice(),
            [PointerEvent::Click {
                target: Target::JumpToBottom,
                ..
            }]
        ));
    }

    #[test]
    fn right_and_middle_buttons_report_only_when_the_host_enables_them() {
        let mut registry = registry();
        // A link registered the usual way (click and hover): a right click still finds it.
        let link = Target::Link {
            url: "https://example.com".to_string(),
        };
        registry.add(Region::new(Rect::new(0, 5, 20, 1), link.clone()));
        let mut state = PointerState::default();
        let now = Instant::now();
        let right = mouse(MouseEventKind::Down(MouseButton::Right), 3, 5);
        let middle = mouse(MouseEventKind::Down(MouseButton::Middle), 3, 5);
        assert!(state.handle(&right, &registry, now).events.is_empty());
        assert!(state.handle(&middle, &registry, now).events.is_empty());
        state.options.context_menus = true;
        assert_eq!(
            state.handle(&right, &registry, now).events,
            vec![PointerEvent::RightClick {
                target: link.clone(),
                pos: Position { x: 3, y: 5 }
            }]
        );
        assert!(state.handle(&middle, &registry, now).events.is_empty());
        state.options.extras = true;
        assert_eq!(
            state.handle(&middle, &registry, now).events,
            vec![PointerEvent::MiddleClick {
                target: link,
                pos: Position { x: 3, y: 5 }
            }]
        );
        // Plain transcript text answers a right click too (the transcript menu).
        let on_text = mouse(MouseEventKind::Down(MouseButton::Right), 50, 10);
        assert!(matches!(
            state.handle(&on_text, &registry, now).events.as_slice(),
            [PointerEvent::RightClick {
                target: Target::Transcript,
                ..
            }]
        ));
    }

    #[test]
    fn options_follow_the_host_settings() {
        let mut settings = HostSettings::default();
        assert_eq!(
            PointerOptions::from_settings(&settings),
            PointerOptions {
                hover: HoverPolicy::Parity,
                context_menus: false,
                extras: false,
            },
            "without the host's `hover` only what Node paints"
        );
        settings.hover = true;
        assert_eq!(
            PointerOptions::from_settings(&settings).hover,
            HoverPolicy::All
        );
        settings.extras = true;
        let extras = PointerOptions::from_settings(&settings);
        assert!(extras.context_menus && extras.extras);
        settings.screen_reader = true;
        assert_eq!(
            PointerOptions::from_settings(&settings).hover,
            HoverPolicy::Off
        );
    }

    #[test]
    fn hover_paints_every_row_of_the_target_and_only_under_its_policy() {
        let theme = crate::theme::Theme::default();
        let mut view = ViewState::new();
        let card = Target::ToggleCell(crate::store::CellId::Tool("t".to_string()));
        for y in [1, 2] {
            view.interact.add(
                Region::new(Rect::new(0, y, 10, 1), card.clone()).hover(HoverStyle::Underline),
            );
        }
        view.pointer.handle(
            &mouse(MouseEventKind::Moved, 3, 1),
            &view.interact,
            Instant::now(),
        );
        let paint = |view: &ViewState| {
            let mut buf = Buffer::empty(Rect::new(0, 0, 12, 4));
            paint_hover(view, &mut buf, &theme);
            (0..4)
                .map(|y| buf[(0, y)].modifier.contains(Modifier::UNDERLINED))
                .collect::<Vec<_>>()
        };
        // Row hover (the host's `hover`): every row of the card lights up.
        view.pointer.options.hover = HoverPolicy::All;
        assert_eq!(paint(&view), vec![false, true, true, false]);
        // Parity (in a multiplexer): a card does not.
        view.pointer.options.hover = HoverPolicy::Parity;
        assert_eq!(paint(&view), vec![false, false, false, false]);
        view.pointer.options.hover = HoverPolicy::Off;
        assert_eq!(paint(&view), vec![false, false, false, false]);
    }

    /// Tooltips are new behaviour: the host's `extras` turns them on.
    fn store() -> Store {
        let mut store = Store::new();
        store.session.meta.settings.extras = true;
        store
    }

    #[test]
    fn a_click_on_another_cell_of_the_same_target_restarts_the_count() {
        let registry = registry();
        let mut state = PointerState::default();
        let start = Instant::now();
        click(&mut state, &registry, start);
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 9, 3),
            &registry,
            start,
        );
        let second = state
            .handle(
                &mouse(MouseEventKind::Up(MouseButton::Left), 9, 3),
                &registry,
                start + Duration::from_millis(100),
            )
            .events;
        assert!(matches!(second.as_slice(), [PointerEvent::Click { .. }]));
    }

    #[test]
    fn a_press_that_wandered_back_to_its_cell_still_clicks() {
        let registry = registry();
        let mut state = PointerState::default();
        let now = Instant::now();
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 8, 3),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        assert!(matches!(
            up.events.as_slice(),
            [PointerEvent::DragEnd { .. }, PointerEvent::Click { .. }, ..]
        ));
        // Released elsewhere: the drag ends and nothing clicks.
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 20, 3),
            &registry,
            now,
        );
        let away = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 20, 3),
            &registry,
            now,
        );
        assert!(
            away.events
                .iter()
                .all(|event| !matches!(event, PointerEvent::Click { .. }))
        );
    }

    #[test]
    fn a_drag_resets_the_click_history() {
        let registry = registry();
        let mut state = PointerState::default();
        let start = Instant::now();
        click(&mut state, &registry, start);
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
            &registry,
            start,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 9, 3),
            &registry,
            start,
        );
        state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 9, 3),
            &registry,
            start,
        );
        let again = click(&mut state, &registry, start + Duration::from_millis(100));
        assert!(matches!(again.as_slice(), [PointerEvent::Click { .. }]));
    }

    #[test]
    fn focus_loss_drops_press_hover_history_and_ends_a_scrollbar_drag() {
        let mut registry = InteractionRegistry::default();
        registry.add(
            Region::new(
                Rect::new(0, 0, 1, 10),
                Target::Scrollbar {
                    owner: crate::ui::interact::ScrollOwner::Transcript,
                },
            )
            .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
        );
        registry.add(Region::new(Rect::new(5, 0, 10, 1), Target::JumpToBottom));
        let mut state = PointerState::default();
        let now = Instant::now();
        state.handle(&mouse(MouseEventKind::Moved, 0, 2), &registry, now);
        state.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 0, 2),
            &registry,
            now,
        );
        state.handle(
            &mouse(MouseEventKind::Drag(MouseButton::Left), 0, 5),
            &registry,
            now,
        );
        assert!(state.is_dragging());
        let events = state.focus_lost();
        assert!(matches!(
            events.as_slice(),
            [
                PointerEvent::DragEnd {
                    target: Target::Scrollbar { .. },
                    ..
                },
                PointerEvent::Leave { .. }
            ]
        ));
        assert!(!state.is_dragging());
        assert!(state.hovered.is_none());
        // The release that follows the lost focus clicks nothing.
        let up = state.handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 0, 5),
            &registry,
            now,
        );
        assert!(up.events.is_empty());
        // A click history from before the loss does not count toward a double.
        let reg = self::registry();
        click(&mut state, &reg, now);
        state.focus_lost();
        let after = click(&mut state, &reg, now + Duration::from_millis(50));
        assert!(matches!(after.as_slice(), [PointerEvent::Click { .. }]));
    }

    #[test]
    fn mouse_modifiers_are_recorded() {
        let registry = registry();
        let mut state = PointerState::default();
        let event = MouseEvent {
            kind: MouseEventKind::ScrollDown,
            column: 1,
            row: 1,
            modifiers: KeyModifiers::ALT,
        };
        state.handle(&event, &registry, Instant::now());
        assert!(state.modifiers.contains(KeyModifiers::ALT));
    }

    #[test]
    fn hover_policy_decides_what_paints() {
        let mut state = PointerState::default();
        let card = Target::ToggleCell(crate::store::CellId::Tool("t".to_string()));
        let bar = Target::Scrollbar {
            owner: crate::ui::interact::ScrollOwner::Transcript,
        };
        // Row hover: the card and the scrollbar react.
        state.options.hover = HoverPolicy::All;
        assert!(state.hover_paints(&card) && state.hover_paints(&bar));
        // Parity (in a multiplexer): the scrollbar reacts, a card does not.
        state.options.hover = HoverPolicy::Parity;
        assert!(!state.hover_paints(&card));
        assert!(state.hover_paints(&bar));
    }

    fn tooltip_view(width: u16, tip: &str, at: Position) -> (ViewState, Instant) {
        let mut view = ViewState::new();
        // Tooltips are new behaviour: they show only with extras.
        view.pointer.options.hover = HoverPolicy::All;
        view.pointer.options.extras = true;
        view.interact.add(
            Region::new(Rect::new(0, 0, width, 6), Target::JumpToBottom).tooltip(tip.to_string()),
        );
        let now = Instant::now();
        view.pointer.handle(
            &mouse(MouseEventKind::Moved, at.x, at.y),
            &view.interact,
            now,
        );
        (view, now)
    }

    fn draw_tooltip(view: &mut ViewState, store: &Store, width: u16, at: Instant) -> Buffer {
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(store, &theme, at, 0.0);
        let mut buf = Buffer::empty(Rect::new(0, 0, width, 6));
        paint_tooltip(&ctx, view, &mut buf, at);
        buf
    }

    fn rows(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                (0..buf.area.width)
                    .map(|x| buf[(x, y)].symbol().to_string())
                    .collect::<String>()
                    .trim_end()
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn a_tooltip_waits_for_the_dwell_then_shows_wrapped_and_on_screen() {
        let store = store();
        let (mut view, start) = tooltip_view(
            30,
            "https://example.com/a/very/long/path 日本語",
            Position { x: 28, y: 3 },
        );
        // Too early: nothing drawn, a frame requested for the remainder.
        let early = draw_tooltip(&mut view, &store, 30, start + Duration::from_millis(100));
        assert!(rows(&early).iter().all(String::is_empty));
        assert!(view.next_frame.is_some());
        let shown = draw_tooltip(&mut view, &store, 30, start + TOOLTIP_DWELL);
        let text = rows(&shown);
        assert!(text.iter().any(|row| row.contains("example.com")));
        for (y, row) in text.iter().enumerate() {
            assert!(
                crate::text::str_width(row) <= 30,
                "row {y} exceeds the screen: {row:?}"
            );
        }
        // Above the pointer row, which is row 3.
        assert!(text[..3].iter().any(|row| !row.is_empty()));
        assert!(text[3..].iter().all(String::is_empty));
    }

    #[test]
    fn a_press_hides_the_tooltip_until_the_pointer_moves_to_another_region() {
        let store = store();
        let (mut view, start) = tooltip_view(30, "tip", Position { x: 2, y: 0 });
        let later = start + TOOLTIP_DWELL;
        let mut buf = draw_tooltip(&mut view, &store, 30, later);
        assert!(
            rows(&buf).iter().any(|row| row.contains("tip")),
            "{:?}",
            rows(&buf)
        );
        view.pointer.handle(
            &mouse(MouseEventKind::Down(MouseButton::Left), 2, 0),
            &view.interact,
            later,
        );
        buf = draw_tooltip(&mut view, &store, 30, later);
        assert!(rows(&buf).iter().all(String::is_empty));
        // Below the first row there is room only below: a tooltip on row 0 draws under the pointer.
        let (mut top, start) = tooltip_view(30, "tip", Position { x: 2, y: 0 });
        let buf = draw_tooltip(&mut top, &store, 30, start + TOOLTIP_DWELL);
        assert!(rows(&buf)[1].contains("tip"));
    }

    #[test]
    fn the_parity_policy_shows_no_tooltips() {
        let store = store();
        let (mut view, start) = tooltip_view(30, "tip", Position { x: 2, y: 2 });
        view.pointer.options.hover = HoverPolicy::Parity;
        let buf = draw_tooltip(&mut view, &store, 30, start + TOOLTIP_DWELL);
        assert!(rows(&buf).iter().all(String::is_empty));
    }

    fn menu_view(store: &Store, target: Target, at: Position) -> ViewState {
        let mut view = ViewState::new();
        view.pointer.options.context_menus = true;
        let event = PointerEvent::RightClick { target, pos: at };
        view.pointer.menu_pointer(&event, store);
        view
    }

    fn draw_menu(view: &mut ViewState, store: &Store, width: u16, height: u16) -> Buffer {
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let mut buf = Buffer::empty(Rect::new(0, 0, width, height));
        view.interact.clear();
        paint_menu(&ctx, view, &mut buf);
        buf
    }

    #[test]
    fn menus_are_off_until_the_host_enables_them() {
        let store = store();
        let mut view = ViewState::new();
        let event = PointerEvent::RightClick {
            target: Target::Link {
                url: "https://example.com".to_string(),
            },
            pos: Position { x: 3, y: 3 },
        };
        assert_eq!(view.pointer.menu_pointer(&event, &store), None);
        assert!(view.pointer.menu.is_none());
        view.pointer.options.context_menus = true;
        assert_eq!(view.pointer.menu_pointer(&event, &store), Some(Vec::new()));
        assert!(view.pointer.menu.is_some());
        // A target with nothing to offer opens nothing.
        view.pointer.menu = None;
        let nothing = PointerEvent::RightClick {
            target: Target::JumpToBottom,
            pos: Position { x: 1, y: 1 },
        };
        assert_eq!(view.pointer.menu_pointer(&nothing, &store), None);
    }

    #[test]
    fn a_link_menu_draws_in_bounds_and_its_rows_act() {
        let store = store();
        let url = "https://example.com/日本語".to_string();
        for width in [20u16, 40, 100] {
            let mut view = menu_view(
                &store,
                Target::Link { url: url.clone() },
                Position { x: width - 2, y: 4 },
            );
            let buf = draw_menu(&mut view, &store, width, 8);
            let text = rows(&buf);
            assert!(text.iter().any(|row| row.contains("Open link")), "{text:?}");
            assert!(text.iter().any(|row| row.contains("Copy link")));
            for row in &text {
                assert!(crate::text::str_width(row) <= usize::from(width));
            }
        }
        let mut view = menu_view(
            &store,
            Target::Link { url: url.clone() },
            Position { x: 2, y: 2 },
        );
        let buf = draw_menu(&mut view, &store, 60, 10);
        let row = view
            .interact
            .by_target(&Target::MenuItem(1))
            .map(|region| region.rect);
        assert!(row.is_some());
        let at = row.map_or(Position::default(), |rect| Position {
            x: rect.x,
            y: rect.y,
        });
        let _ = buf;
        // The blocker swallows a click elsewhere and closes the menu.
        let outside = view.pointer.menu_pointer(
            &PointerEvent::Click {
                target: Target::Blocker { layer: MENU_LAYER },
                pos: Position { x: 50, y: 9 },
            },
            &store,
        );
        assert_eq!(outside, Some(Vec::new()));
        assert!(view.pointer.menu.is_none());
        // A click on a row runs it and closes.
        let mut view = menu_view(
            &store,
            Target::Link { url: url.clone() },
            Position { x: 2, y: 2 },
        );
        draw_menu(&mut view, &store, 60, 10);
        let actions = view.pointer.menu_pointer(
            &PointerEvent::Click {
                target: Target::MenuItem(1),
                pos: at,
            },
            &store,
        );
        assert_eq!(actions, Some(vec![Action::Copy(url)]));
        assert!(view.pointer.menu.is_none());
    }

    #[test]
    fn a_narrow_menu_drops_its_keys_before_cutting_one() {
        let store = store();
        let keys = ["ctrl+shift+f", "ctrl+x", "ctrl+o", "ctrl+t"];
        for width in [14u16, 24, 60] {
            let mut view = menu_view(&store, Target::Transcript, Position { x: 0, y: 0 });
            let buf = draw_menu(&mut view, &store, width, 8);
            let text = rows(&buf);
            assert!(text.iter().any(|row| row.contains("Se")), "{text:?}");
            for row in &text {
                assert!(crate::text::str_width(row) <= usize::from(width), "{row:?}");
                let inner = row.trim_end().trim_end_matches('│').trim_end();
                if row.contains("ctrl") {
                    assert!(
                        keys.iter().any(|key| inner.ends_with(key)),
                        "a cut key at width {width}: {row:?}"
                    );
                }
            }
            let shown = text.iter().filter(|row| row.contains("ctrl")).count();
            match width {
                14 => assert_eq!(shown, 0, "{text:?}"),
                _ => assert_eq!(shown, 4, "{text:?}"),
            }
        }
    }

    #[test]
    fn menu_keys_move_confirm_and_cancel() {
        let store = store();
        let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
        let press = |code: KeyCode| KeyEvent::new(code, KeyModifiers::NONE);
        assert_eq!(
            view.pointer.menu_key(&press(KeyCode::Down), &store),
            Some(Vec::new())
        );
        assert_eq!(
            view.pointer.menu.as_ref().map(|menu| menu.selected),
            Some(1)
        );
        view.pointer.menu_key(&press(KeyCode::End), &store);
        let last = view.pointer.menu.as_ref().map(|menu| menu.items.len() - 1);
        assert_eq!(view.pointer.menu.as_ref().map(|menu| menu.selected), last);
        view.pointer.menu_key(&press(KeyCode::Home), &store);
        let confirmed = view.pointer.menu_key(&press(KeyCode::Enter), &store);
        assert_eq!(
            confirmed,
            Some(vec![Action::Transcript(TranscriptAction::OpenSearch)])
        );
        assert!(view.pointer.menu.is_none());
        assert_eq!(view.pointer.menu_key(&press(KeyCode::Enter), &store), None);
        // Escape closes and swallows the key; other keys are absorbed while open.
        let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
        assert_eq!(
            view.pointer.menu_key(&press(KeyCode::Char('x')), &store),
            Some(Vec::new())
        );
        assert!(view.pointer.menu.is_some());
        assert_eq!(
            view.pointer.menu_key(&press(KeyCode::Esc), &store),
            Some(Vec::new())
        );
        assert!(view.pointer.menu.is_none());
    }

    #[test]
    fn the_menu_registers_a_blocker_over_the_screen_and_rows_above_it() {
        let store = store();
        let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
        draw_menu(&mut view, &store, 60, 12);
        let below = view
            .interact
            .find(Position { x: 59, y: 11 }, Accepts::CLICK);
        assert!(matches!(
            below.map(|region| &region.target),
            Some(Target::Blocker { layer }) if *layer == MENU_LAYER
        ));
        let row = view
            .interact
            .by_target(&Target::MenuItem(0))
            .map(|r| r.rect);
        let Some(row) = row else {
            return;
        };
        let hit = view.interact.find(
            Position {
                x: row.x + 1,
                y: row.y,
            },
            Accepts::CLICK,
        );
        assert_eq!(hit.map(|region| &region.target), Some(&Target::MenuItem(0)));
    }
}
