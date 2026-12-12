//! The UI: `ViewState` (view-only state of every component), the root layout and the draw.
//!
//! Root layout, top to bottom, as Node mounts its chrome: the transcript (the banner is its first rows); the queue
//! list; the working row; widgets above the editor; the editor; the autocomplete list (its rows are reserved, so the
//! footer moves down as in Node); widgets below the editor; the footer. Dialogs and pickers (the layer stack) draw over
//! everything. After the components, two post-draw passes run: the hovered region's hover style, then a tooltip after
//! `TOOLTIP_DWELL`. The host's settings pick the pointer options for the hover pass on every draw, so a
//! `host.settings` frame (a screen reader turned on) takes effect without waiting for input.
//!
//! The UI reads the store and returns actions; it imports `text`, `protocol`, `theme`, `keymap` and `store`, never
//! `app` (outside tests). Data the reducer also needs is not here: the editor's buffer, history, kill ring, undo and
//! pastes are in `store/editor/`, the keymap in `keymap.rs`, text sanitizing in `text/sanitize.rs`. Input timing
//! (resize debounce, wheel-as-arrows) and the hover-tracking decision are in `app/`.

pub mod accessibility;
pub mod banner;
pub mod cells;
mod command_menu;
pub mod component;
pub mod design;
pub mod editor;
pub mod footer;
pub mod inline;
pub mod interact;
pub mod layers;
pub mod list_row;
pub mod markdown;
pub mod mermaid;
pub mod modals;
pub mod pointer;
pub mod popup;
pub mod queue;
pub mod rich;
pub mod transcript;
pub mod turn_end;
pub mod widgets;
pub mod working;

use std::sync::Arc;
use std::time::{Duration, Instant};

use ratatui::Frame;
use ratatui::buffer::Buffer;
use ratatui::layout::{Position, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::store::{Store, status::WidgetPlacement};
use crate::text::{WrapOptions, wrap_line};
use crate::theme::{Theme, Token};

pub use component::{Component, Ctx, Layer};
pub use interact::InteractionRegistry;
use interact::{Accepts, Region, Target};
pub use pointer::{PointerEvent, PointerState};

/// The cursor a component asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CursorRequest {
    pub position: Position,
}

/// View-only state, owned by the event loop, passed mutably to every draw.
#[derive(Default)]
pub struct ViewState {
    /// Clickable, hoverable, scrollable regions of the current frame.
    pub interact: InteractionRegistry,
    pub pointer: PointerState,
    /// Dialogs and pickers.
    pub layers: layers::LayerStack,
    pub transcript: transcript::TranscriptState,
    pub editor: editor::EditorState,
    pub popup: popup::PopupState,
    pub banner: banner::BannerState,
    pub footer: footer::FooterView,
    /// Image protocol and decoded-image cache.
    pub images: rich::image::ImageState,
    /// The hardware cursor the focused input asked for this frame.
    pub cursor: Option<CursorRequest>,
    /// When the last Ctrl+C on an empty editor happened (a second one within a second exits).
    pub last_ctrl_c: Option<Instant>,
    /// That Ctrl+C cleared a draft into history: the note says Up restores it.
    pub ctrl_c_cleared: bool,
    /// Regular mode: what is in the terminal's scrollback; `None` in fullscreen.
    pub inline: Option<inline::InlineView>,
    /// Cached SGR-parsed & wrapped widget rows, invalidated only when widgets, width, or muted theme style change.
    widget_cache: WidgetRowsCache,
    next_frame: Option<Duration>,
}

/// Cached wrapped widget rows for `AboveEditor` and `BelowEditor`.
#[derive(Default)]
struct WidgetRowsCache {
    key: Option<(u64, u16, Style)>,
    above: Arc<Vec<OwnedRow>>,
    below: Arc<Vec<OwnedRow>>,
    has_roster: bool,
}

impl WidgetRowsCache {
    fn rows(
        &mut self,
        store: &Store,
        theme: &Theme,
        width: u16,
    ) -> (Arc<Vec<OwnedRow>>, Arc<Vec<OwnedRow>>) {
        let key = (store.status.widgets.rev(), width, theme.style(Token::Muted));
        if self.key != Some(key) {
            self.above = Arc::new(widget_rows_owned(
                store,
                theme,
                WidgetPlacement::AboveEditor,
                width,
            ));
            self.below = Arc::new(widget_rows_owned(
                store,
                theme,
                WidgetPlacement::BelowEditor,
                width,
            ));
            self.has_roster = self.below.iter().any(is_roster_row);
            self.key = Some(key);
        }
        (Arc::clone(&self.above), Arc::clone(&self.below))
    }
}

