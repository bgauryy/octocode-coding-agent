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
mod next_steps;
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
    next_steps: next_steps::View,
    /// What the transcript drew folded this frame.
    pub folds: editor::Folds,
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
    /// Active overlay rects drawn on the current frame (modals, popup, search box, context menu, tooltip), used to
    /// suppress occluded Sixel/iTerm2 rasters without pixel bleed.
    pub overlay_rects: Vec<Rect>,
    /// Cached SGR-parsed & wrapped widget rows, invalidated only when widgets, width, or muted theme style change.
    widget_cache: WidgetRowsCache,
    next_frame: Option<Duration>,
}

type WidgetCacheKey = (
    u64,
    u64,
    u64,
    u64,
    u64,
    u16,
    crate::theme::ColorMode,
    bool,
    bool,
);

/// Cached wrapped widget rows for `AboveEditor` and `BelowEditor`.
#[derive(Default)]
struct WidgetRowsCache {
    key: Option<WidgetCacheKey>,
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
        wall_ms: f64,
    ) -> (Arc<Vec<OwnedRow>>, Arc<Vec<OwnedRow>>) {
        let key = (
            store.status.widgets.rev(),
            store.status.structured_widgets_rev,
            widgets::status::tick_key(store, wall_ms),
            store.app.theme_rev,
            store.app.colors_rev,
            width,
            theme.mode,
            crate::theme::glyphs::set().is_ascii(),
            store.session.meta.settings.reduced_motion,
        );
        if self.key != Some(key) {
            self.above = Arc::new(widget_rows_owned(
                store,
                theme,
                WidgetPlacement::AboveEditor,
                width,
                wall_ms,
            ));
            self.below = Arc::new(widget_rows_owned(
                store,
                theme,
                WidgetPlacement::BelowEditor,
                width,
                wall_ms,
            ));
            self.has_roster =
                store.status.agents_widget.is_some() || self.below.iter().any(is_roster_row);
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
fn widget_text_rows(
    text: &str,
    base: Style,
    mode: crate::theme::ColorMode,
    width: u16,
    compact: bool,
) -> Vec<Line<'static>> {
    let text = text.replace('\t', "   ");
    if text.trim().is_empty() {
        return Vec::new();
    }
    let lines = cells::bash::sgr_lines_in(&text, base, mode)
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
    widget_rows_owned(store, theme, placement, width, 0.0)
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
    wall_ms: f64,
) -> Vec<OwnedRow> {
    let mut rows: Vec<OwnedRow> = Vec::new();
    for (key, widget) in store.status.widgets.iter_keyed() {
        if widget.placement != placement {
            continue;
        }
        for (index, line) in widget.lines.iter().take(MAX_WIDGET_LINES).enumerate() {
            let owner = Some((key.to_string(), index));
            rows.extend(
                widget_text_rows(
                    line,
                    Style::default(),
                    theme.mode,
                    width,
                    key == AGENTS_PANEL,
                )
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
                    theme.mode,
                    width,
                    key == AGENTS_PANEL,
                )
                .into_iter()
                .map(|row| (row, None)),
            );
        }
    }
    widgets::status::append_rows(store, theme, placement, width, wall_ms, &mut rows);
    if placement == WidgetPlacement::AboveEditor && !rows.is_empty() {
        rows.insert(0, (Line::default(), None));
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

/// The transcript needs more rows than this for the blank row under it to show: on a shorter screen that row is content.
const GAP_MIN_MAIN: u16 = 8;

/// A plan folds to its one line before it, with the rows around it, leaves the transcript fewer rows than this.
const PLAN_MIN_MAIN: u16 = 4;

/// Takes up to `height` rows from the bottom of `area`, keeping at least `keep` rows at the top.
fn take_bottom_keeping(area: &mut Rect, height: u16, keep: u16) -> Rect {
    let height = height.min(area.height.saturating_sub(keep));
    let rect = Rect {
        x: area.x,
        y: area.y + area.height - height,
        width: area.width,
        height,
    };
    area.height -= height;
    rect
}

/// Computes the bounding rect of cells modified in `buf` compared to `before` (falling back to `fallback` when
/// `modal` is true and no cell differed).
fn changed_bounds(before: &Buffer, after: &Buffer, modal: bool, fallback: Rect) -> Option<Rect> {
    let area = after.area;
    let mut min_x = u16::MAX;
    let mut min_y = u16::MAX;
    let mut max_x = 0u16;
    let mut max_y = 0u16;
    let mut found = false;
    for y in area.top()..area.bottom() {
        for x in area.left()..area.right() {
            if before.cell((x, y)) != after.cell((x, y)) {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
                found = true;
            }
        }
    }
    if found {
        Some(Rect {
            x: min_x,
            y: min_y,
            width: max_x - min_x + 1,
            height: max_y - min_y + 1,
        })
    } else if modal {
        Some(fallback)
    } else {
        None
    }
}

/// Shared tail of `render_root` and `render_pre_session`: paints the context menu, re-hovers under the pointer
/// (syncing `menu.selected` when hover lands on a `MenuItem`), applies hover highlights, and paints tooltips.
fn finish_pointer_passes(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    buf: &mut Buffer,
    theme: &Theme,
    now: Instant,
) -> bool {
    pointer::paint_menu(ctx, view, buf);
    let prev_scrollbar = matches!(view.pointer.hovered, Some(Target::Scrollbar { .. }));
    let rehovered_any = view.pointer.rehover(&view.interact, now);
    let next_scrollbar = matches!(view.pointer.hovered, Some(Target::Scrollbar { .. }));
    if rehovered_any
        && let Some(Target::MenuItem(index)) = view.pointer.hovered
        && let Some(menu) = view.pointer.menu.as_mut()
        && index < menu.items.len()
        && menu.selected != index
    {
        menu.selected = index;
        pointer::paint_menu(ctx, view, buf);
    }
    apply_hover_pass(view, buf, theme);
    tooltip_pass(ctx, view, buf, now);
    rehovered_any && (prev_scrollbar || next_scrollbar)
}

/// Draws the whole UI into `buf` (the testable core of `draw`).
/// Before a session exists: nothing but the host's dialogs, over a blank screen (`--pre-session`).
fn render_pre_session(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    area: Rect,
    buf: &mut Buffer,
) -> DrawReport {
    view.overlay_rects.clear();
    let track_overlays = view.images.needs_overlay_tracking();
    let layers = std::mem::take(&mut view.layers);
    let top_modal = layers
        .iter()
        .enumerate()
        .filter_map(|(i, (_, layer))| layer.modal().then_some(i))
        .last();
    for (index, (id, layer)) in layers.iter().enumerate() {
        if layer.modal() && Some(index) != top_modal {
            continue;
        }
        let z = u16::try_from(index + 1)
            .unwrap_or(u16::MAX / 100)
            .saturating_mul(100);
        view.interact.set_z(z);
        if layer.modal() {
            design::dim_area(buf, area);
            view.interact.blocker(area, id);
            view.cursor = None;
        }
        let before = track_overlays.then(|| buf.clone());
        layer.render(ctx, area, buf, view);
        if let Some(before) = before
            && let Some(rect) = changed_bounds(&before, buf, layer.modal(), area)
        {
            view.overlay_rects.push(rect);
        }
        if let Some(delay) = layer.next_frame_in(ctx, view) {
            view.request_frame_in(delay);
        }
    }
    view.layers = layers;
    let rehovered = finish_pointer_passes(ctx, view, buf, ctx.theme, ctx.now);
    DrawReport {
        next_frame_in: view.next_frame.take(),
        rehovered,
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

    view.overlay_rects.clear();
    view.images.begin_frame();
    let width = area.width;
    let footer = footer::Footer;
    let editor = editor::Editor;
    let working = working::WorkingRow;
    let queue = queue::QueueArea;

    let (above_owned, below_owned) = view.widget_cache.rows(store, theme, width, wall_ms);
    let (above_len, below_len) = (above_owned.len(), below_owned.len());

    let mut rest = area;
    // Short-terminal priority order:
    // 1) Reserve 1 top row for `main_area` when `area.height >= 4`.
    // 2) Guarantee `editor_rows >= 3` whenever `area.height >= 3`.
    // 3) Allocate `footer_rows`, `working_rows`, `queue_rows`, `popup_rows`, and widget panels from remaining budget.
    let min_main = u16::from(area.height >= 4);
    let editor_rows = editor
        .desired_height(&ctx, width)
        .min(area.height.saturating_sub(min_main))
        .max(area.height.min(3));
    let mut avail = area
        .height
        .saturating_sub(min_main)
        .saturating_sub(editor_rows);
    let queue_want = queue.desired_height(&ctx, width);
    let has_roster = view.widget_cache.has_roster;
    let below_for = |avail: u16| {
        let limit = if has_roster {
            avail.min(area.height / 3)
        } else {
            avail
        };
        u16::try_from(below_len).unwrap_or(u16::MAX).min(limit)
    };
    // A popup is left out: it is brief, and a plan that folded and opened with it would jump.
    let working_for = |avail: u16| {
        let others = queue_want
            .saturating_add(below_for(avail))
            .saturating_add(u16::try_from(above_len).unwrap_or(u16::MAX));
        let plan_room = (avail + min_main).saturating_sub(others.saturating_add(PLAN_MIN_MAIN));
        working.fitted_height(&ctx, width, avail, plan_room)
    };
    // The footer's counts give way only to rows that all fit, so a short terminal never hides both.
    let below_room = avail
        .saturating_sub(2 + working_for(avail.saturating_sub(2)) + queue_want)
        .min(area.height / 3);
    let listed = footer::rows::Listed {
        work: working::agent_rows_show(&ctx) && below_len <= usize::from(below_room),
        plan: working::plan_shows(&ctx),
    };
    let footer_rows =
        footer::Footer::prepare(&ctx, width, area.height, listed, &mut view.footer).min(avail);
    avail = avail.saturating_sub(footer_rows);
    let working_rows = working_for(avail);
    avail = avail.saturating_sub(working_rows);
    let queue_rows = queue_want.min(avail);
    avail = avail.saturating_sub(queue_rows);
    // A popup that does not fit below the editor but fits above it flips there (`Popup::render_in`): it then takes
    // no rows below, so none stand blank between the editor and the footer.
    let popup_need = view.popup.height(store);
    let room_above_unreserved = area
        .height
        .saturating_sub(footer_rows + editor_rows + below_for(avail));
    let flips_above = popup_need > avail && room_above_unreserved > avail;
    let popup_rows = if flips_above {
        0
    } else {
        popup_need.min(avail)
    };
    avail = avail.saturating_sub(popup_rows);
    let below_rows = below_for(avail);
    let above_rows = u16::try_from(above_len)
        .unwrap_or(u16::MAX)
        .min(avail.saturating_sub(below_rows));

    let suggestions = next_steps::rows(
        &ctx,
        view,
        width,
        avail.saturating_sub(above_rows + below_rows),
    );
    let footer_area = take_bottom_keeping(&mut rest, footer_rows, min_main);
    let below_area = take_bottom_keeping(&mut rest, below_rows, min_main);
    let popup_area = take_bottom_keeping(&mut rest, popup_rows, min_main);
    let editor_area = take_bottom_keeping(&mut rest, editor_rows, min_main);
    let suggestions_area = take_bottom_keeping(
        &mut rest,
        u16::try_from(suggestions.len()).unwrap_or(0),
        min_main,
    );
    let above_area = take_bottom_keeping(&mut rest, above_rows, min_main);
    let working_area = take_bottom_keeping(&mut rest, working_rows, min_main);
    let queue_area = take_bottom_keeping(&mut rest, queue_rows, min_main);
    // One blank row parts the transcript from the chrome; rows of widgets on top of the chrome lead with their own.
    let widgets_lead = above_rows > 0 && working_rows == 0 && queue_rows == 0;
    if !widgets_lead && rest.height > GAP_MIN_MAIN {
        take_bottom_keeping(&mut rest, 1, min_main);
    }
    // Regular mode: the live transcript takes only its own rows, right above the chrome.
    let main_area = if view.inline.is_some() {
        let body = inline::content_width(
            width,
            store.session.meta.settings.interaction.scrollbar == "always",
            true,
        );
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
    view.folds = editor::Folds::shown(&ctx, main_area, buf);
    if view.transcript.search.open
        && let Some(region) = view.interact.regions().iter().rev().find(|r| {
            matches!(
                r.target,
                Target::Custom {
                    owner: "transcript",
                    id: 2,
                }
            )
        })
    {
        view.overlay_rects.push(region.rect);
    }
    render_widget_rows(&above_owned, above_area, buf, view, theme);
    if queue_area.height == 1 {
        let total = store.status.queue_view.total();
        if total > 0 && !store.overlay.is_open(&crate::store::OverlayKind::QueueList) {
            let key = store
                .keymap
                .shortcut_text(crate::keymap::cmd::MESSAGE_DEQUEUE);
            let key = if key == "unbound" {
                crate::theme::glyphs::set().arrow_up.to_string()
            } else {
                key
            };
            let label = format!(
                " {} ({key})",
                crate::text::plural(total as u64, "queued message")
            );
            buf.set_stringn(
                queue_area.x,
                queue_area.y,
                &label,
                usize::from(queue_area.width),
                theme.style(Token::Muted),
            );
        }
    } else {
        queue.render(&ctx, queue_area, buf, view);
    }
    working.render(&ctx, working_area, buf, view);
    for (y, line) in (suggestions_area.y..suggestions_area.bottom()).zip(&suggestions) {
        buf.set_line(suggestions_area.x, y, line, width);
    }
    editor.render(&ctx, editor_area, buf, view);
    render_widget_rows(&below_owned, below_area, buf, view, theme);
    footer.render(&ctx, footer_area, buf, view);

    view.interact.set_z(10);
    let popup_bounds = popup::Popup::render_in(
        &ctx,
        popup::PopupPlacement {
            below: popup_area,
            above_limit: area.y,
        },
        buf,
        view,
    );

    let track_overlays = view.images.needs_overlay_tracking();
    let layers = std::mem::take(&mut view.layers);
    let top_modal = layers
        .iter()
        .enumerate()
        .filter_map(|(i, (_, layer))| layer.modal().then_some(i))
        .last();
    for (index, (id, layer)) in layers.iter().enumerate() {
        if layer.modal() && Some(index) != top_modal {
            continue;
        }
        let z = u16::try_from(index + 1)
            .unwrap_or(u16::MAX / 100)
            .saturating_mul(100);
        view.interact.set_z(z);
        if layer.modal() {
            design::dim_area(buf, area);
            view.interact.blocker(area, id);
            // A modal owns the cursor; the editor's is dropped unless the layer sets its own.
            view.cursor = None;
        }
        let before = track_overlays.then(|| buf.clone());
        layer.render(&ctx, area, buf, view);
        if let Some(before) = before
            && let Some(rect) = changed_bounds(&before, buf, layer.modal(), area)
        {
            view.overlay_rects.push(rect);
        }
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
        widgets::status::next_frame_in(&ctx),
    ]
    .into_iter()
    .flatten()
    {
        view.request_frame_in(delay);
    }

    let rehovered = finish_pointer_passes(&ctx, view, buf, theme, now);
    // Flush deferred Sixel/iTerm2 rasters now that all overlays (modals, popup, search, menu, tooltip) have
    // recorded their rects in `view.overlay_rects`.
    view.images.flush_deferred(&view.overlay_rects, buf);

    // A dialog draws over the whole area, so all of it is in use.
    let mut top = if view.inline.is_some() && view.layers.iter().next().is_none() {
        main_area.y
    } else {
        area.y
    };
    if view.inline.is_some()
        && let Some(bounds) = popup_bounds
    {
        top = top.min(bounds.y);
    }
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

#[cfg(test)]
mod v4_t4_tests {
    use super::*;
    use crate::protocol::{CommandEntry, CommandSource};
    use crate::store::{Action, EditorAction, Store, reduce};
    use crate::theme::Theme;
    use crate::ui::pointer::{ContextMenu, MenuItem};
    use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::layout::Position;

    fn store_with_commands(count: usize, max_visible: u16) -> Store {
        let mut store = Store::new();
        store.session.meta.settings.autocomplete_max_visible = max_visible;
        store.session.commands = (0..count)
            .map(|i| CommandEntry {
                name: format!("cmd{i:02}"),
                description: format!("Command number {i}"),
                source: CommandSource::Builtin,
                aliases: Vec::new(),
                argument_kind: None,
                argument_values: Vec::new(),
                argument_hint: None,
                source_tag: None,
                triggers: Vec::new(),
            })
            .collect();
        store
    }

    #[test]
    fn v4_short_terminal_sweep_preserves_editor_and_never_overlaps_footer() {
        let theme = Theme::default();
        let now = Instant::now();
        for max_visible in [5u16, 10, 20] {
            for height in 4u16..=26 {
                let mut store = store_with_commands(25, max_visible);
                let mut view = ViewState::new();
                let key = KeyEvent::new(KeyCode::Char('/'), KeyModifiers::NONE);
                let _ = popup::handle_key(&mut view, &key, &store);
                let _ = reduce(&mut store, Action::Editor(EditorAction::Insert('/')));
                let area = Rect::new(0, 0, 80, height);
                let mut buf = Buffer::empty(area);
                let _ = render_root(&store, &theme, &mut view, area, &mut buf, now, 0.0);
                assert!(
                    view.editor.area.height >= 3,
                    "editor dropped below 3 rows at height={height}, max_visible={max_visible}: {:?}",
                    view.editor.area
                );
                let footer_y = area.bottom().saturating_sub(view.footer.rows);
                let footer_rect = Rect::new(area.x, footer_y, area.width, view.footer.rows);
                if let Some(popup_region) = view.interact.by_target(&Target::Popup) {
                    assert!(
                        !popup_region.rect.intersects(footer_rect),
                        "popup {:?} intersected footer {:?} at height={height}, max_visible={max_visible}",
                        popup_region.rect,
                        footer_rect
                    );
                }
            }
        }
    }

    #[test]
    fn v4_empty_above_editor_widget_uses_zero_rows() {
        let store = Store::new();
        let theme = Theme::default();
        let rows = widget_rows_owned(&store, &theme, WidgetPlacement::AboveEditor, 80, 0.0);
        assert!(rows.is_empty(), "empty AboveEditor must allocate 0 rows");
    }

    #[test]
    fn v4_context_menu_highlights_at_most_one_row_under_hover_plus_keyboard() {
        let store = Store::new();
        let theme = Theme::default();
        let now = Instant::now();
        let mut view = ViewState::new();
        let area = Rect::new(0, 0, 60, 20);
        view.pointer.menu = Some(ContextMenu {
            anchor: Position::new(5, 5),
            items: vec![
                MenuItem {
                    label: "Copy".into(),
                    command: None,
                    actions: Vec::new(),
                },
                MenuItem {
                    label: "Expand".into(),
                    command: None,
                    actions: Vec::new(),
                },
            ],
            selected: 1,
        });
        // Hover is parked on item 0 while keyboard selection is on item 1.
        view.pointer.position = Some(Position::new(7, 6));
        view.pointer.hovered = Some(Target::MenuItem(0));
        let mut buf = Buffer::empty(area);
        let _ = render_root(&store, &theme, &mut view, area, &mut buf, now, 0.0);
        let selected_bg = design::selected_row_style(&theme)
            .bg
            .expect("selected_row_style has bg");
        let row0_bg = buf[(7, 6)].bg;
        let row1_bg = buf[(7, 7)].bg;
        let highlighted = usize::from(row0_bg == selected_bg) + usize::from(row1_bg == selected_bg);
        assert_eq!(
            highlighted, 1,
            "ContextMenu must highlight exactly 1 row (row0={row0_bg:?}, row1={row1_bg:?}, sel={selected_bg:?})"
        );
        assert_eq!(row1_bg, selected_bg);
    }

    #[test]
    fn v4_tooltip_uses_topmost_hovered_region_at_position() {
        let mut store = Store::new();
        store.session.meta.settings.extras = true;
        let theme = Theme::default();
        let now = Instant::now();
        let mut view = ViewState::new();
        let area = Rect::new(0, 0, 60, 10);
        let mut buf = Buffer::empty(area);
        let target = Target::Custom {
            owner: "test",
            id: 77,
        };
        // First region (lower z) with same target has a different tooltip.
        view.interact.set_z(1);
        view.interact.add(
            crate::ui::interact::Region::new(Rect::new(0, 2, 20, 1), target.clone())
                .tooltip("wrong lower tooltip")
                .accepts(crate::ui::interact::Accepts::HOVER),
        );
        // Topmost region at position (5, 2) has the expected tooltip.
        view.interact.set_z(10);
        view.interact.add(
            crate::ui::interact::Region::new(Rect::new(0, 2, 20, 1), target.clone())
                .tooltip("topmost tip")
                .accepts(crate::ui::interact::Accepts::HOVER),
        );
        view.pointer.options.hover = crate::ui::interact::HoverPolicy::All;
        view.pointer.position = Some(Position::new(5, 2));
        view.pointer.hovered = Some(target);
        view.pointer.hover_since = Some(now - Duration::from_secs(2));
        let ctx = Ctx::new(&store, &theme, now, 0.0);
        pointer::paint_tooltip(&ctx, &mut view, &mut buf, now);
        let text: String = (0..area.height)
            .map(|y| {
                (0..area.width)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("topmost tip"), "got:\n{text}");
        assert!(!text.contains("wrong lower tooltip"), "got:\n{text}");
        assert!(!view.overlay_rects.is_empty());
    }
}