impl ViewState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Asks for a frame `delay` from now (the smallest request of a draw wins).
    pub fn request_frame_in(&mut self, delay: Duration) {
        self.next_frame = Some(self.next_frame.map_or(delay, |current| current.min(delay)));
    }
}

/// What a draw reports to the loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DrawReport {
    /// When the next frame is due (animation, timers, tooltip dwell); `None` when the screen is static.
    pub next_frame_in: Option<Duration>,
    /// Hover changed under a resting pointer because regions moved: draw again now.
    pub rehovered: bool,
    /// Regular mode: the first row in use; the rows above it are empty and not part of the live area.
    pub top: u16,
}

/// Lines a lines widget shows (`MAX_WIDGET_LINES`); a longer one ends in `... (widget truncated)`.
const MAX_WIDGET_LINES: usize = 16;
const AGENTS_PANEL: &str = "octocode-agents";

/// One widget line as Node's `Text(line, 1, 0)` draws it: its SGR colours kept and every other control sequence
/// removed, tabs as three spaces, wrapped with one column of padding on each side (`fitHorizontalPadding`). A blank
/// line takes no row.
fn widget_text_rows(text: &str, base: Style, width: u16, compact: bool) -> Vec<Line<'static>> {
    let text = text.replace('\t', "   ");
    if text.trim().is_empty() {
        return Vec::new();
    }
    let lines = cells::bash::sgr_lines(&text, base)
        .map(|lines| {
            if lines.is_empty() {
                vec![Line::default()]
            } else {
                lines
            }
        })
        .unwrap_or_else(|| {
            vec![Line::from(Span::styled(
                crate::protocol::display::sanitize_terminal_text(&text),
                base,
            ))]
        });
    let padding = (width.saturating_sub(1) / 2).min(1);
    let content = width.saturating_sub(padding * 2).max(1);
    // The host already lays out the roster at the terminal width. A stale
    // width during a resize must not multiply one clickable row into dozens.
    if compact {
        let mut row = crate::text::truncate_line(&lines[0], usize::from(content));
        if padding > 0 {
            row.spans.insert(0, Span::raw(" "));
        }
        return vec![row];
    }
    let options = WrapOptions::indent(Span::raw(" ".repeat(usize::from(padding))));
    lines
        .iter()
        .flat_map(|line| wrap_line(line, content + padding, &options))
        .collect()
}

/// The rows of the lines widgets at `placement` (`setFeatureWidget`): each widget's first `MAX_WIDGET_LINES` lines in
/// the terminal's own colours, then a muted `... (widget truncated)` when it has more. The rows above the editor lead
/// with one blank row, with or without widgets (`renderWidgetContainer`'s spacer).
#[cfg(test)]
fn widget_rows(
    store: &Store,
    theme: &Theme,
    placement: WidgetPlacement,
    width: u16,
) -> Vec<Line<'static>> {
    widget_rows_owned(store, theme, placement, width)
        .into_iter()
        .map(|(line, _)| line)
        .collect()
}

/// A widget row and the widget line it draws (`(key, index)`; none for the spacer and the truncation note).
type OwnedRow = (Line<'static>, Option<(String, usize)>);

fn widget_rows_owned(
    store: &Store,
    theme: &Theme,
    placement: WidgetPlacement,
    width: u16,
) -> Vec<OwnedRow> {
    let mut rows: Vec<OwnedRow> = Vec::new();
    if placement == WidgetPlacement::AboveEditor {
        rows.push((Line::default(), None));
    }
    for (key, widget) in store.status.widgets.iter_keyed() {
        if widget.placement != placement {
            continue;
        }
        for (index, line) in widget.lines.iter().take(MAX_WIDGET_LINES).enumerate() {
            let owner = Some((key.to_string(), index));
            rows.extend(
                widget_text_rows(line, Style::default(), width, key == AGENTS_PANEL)
                    .into_iter()
                    .map(|row| (row, owner.clone())),
            );
        }
        if widget.lines.len() > MAX_WIDGET_LINES {
            rows.extend(
                widget_text_rows(
                    if key == AGENTS_PANEL {
                        "/agents for all agents"
                    } else {
                        "... (widget truncated)"
                    },
                    theme.style(Token::Muted),
                    width,
                    key == AGENTS_PANEL,
                )
                .into_iter()
                .map(|row| (row, None)),
            );
        }
    }
    rows
}

fn is_roster_row((_, owner): &OwnedRow) -> bool {
    owner.as_ref().is_some_and(|(key, _)| key == AGENTS_PANEL)
}

/// Draws widget rows and makes each row that shows a widget line clickable: a click reaches the widget's component
/// (the agents panel opens an agent's detail).
fn render_widget_rows(
    rows: &[OwnedRow],
    area: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
    theme: &Theme,
) {
    if area.is_empty() {
        return;
    }
    let clipped = rows.len() > usize::from(area.height);
    for (y, (line, owner)) in (area.top()..area.bottom()).zip(rows) {
        if clipped && y + 1 == area.bottom() {
            let hidden = &rows[usize::from(area.height) - 1..];
            let agents = hidden.iter().any(is_roster_row);
            let label = if agents {
                " /agents for all agents".to_string()
            } else {
                format!(
                    " {} +{} rows",
                    crate::theme::glyphs::set().ellipsis,
                    hidden.len()
                )
            };
            buf.set_stringn(
                area.x,
                y,
                label,
                usize::from(area.width),
                theme.style(Token::Muted),
            );
            break;
        }
        buf.set_line(area.x, y, line, area.width);
        if let Some((key, index)) = owner {
            view.interact.add(
                Region::new(
                    Rect::new(area.x, y, area.width, 1),
                    Target::WidgetLine {
                        key: key.clone(),
                        line: *index,
                    },
                )
                .accepts(Accepts::CLICK),
            );
        }
    }
}

/// Splits `area` into `(transcript, rest)` stacks, bottom-up.
fn take_bottom(area: &mut Rect, height: u16) -> Rect {
    let height = height.min(area.height.saturating_sub(1));
    let rect = Rect {
        x: area.x,
        y: area.y + area.height - height,
        width: area.width,
        height,
    };
    area.height -= height;
    rect
}

/// Draws the whole UI into `buf` (the testable core of `draw`).
/// Before a session exists: nothing but the host's dialogs, over a blank screen (`--pre-session`).
fn render_pre_session(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    area: Rect,
    buf: &mut Buffer,
) -> DrawReport {
    let layers = std::mem::take(&mut view.layers);
    for (index, (id, layer)) in layers.iter().enumerate() {
        let z = u16::try_from(index + 1)
            .unwrap_or(u16::MAX / 100)
            .saturating_mul(100);
        view.interact.set_z(z);
        if layer.modal() {
            view.interact.blocker(area, id);
        }
        layer.render(ctx, area, buf, view);
        if let Some(delay) = layer.next_frame_in(ctx, view) {
            view.request_frame_in(delay);
        }
    }
    view.layers = layers;
    DrawReport {
        next_frame_in: view.next_frame.take(),
        rehovered: false,
        top: area.y,
    }
}

pub fn render_root(
    store: &Store,
    theme: &Theme,
    view: &mut ViewState,
    area: Rect,
    buf: &mut Buffer,
    now: Instant,
    wall_ms: f64,
) -> DrawReport {
    let ctx = Ctx::new(store, theme, now, wall_ms);
    view.interact.clear();
    view.cursor = None;
    view.next_frame = None;
    view.pointer.options = pointer::PointerOptions::for_store(store);
    view.popup.sync(store);

    if store.app.pre_session {
        return render_pre_session(&ctx, view, area, buf);
    }

    let width = area.width;
    let footer = footer::Footer;
    let editor = editor::Editor;
    let working = working::WorkingRow;
    let queue = queue::QueueArea;

    let (above_owned, below_owned) = view.widget_cache.rows(store, theme, width);
    let (above_len, below_len) = (above_owned.len(), below_owned.len());

    let mut rest = area;
    let editor_rows = editor.desired_height(&ctx, width);
    let popup_rows = view.popup.height(store);
    let working_rows = working.desired_height(&ctx, width);
    let queue_rows = queue.desired_height(&ctx, width);
    // Keep the input reachable on short terminals even with a full roster and completion list.
    let footer_rows = footer
        .desired_height(&ctx, width)
        .min(rest.height.saturating_sub(editor_rows.min(3)));
    let footer_area = take_bottom(&mut rest, footer_rows);
    let budget = design::panel_budget(
        rest.height,
        editor_rows,
        popup_rows,
        working_rows,
        queue_rows,
    );
    let below_limit = if view.widget_cache.has_roster {
        budget.min(area.height / 3)
    } else {
        budget
    };
    let below_rows = u16::try_from(below_len)
        .unwrap_or(u16::MAX)
        .min(below_limit);
    let above_rows = u16::try_from(above_len)
        .unwrap_or(u16::MAX)
        .min(budget - below_rows);
    let below_area = take_bottom(&mut rest, below_rows);
    let popup_room = rest.height.saturating_sub(editor_rows);
    take_bottom(&mut rest, popup_rows.min(popup_room));
    let editor_area = take_bottom(&mut rest, editor_rows);
    let above_area = take_bottom(&mut rest, above_rows);
    let working_area = take_bottom(&mut rest, working_rows);
    let queue_area = take_bottom(&mut rest, queue_rows);
    // Regular mode: the live transcript takes only its own rows, right above the chrome.
    let main_area = if view.inline.is_some() {
        let body = if store.session.meta.settings.interaction.scrollbar == "always" && width > 1 {
            width - 1
        } else {
            width
        };
        let rows = inline::live_rows(&ctx, view, body).min(rest.height);
        Rect {
            y: rest.bottom() - rows,
            height: rows,
            ..rest
        }
    } else {
        rest
    };

    transcript::Transcript.render(&ctx, main_area, buf, view);
    render_widget_rows(&above_owned, above_area, buf, view, theme);
    queue.render(&ctx, queue_area, buf, view);
    working.render(&ctx, working_area, buf, view);
    editor.render(&ctx, editor_area, buf, view);
    render_widget_rows(&below_owned, below_area, buf, view, theme);
    footer.render(&ctx, footer_area, buf, view);

    view.interact.set_z(10);
    popup::Popup.render(&ctx, main_area, buf, view);

    let layers = std::mem::take(&mut view.layers);
    for (index, (id, layer)) in layers.iter().enumerate() {
        let z = u16::try_from(index + 1)
            .unwrap_or(u16::MAX / 100)
            .saturating_mul(100);
        view.interact.set_z(z);
        if layer.modal() {
            view.interact.blocker(area, id);
            // A modal owns the cursor; the editor's is dropped unless the layer sets its own.
            view.cursor = None;
        }
        layer.render(&ctx, area, buf, view);
        if let Some(delay) = layer.next_frame_in(&ctx, view) {
            view.request_frame_in(delay);
        }
    }
    view.layers = layers;

    for delay in [
        editor.next_frame_in(&ctx, view),
        banner::Banner.next_frame_in(&ctx, view),
        transcript::Transcript.next_frame_in(&ctx, view),
        working.next_frame_in(&ctx, view),
        footer.next_frame_in(&ctx, view),
    ]
    .into_iter()
    .flatten()
    {
        view.request_frame_in(delay);
    }

    pointer::paint_menu(&ctx, view, buf);
    let prev_scrollbar = matches!(view.pointer.hovered, Some(Target::Scrollbar { .. }));
    let rehovered_any = view.pointer.rehover(&view.interact, now);
    let next_scrollbar = matches!(view.pointer.hovered, Some(Target::Scrollbar { .. }));
    apply_hover_pass(view, buf, theme);
    tooltip_pass(&ctx, view, buf, now);
    // `apply_hover_pass` and `tooltip_pass` already painted the new hover state for this frame;
    // only the scrollbar paints its hover highlight earlier during `Transcript::render`.
    let rehovered = rehovered_any && (prev_scrollbar || next_scrollbar);

    // A dialog draws over the whole area, so all of it is in use.
    let top = if view.inline.is_some() && view.layers.iter().next().is_none() {
        main_area.y
    } else {
        area.y
    };
    DrawReport {
        next_frame_in: view.next_frame.take(),
        rehovered,
        top,
    }
}

fn apply_hover_pass(view: &ViewState, buf: &mut Buffer, theme: &Theme) {
    pointer::paint_hover(view, buf, theme);
}

fn tooltip_pass(ctx: &Ctx<'_>, view: &mut ViewState, buf: &mut Buffer, now: Instant) {
    pointer::paint_tooltip(ctx, view, buf, now);
}

/// Draws a frame: the root, then the cursor the focused input asked for.
pub fn draw(
    frame: &mut Frame<'_>,
    store: &Store,
    theme: &Theme,
    view: &mut ViewState,
    now: Instant,
    wall_ms: f64,
) -> DrawReport {
    let area = frame.area();
    let report = render_root(store, theme, view, area, frame.buffer_mut(), now, wall_ms);
    if let Some(cursor) = view.cursor
        && store.app.focused
    {
        frame.set_cursor_position(cursor.position);
    }
    report
}

#[cfg(test)]
mod tests;
