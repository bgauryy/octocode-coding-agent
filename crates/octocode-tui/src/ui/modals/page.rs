//! The page layer: a host-described command page (`ui.request page`) on the list kit. Title, facts, sections of
//! selectable rows with a status badge, alerts, notes, a badge legend and one ranked key-hint line. It mirrors
//! `theme/manage-page.ts` (`ManagePageComponent`) and `theme/page-kit.ts` (`pageHints`, `legend`): every
//! `showCommandPage` caller (permission, memory, backlog item actions, monitor room, team messages, trust, guard,
//! subagent detail) gets it.
//!
//! The host owns behaviour. The layer only renders and answers `value` = the row `id`, with `key` when a
//! row key was pressed (WIRE.md §5.4); Escape answers `cancelled`. A click only selects, even on the selected row; a
//! double-click opens like Enter (`clickConfirms: false` and `ManagePageComponent.handleMouse`).
//!
//! The list window keeps the selected row in view with one line of context and scrolls only when the cursor reaches
//! its edge (`ListView.visibleRange`); the page keys move by the rows in view. The laid-out page is cached by width,
//! theme and request, so a frame that changes none of them (a spinner under the page, or cursor movement) reuses it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, KeyPlatform, cmd, format_key_text};
use crate::protocol::{PageHint, PageRequest, PageRow, UiRequest};
use crate::store::{Action, EditorAction, OverlayAction, Store};
use crate::text::sanitize::{sanitize_terminal_text, sanitized as clean};
use crate::text::{WrapOptions, pad_end, str_width, truncate_line, wrap_plain};
use crate::theme::glyphs::GlyphSet;
use crate::theme::{Token, glyphs};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::interact::{Accepts, Region, Target};
use crate::ui::pointer::PointerEvent;

use super::list_kit::{ListOutcome, ListState, frame, hint_line, key_text, modal_rect};

/// Rows of the list window at most (`MAX_ROWS`).
const MAX_ROWS: usize = 14;
/// The widest the page grows.
const MAX_WIDTH: u16 = crate::ui::design::Overlay::Large.width();
/// Below this width the selected row's detail wraps under it (`narrow`).
const NARROW: usize = 72;

/// `nameCap`: 24 columns, or a third of a wider terminal so long ids stay aligned.
fn name_cap(width: usize) -> usize {
    24.max(width / 3)
}

/// Host text for a field drawn on one row (title, headings, names, details, badges, hints): without terminal
/// controls, and line breaks and tabs as spaces, so the measured width is the drawn width and columns stay aligned.
fn clean_line(text: &str) -> String {
    sanitize_terminal_text(text).replace(['\n', '\t'], " ")
}

/// The badge of a legend state: `✓ ready`, `⚠ needs action`, `✗ broken`, `∅ off` (`- off` in an ASCII locale).
fn legend_badge(state: &str, set: &GlyphSet) -> Option<String> {
    Some(match state {
        "ready" => format!("{} ready", set.state(&crate::protocol::UiState::Done)),
        "attention" => format!("{} needs action", set.warning),
        "broken" => format!("{} broken", set.state(&crate::protocol::UiState::Failed)),
        "off" => format!("{} off", set.none),
        _ => return None,
    })
}

/// `legend(states)`: the states named once each, in the order given.
pub fn legend_text(states: &[String]) -> String {
    let mut seen: Vec<&str> = Vec::new();
    let mut parts = Vec::new();
    for state in states {
        if seen.contains(&state.as_str()) {
            continue;
        }
        seen.push(state);
        if let Some(text) = legend_badge(state, crate::theme::glyphs::set()) {
            parts.push(text);
        }
    }
    parts.join("  ")
}

/// `positionLabel`: `a–b/total`, or `a/total` when one item shows.
fn position_label(first: usize, last: usize, total: usize) -> String {
    position_label_in(glyphs::set(), first, last, total)
}

fn position_label_in(set: &glyphs::GlyphSet, first: usize, last: usize, total: usize) -> String {
    if first == last {
        format!("{first}/{total}")
    } else {
        format!("{first}{}{last}/{total}", set.range_dash)
    }
}

/// Page hints as list-kit hints: keys print as key text (`formatKeyText`: lowercase, `esc`, `option` for alt on
/// macOS) and host text is cleaned. The wire ranks are floats; they become dense `u8` ranks that keep their order and
/// ties, so a lower rank is still kept longer.
fn ranked_hints(items: Vec<(String, String, f64)>, platform: KeyPlatform) -> Vec<Hint> {
    let mut distinct: Vec<f64> = items.iter().map(|item| item.2).collect();
    distinct.sort_by(f64::total_cmp);
    distinct.dedup();
    items
        .into_iter()
        .map(|(key, label, rank)| {
            let position = distinct
                .iter()
                .position(|candidate| candidate.total_cmp(&rank).is_eq())
                .unwrap_or(0);
            Hint {
                key: format_key_text(&clean_line(&key), platform),
                label: clean_line(&label),
                rank: u8::try_from(position).unwrap_or(u8::MAX),
            }
        })
        .collect()
}

/// Wraps `text` to `width` cells in `style`, one `Line` per row.
fn wrap_styled(text: &str, style: Style, width: usize) -> Vec<Line<'static>> {
    let width = u16::try_from(width.max(1)).unwrap_or(u16::MAX);
    wrap_plain(text, style, width, &WrapOptions::default())
}

/// A line of the list window.
struct ListLine {
    line: Line<'static>,
    /// The flat selectable index this line belongs to (heading lines and details belong to none).
    row: Option<usize>,
}

/// Where one selectable row sits in the unselected base `Plan::list`.
struct RowAnchor {
    /// Line index where this row's block starts (its immediately preceding section headings, if any,
    /// otherwise `row_line`).
    block_start: usize,
    /// Line index of this row in `Plan::list`.
    row_line: usize,
}

/// The selection-independent pieces of a page at one width.
struct Plan {
    facts: Vec<Line<'static>>,
    list: Vec<ListLine>,
    /// One anchor per flat selectable row, in order.
    anchors: Vec<RowAnchor>,
    name_width: usize,
    trailing: Vec<Line<'static>>,
    tail: Vec<Line<'static>>,
    rows: usize,
}

/// The last plan and what it was built from.
struct PlanCache {
    width: usize,
    theme_rev: u64,
    request_id: String,
    plan: Rc<Plan>,
}

fn all_rows(request: &PageRequest) -> impl Iterator<Item = &PageRow> {
    request
        .sections
        .iter()
        .flat_map(|section| section.rows.iter())
}

fn row_at(request: &PageRequest, index: usize) -> Option<&PageRow> {
    let mut remaining = index;
    for section in &request.sections {
        if let Some(row) = section.rows.get(remaining) {
            return Some(row);
        }
        remaining -= section.rows.len();
    }
    None
}

fn any_row_has_keys(request: &PageRequest) -> bool {
    all_rows(request).any(|row| !row.keys.is_empty())
}

fn row_count(request: &PageRequest) -> usize {
    request
        .sections
        .iter()
        .map(|section| section.rows.len())
        .sum()
}

fn plan(ctx: &Ctx<'_>, request: &PageRequest, width: usize) -> Plan {
    let theme = ctx.theme;
    let muted = theme.style(Token::Muted);
    let count = row_count(request);
    let mut facts = Vec::new();
    for fact in &request.facts {
        let label = clean_line(&fact.label);
        let value = clean(&fact.value);
        let wrapped = wrap_styled(&format!("{label}  {value}"), Style::default(), width);
        for (index, line) in wrapped.into_iter().enumerate() {
            let text: String = line
                .spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect();
            if index == 0
                && let Some(rest) = text.strip_prefix(&label)
            {
                facts.push(Line::from(vec![
                    Span::styled(label.clone(), muted),
                    Span::styled(rest.to_string(), theme.style(Token::Text)),
                ]));
            } else if index == 0 {
                facts.push(Line::from(Span::styled(text, muted)));
            } else {
                facts.push(Line::from(Span::styled(text, theme.style(Token::Text))));
            }
        }
    }

    let longest = all_rows(request)
        .map(|row| str_width(&clean_line(&row.name)))
        .max()
        .unwrap_or(1)
        .max(1);
    let name_width = name_cap(width).min(longest);

    let mut list: Vec<ListLine> = Vec::new();
    let mut anchors: Vec<RowAnchor> = Vec::with_capacity(count);
    let mut trailing: Vec<Line<'static>> = Vec::new();
    let mut pending: Vec<Line<'static>> = Vec::new();
    let mut flat = 0usize;
    for section in &request.sections {
        pending.push(truncate_line(
            &Line::from(Span::styled(
                clean_line(&section.heading),
                theme.bold(Token::Muted),
            )),
            width,
        ));
        if section.rows.is_empty()
            && let Some(empty) = &section.empty
        {
            pending.push(truncate_line(
                &Line::from(Span::styled(format!("  {}", clean_line(empty)), muted)),
                width,
            ));
        }
        for row in &section.rows {
            let block_start = list.len();
            for line in pending.drain(..) {
                list.push(ListLine { line, row: None });
            }
            let row_line = list.len();
            let (row_line_text, _detail) = row_lines(ctx, row, width, name_width, false);
            list.push(ListLine {
                line: row_line_text,
                row: Some(flat),
            });
            anchors.push(RowAnchor {
                block_start,
                row_line,
            });
            flat += 1;
        }
    }
    trailing.append(&mut pending);

    let mut tail = Vec::new();
    for alert in &request.alerts {
        tail.extend(wrap_styled(&clean(alert), theme.style(Token::Error), width));
    }
    for note in &request.notes {
        tail.extend(wrap_styled(&clean(note), muted, width));
    }
    let legend = legend_text(&request.legend);
    if !legend.is_empty() {
        tail.extend(wrap_styled(&legend, muted, width));
    }
    Plan {
        facts,
        list,
        anchors,
        name_width,
        trailing,
        tail,
        rows: count,
    }
}

/// The row line, and on a narrow terminal or a long row the selected row's detail on the lines under it. The
/// selected row is the accent cursor and an accent name (`cursorMark`, `selectedText`), with no background fill.
fn row_lines(
    ctx: &Ctx<'_>,
    row: &PageRow,
    width: usize,
    name_width: usize,
    selected: bool,
) -> (Line<'static>, Vec<Line<'static>>) {
    let theme = ctx.theme;
    let name = clean_line(&row.name);
    let detail = row
        .detail
        .as_deref()
        .map(clean_line)
        .filter(|d| !d.is_empty());
    let badge = row
        .badge
        .as_deref()
        .map(clean_line)
        .filter(|b| !b.is_empty());
    let narrow = width < NARROW;
    let long = detail.as_ref().is_some_and(|detail| {
        3 + str_width(&name)
            + 2
            + str_width(detail)
            + 2
            + badge.as_ref().map_or(0, |badge| str_width(badge))
            > width
    });
    let wrapped = selected && detail.is_some() && (narrow || long);
    let inline_detail = if narrow || wrapped {
        None
    } else {
        detail.clone()
    };

    let name_style = if selected {
        theme.bold(Token::Accent)
    } else {
        theme.style(Token::Text)
    };
    let mut left = vec![
        crate::ui::list_row::cursor(theme, selected),
        Span::styled(pad_end(&name, name_width), name_style),
    ];
    if let Some(detail) = &inline_detail {
        left.push(Span::styled(
            format!("  {detail}"),
            theme.style(Token::Muted),
        ));
    }
    let line = match &badge {
        None => truncate_line(&Line::from(left), width),
        Some(badge) => crate::ui::list_row::with_badge(
            left,
            vec![Span::styled(
                badge.clone(),
                theme.style(crate::ui::design::tone_token(
                    row.tone.as_deref(),
                    Token::Muted,
                )),
            )],
            width,
        ),
    };
    let mut under = Vec::new();
    if wrapped && let Some(detail) = detail {
        for text in wrap_styled(&detail, theme.style(Token::Muted), width.saturating_sub(3)) {
            let mut spans = vec![Span::raw("   ")];
            spans.extend(text.spans);
            under.push(Line::from(spans));
        }
    }
    (line, under)
}

/// The page layer.
pub struct PageLayer {
    id: u64,
    request_id: String,
    list: ListState,
    /// First fact line shown when the facts do not fit.
    fact_scroll: Cell<usize>,
    facts_overflow: Cell<bool>,
    fact_page: Cell<usize>,
    rows_fit: Cell<bool>,
    /// First list line in view; kept between frames so the window moves only at its edges.
    top: Cell<usize>,
    /// Rows the last frame showed: the step of the page keys (`ListView.rows()`).
    rows_in_view: Cell<usize>,
    plan_cache: RefCell<Option<PlanCache>>,
    /// Plans built (tests check the cache).
    #[cfg(test)]
    plan_builds: Cell<usize>,
}

impl PageLayer {
    /// A layer for the open `page` request `request_id`; `None` when the store no longer holds it.
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let request = page_request(store, request_id)?;
        let selected = request
            .initial_id
            .as_ref()
            .and_then(|initial| all_rows(request).position(|row| &row.id == initial))
            .unwrap_or(0);
        Some(Self {
            id,
            request_id: request_id.to_string(),
            list: ListState {
                selected,
                ..ListState::default()
            },
            fact_scroll: Cell::new(0),
            facts_overflow: Cell::new(false),
            fact_page: Cell::new(1),
            rows_fit: Cell::new(true),
            top: Cell::new(0),
            rows_in_view: Cell::new(0),
            plan_cache: RefCell::new(None),
            #[cfg(test)]
            plan_builds: Cell::new(0),
        })
    }

    /// The selected flat row index (for tests and `sync`).
    #[cfg(test)]
    pub fn selected(&self) -> usize {
        self.list.selected
    }

    /// The selection clamped to the rows the request has.
    fn selected_in(&self, request: &PageRequest) -> usize {
        self.list.selected.min(row_count(request).saturating_sub(1))
    }

    /// The selection-independent plan for this frame: the cached one when width, theme and request id are unchanged.
    fn plan_for(&self, ctx: &Ctx<'_>, request: &PageRequest, width: usize) -> Rc<Plan> {
        let theme_rev = ctx.store.app.theme_rev;
        if let Some(cache) = self.plan_cache.borrow().as_ref()
            && cache.width == width
            && cache.theme_rev == theme_rev
            && cache.request_id == request.id
        {
            return Rc::clone(&cache.plan);
        }
        let built = Rc::new(plan(ctx, request, width));
        #[cfg(test)]
        self.plan_builds.set(self.plan_builds.get() + 1);
        *self.plan_cache.borrow_mut() = Some(PlanCache {
            width,
            theme_rev,
            request_id: request.id.clone(),
            plan: Rc::clone(&built),
        });
        built
    }

    fn answer(&self, store: &Store, key: Option<String>) -> KeyOutcome {
        let Some(request) = page_request(store, &self.request_id) else {
            return KeyOutcome::consumed();
        };
        let Some(row) = row_at(request, self.list.selected) else {
            return KeyOutcome::consumed();
        };
        KeyOutcome::action(Action::Overlay(OverlayAction::AnswerPage {
            request_id: self.request_id.clone(),
            value: row.id.clone(),
            key,
        }))
    }

    /// Whether the selected row takes `key`: a row that declares keys takes only those; a page where no row does
    /// uses the page-wide list (`rowAccepts`).
    fn row_accepts(request: &PageRequest, row: &PageRow, key: &str) -> bool {
        if any_row_has_keys(request) {
            row.keys.contains_key(key)
        } else {
            request.keys.iter().any(|candidate| candidate == key)
        }
    }

    fn footer_hints(&self, store: &Store, request: &PageRequest) -> Vec<Hint> {
        let platform = store.keymap.platform();
        if let Some(hints) = &request.hints {
            let items = hints
                .iter()
                .enumerate()
                .map(|(index, PageHint(key, verb, rank))| {
                    (key.clone(), verb.clone(), rank.unwrap_or(index as f64))
                })
                .collect();
            return ranked_hints(items, platform);
        }
        let mut out = Vec::new();
        let detail_page = !request.facts.is_empty();
        let verb = request
            .enter
            .clone()
            .unwrap_or_else(|| if detail_page { "run" } else { "open" }.to_string());
        if row_count(request) > 0 {
            out.push((key_text(store, cmd::SELECT_CONFIRM), verb, 0.0));
        }
        if let Some(row) = row_at(request, self.list.selected) {
            for (key, label) in &row.keys {
                out.push((key.clone(), label.clone(), 1.0));
            }
        }
        out.push((
            key_text(store, cmd::SELECT_CANCEL),
            if request.nested.unwrap_or(false) {
                "back"
            } else {
                "close"
            }
            .to_string(),
            0.0,
        ));
        ranked_hints(out, platform)
    }
}

fn page_request<'a>(store: &'a Store, request_id: &str) -> Option<&'a PageRequest> {
    match store.overlay.ui_request(request_id) {
        Some(UiRequest::Page(page)) => Some(page),
        _ => None,
    }
}

/// The inner width of the page frame on a screen `width` cells wide.
fn inner_width(width: u16) -> usize {
    usize::from(modal_rect(Rect::new(0, 0, width, 100), MAX_WIDTH, 5).width)
        .saturating_sub(4)
        .max(1)
}

fn desired_height_for(request: &PageRequest, plan: &Plan, extra: usize) -> u16 {
    let facts = if plan.facts.is_empty() {
        0
    } else {
        plan.facts.len() + 1
    };
    let list = (plan.list.len() + extra).min(MAX_ROWS + request.sections.len() + 2);
    let total = 2 + facts + list + plan.trailing.len() + plan.tail.len() + 1;
    u16::try_from(total).unwrap_or(u16::MAX)
}

impl Component for PageLayer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        let Some(request) = page_request(ctx.store, &self.request_id) else {
            return 5;
        };
        let width = inner_width(width);
        let plan = self.plan_for(ctx, request, width);
        let selected = self.selected_in(request);
        let extra = row_at(request, selected).map_or(0, |row| {
            row_lines(ctx, row, width, plan.name_width, true).1.len()
        });
        desired_height_for(request, &plan, extra)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let Some(request) = page_request(ctx.store, &self.request_id) else {
            return;
        };
        let theme = ctx.theme;
        let expected_width = inner_width(area.width);
        let selected = self.selected_in(request);
        let initial_plan = self.plan_for(ctx, request, expected_width);
        let initial_selected = row_at(request, selected)
            .map(|row| row_lines(ctx, row, expected_width, initial_plan.name_width, true));
        let initial_extra = initial_selected
            .as_ref()
            .map_or(0, |(_, under)| under.len());
        let wanted = desired_height_for(request, &initial_plan, initial_extra);
        let rect = modal_rect(area, MAX_WIDTH, wanted);
        let inner = frame(
            ctx,
            rect,
            &clean_line(&request.title),
            Token::BorderAccent,
            buf,
        );
        if inner.width == 0 || inner.height == 0 {
            return;
        }
        let width = usize::from(inner.width);
        let (plan, selected_row) = if width == expected_width {
            (initial_plan, initial_selected)
        } else {
            let plan = self.plan_for(ctx, request, width);
            let selected_row = row_at(request, selected)
                .map(|row| row_lines(ctx, row, width, plan.name_width, true));
            (plan, selected_row)
        };
        let extra = selected_row.as_ref().map_or(0, |(_, under)| under.len());
        let total = plan.list.len() + extra;
        let height = usize::from(inner.height);

        // Hint line and tail take the bottom; the rest is facts and list.
        let tail_room = plan.tail.len().min(height.saturating_sub(2));
        let fixed = 1 + tail_room + plan.trailing.len();
        let row_room = total.min(3);
        let fact_room = 2usize.max(height.saturating_sub(fixed + row_room + 1));
        let overflow = plan.facts.len() > fact_room;
        self.facts_overflow.set(overflow);
        self.fact_page.set(fact_room.saturating_sub(1).max(1));
        let shown_facts = if overflow {
            let window = fact_room.saturating_sub(1);
            let max_scroll = plan.facts.len().saturating_sub(window);
            let scroll = self.fact_scroll.get().min(max_scroll);
            self.fact_scroll.set(scroll);
            let last = (scroll + window).min(plan.facts.len());
            let mut lines: Vec<Line<'static>> = plan.facts[scroll..last].to_vec();
            lines.push(Line::from(vec![
                Span::styled(
                    format!(
                        "{} facts",
                        position_label(scroll + 1, last, plan.facts.len())
                    ),
                    theme.style(Token::Muted),
                ),
                Span::styled(glyphs::set().sep, theme.style(Token::Dim)),
                Span::styled(
                    format!(
                        "{}/{}",
                        key_text(ctx.store, cmd::SELECT_PAGE_UP),
                        key_text(ctx.store, cmd::SELECT_PAGE_DOWN)
                    ),
                    theme.style(Token::Dim),
                ),
                Span::styled(" scroll", theme.style(Token::Muted)),
            ]));
            lines
        } else {
            self.fact_scroll.set(0);
            plan.facts.clone()
        };

        let mut y = inner.y;
        let bottom = inner.bottom();
        for line in &shown_facts {
            if y >= bottom.saturating_sub(1) {
                break;
            }
            buf.set_line(inner.x, y, &truncate_line(line, width), inner.width);
            y += 1;
        }
        if !shown_facts.is_empty() && y < bottom.saturating_sub(1) {
            y += 1;
        }

        // The list window between `y` and the trailing/tail/hint lines.
        let after = plan.trailing.len() + tail_room + 1;
        let room = usize::from(bottom.saturating_sub(y)).saturating_sub(after);
        let windowed = total > room && room > 0;
        let (block_start, block_end) = plan
            .anchors
            .get(selected)
            .map(|anchor| (anchor.block_start, anchor.row_line + 1 + extra))
            .unwrap_or((0, 0));
        let start = if total <= room {
            0
        } else {
            // Keep the selected block in view with a line of context; move only when the cursor reaches an edge.
            let context = usize::from(room > 2);
            let block_end = block_end.max(block_start + 1);
            let mut top = self.top.get();
            if block_start < top + context {
                top = block_start.saturating_sub(context);
            }
            if block_end + context > top + room {
                top = (block_end + context).saturating_sub(room);
            }
            if block_end - block_start > room {
                top = block_start;
            }
            top.min(total - room)
        };
        self.top.set(start);
        self.rows_fit.set(total <= room);
        let list_top = y;
        // The body first, so the rows registered after it are the topmost regions under the pointer.
        if room > 0 {
            view.interact.add(
                Region::scrollable(
                    Rect::new(
                        inner.x,
                        list_top,
                        inner.width,
                        u16::try_from(room).unwrap_or(0),
                    ),
                    Target::LayerBody { layer: self.id },
                )
                .accepts(Accepts::SCROLL),
            );
        }
        let end = (start + room).min(total);
        let mut first_row = None;
        let mut last_row = None;
        for (offset, idx) in (start..end).enumerate() {
            let row_y = list_top + u16::try_from(offset).unwrap_or(0);
            let (line, row_idx): (&Line<'static>, Option<usize>) =
                if let (Some(anchor), Some((sel_line, under))) =
                    (plan.anchors.get(selected), selected_row.as_ref())
                {
                    if idx < anchor.row_line {
                        let entry = &plan.list[idx];
                        (&entry.line, entry.row)
                    } else if idx == anchor.row_line {
                        (sel_line, Some(selected))
                    } else if idx <= anchor.row_line + under.len() {
                        (&under[idx - anchor.row_line - 1], Some(selected))
                    } else {
                        let entry = &plan.list[idx - under.len()];
                        (&entry.line, entry.row)
                    }
                } else {
                    let entry = &plan.list[idx];
                    (&entry.line, entry.row)
                };
            let row_rect = Rect::new(inner.x, row_y, inner.width, 1);
            let is_selected_row = row_idx == Some(selected);
            if is_selected_row {
                crate::ui::list_row::fill_selected(theme, buf, row_rect);
                let patched = line
                    .clone()
                    .patch_style(crate::ui::design::selected_row_style(theme));
                buf.set_line(inner.x, row_y, &patched, inner.width);
            } else {
                buf.set_line(inner.x, row_y, line, inner.width);
            }
            if let Some(index) = row_idx {
                first_row.get_or_insert(index);
                last_row = Some(index);
                view.interact.add(crate::ui::list_row::region(
                    row_rect,
                    Target::ListRow {
                        layer: self.id,
                        index,
                    },
                ));
            }
        }
        self.rows_in_view.set(match (first_row, last_row) {
            (Some(first), Some(last)) => last - first + 1,
            _ => 0,
        });
        y = list_top + u16::try_from(end - start).unwrap_or(0);
        let pos = (windowed && plan.rows > 0)
            .then(|| first_row.zip(last_row))
            .flatten()
            .map(|(first, last)| position_label(first + 1, last + 1, plan.rows));
        for line in plan.trailing.iter().chain(plan.tail.iter().take(tail_room)) {
            if y >= bottom.saturating_sub(1) {
                break;
            }
            buf.set_line(inner.x, y, &truncate_line(line, width), inner.width);
            y += 1;
        }
        let hints = self.footer_hints(ctx.store, request);
        buf.set_line(
            inner.x,
            bottom - 1,
            &hint_line(ctx, &hints, width, pos.as_deref()),
            inner.width,
        );
    }
}

impl Layer for PageLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        let Some(request) = page_request(store, &self.request_id) else {
            return KeyOutcome::consumed();
        };
        let count = row_count(request);
        let command = store.keymap.command(KeyContext::List, key);
        // The facts scroll while every row is in view.
        if self.facts_overflow.get() && self.rows_fit.get() {
            let page = self.fact_page.get();
            match command {
                Some(cmd::SELECT_PAGE_UP) => {
                    self.fact_scroll
                        .set(self.fact_scroll.get().saturating_sub(page));
                    return KeyOutcome::consumed();
                }
                Some(cmd::SELECT_PAGE_DOWN) => {
                    self.fact_scroll.set(self.fact_scroll.get() + page);
                    return KeyOutcome::consumed();
                }
                _ => {}
            }
        }
        // A leave key closes the page and is typed into the prompt; the draft already there stays.
        if let KeyCode::Char(ch) = key.code
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
            && request
                .leave_on
                .iter()
                .any(|leave| *leave == ch.to_string())
        {
            return KeyOutcome::Consumed(vec![
                Action::Overlay(OverlayAction::Close(self.id)),
                Action::Editor(EditorAction::Insert(ch)),
            ]);
        }
        // A row key (a single printable key, no modifier but Shift) acts on the selected row.
        if let KeyCode::Char(ch) = key.code
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
            && let Some(row) = row_at(request, self.list.selected)
        {
            let text = ch.to_string();
            if Self::row_accepts(request, row, &text) {
                return self.answer(store, Some(text));
            }
        }
        let visible: Vec<usize> = (0..count).collect();
        // The page keys move by the rows in view.
        self.list.page = self.rows_in_view.get().max(1);
        match self.list.handle_key(key, store, &visible, false) {
            ListOutcome::Confirm(_) => self.answer(store, None),
            ListOutcome::Cancel => {
                KeyOutcome::action(Action::Overlay(OverlayAction::Close(self.id)))
            }
            ListOutcome::Moved | ListOutcome::Filtered | ListOutcome::Ignored => {
                KeyOutcome::consumed()
            }
        }
    }

    fn handle_pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        let Some(request) = page_request(store, &self.request_id) else {
            return KeyOutcome::consumed();
        };
        let count = row_count(request);
        if count == 0 {
            return KeyOutcome::consumed();
        }
        let visible: Vec<usize> = (0..count).collect();
        let id = self.id;
        let own_row =
            |target: &Target| matches!(target, Target::ListRow { layer, .. } if *layer == id);
        match event {
            // A click only selects, even on the selected row: a page never acts on a click.
            PointerEvent::Click { target, .. } if own_row(target) => {
                self.list.handle_pointer_with(event, &visible, false);
                KeyOutcome::consumed()
            }
            // A double-click opens the row, like Enter.
            PointerEvent::DoubleClick { target, .. } if own_row(target) => {
                match self.list.handle_pointer_with(event, &visible, true) {
                    ListOutcome::Confirm(_) => self.answer(store, None),
                    _ => KeyOutcome::consumed(),
                }
            }
            // The wheel moves the cursor one row, anywhere over the page.
            PointerEvent::Scroll { .. } => {
                self.list.handle_pointer_with(event, &visible, false);
                KeyOutcome::consumed()
            }
            _ => KeyOutcome::consumed(),
        }
    }

    fn sync(&mut self, store: &Store) {
        let count = page_request(store, &self.request_id)
            .map(row_count)
            .unwrap_or(0);
        self.list.selected = self.list.selected.min(count.saturating_sub(1));
    }
}

#[cfg(test)]
mod tests {
    use super::super::list_kit::fit_hints;
    use std::time::Instant;

    use ratatui::crossterm::event::{KeyEvent, KeyModifiers};
    use ratatui::layout::Position;
    use ratatui::style::Color;
    use serde_json::json;

    use super::*;

    #[test]
    fn range_labels_follow_the_glyph_set() {
        assert_eq!(position_label_in(&GlyphSet::unicode(), 2, 5, 9), "2–5/9");
        assert_eq!(position_label_in(&GlyphSet::ascii(), 2, 5, 9), "2-5/9");
        assert_eq!(position_label_in(&GlyphSet::ascii(), 3, 3, 9), "3/9");
    }

    #[test]
    fn legend_badges_follow_the_glyph_set() {
        let ascii = GlyphSet::ascii();
        assert_eq!(legend_badge("ready", &ascii).as_deref(), Some("+ ready"));
        assert_eq!(
            legend_badge("attention", &ascii).as_deref(),
            Some("! needs action")
        );
        assert_eq!(legend_badge("broken", &ascii).as_deref(), Some("x broken"));
        assert_eq!(legend_badge("off", &ascii).as_deref(), Some("- off"));
        assert_eq!(
            legend_badge("off", &GlyphSet::unicode()).as_deref(),
            Some("∅ off")
        );
        assert_eq!(
            legend_badge("ready", &GlyphSet::unicode()).as_deref(),
            Some("✓ ready")
        );
    }
    use crate::protocol::{ClientFrame, UiAnswer};
    use crate::store::{OverlayKind, reduce};
    use crate::theme::Theme;

    fn request(value: serde_json::Value) -> PageRequest {
        serde_json::from_value(value).expect("page request")
    }

    fn sample() -> PageRequest {
        request(json!({
            "id": "p1",
            "title": "Permissions",
            "facts": [{"label": "Mode", "value": "default"}],
            "sections": [
                {"heading": "Rules", "rows": [
                    {"id": "a", "name": "bash", "detail": "ask", "badge": "on", "tone": "success",
                     "keys": {"d": "delete", "e": "edit"}},
                    {"id": "b", "name": "日本語のツール", "badge": "off", "tone": "muted",
                     "keys": {"e": "edit"}}
                ]},
                {"heading": "Empty", "rows": [], "empty": "Nothing here"}
            ],
            "notes": ["a note"],
            "alerts": ["a problem"],
            "legend": ["ready", "off", "ready"],
            "nested": true
        }))
    }

    fn long_page(count: usize) -> PageRequest {
        let rows: Vec<_> = (0..count)
            .map(|i| json!({"id": format!("r{i}"), "name": format!("row {i}")}))
            .collect();
        request(json!({
            "id": "long", "title": "Long",
            "sections": [{"heading": "All", "rows": rows}]
        }))
    }

    fn opened(request: PageRequest) -> (Store, PageLayer) {
        let mut store = Store::new();
        let id = store
            .overlay
            .push_ui_request(UiRequest::Page(Box::new(request)));
        let request_id = match &store.overlay.top().expect("entry").kind {
            OverlayKind::UiDialog { request_id } => request_id.clone(),
            other => panic!("unexpected {other:?}"),
        };
        let layer = PageLayer::new(id, &request_id, &store).expect("layer");
        (store, layer)
    }

    fn draw(store: &Store, layer: &PageLayer, width: u16, height: u16) -> (Buffer, ViewState) {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        layer.render(&ctx, area, &mut buf, &mut view);
        (buf, view)
    }

    fn lines(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                let mut row = String::new();
                let mut x = 0;
                while x < buf.area.width {
                    let symbol = buf[(x, y)].symbol();
                    x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
                    row.push_str(symbol);
                }
                row
            })
            .collect()
    }

    /// The row indices registered as list rows in the last draw, in order, once each.
    fn rows_in_view(view: &ViewState) -> Vec<usize> {
        let mut out: Vec<usize> = Vec::new();
        for region in view.interact.regions() {
            if let Target::ListRow { index, .. } = region.target
                && !out.contains(&index)
            {
                out.push(index);
            }
        }
        out
    }

    fn press(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn answered(outcome: KeyOutcome, store: &mut Store) -> Vec<ClientFrame> {
        let KeyOutcome::Consumed(actions) = outcome else {
            return Vec::new();
        };
        let mut frames = Vec::new();
        for action in actions {
            for effect in reduce(store, action) {
                if let crate::store::Effect::Send(frame) = effect {
                    frames.push(frame);
                }
            }
        }
        frames
    }

    fn row_region(view: &ViewState, index: usize) -> (Target, Position) {
        let region = view
            .interact
            .regions()
            .iter()
            .find(
                |region| matches!(region.target, Target::ListRow { index: at, .. } if at == index),
            )
            .expect("row registered");
        (
            region.target.clone(),
            Position::new(region.rect.x, region.rect.y),
        )
    }

    #[test]
    fn draws_title_facts_sections_badges_notes_and_hints() {
        let (store, layer) = opened(sample());
        let (buf, _) = draw(&store, &layer, 90, 24);
        let all = lines(&buf);
        let text = all.join("\n");
        assert!(text.contains("Permissions"));
        assert!(text.contains("Mode  default"));
        assert!(text.contains("Rules"));
        let bash = all
            .iter()
            .find(|line| line.contains("› bash"))
            .expect("bash row");
        assert!(bash.contains("ask"), "{bash}");
        let other = all
            .iter()
            .find(|line| line.contains("日本語のツール"))
            .expect("wide row");
        assert!(
            other
                .trim_end()
                .trim_end_matches('│')
                .trim_end()
                .ends_with("off")
        );
        assert!(text.contains("Nothing here"));
        assert!(text.contains("a problem"));
        assert!(text.contains("a note"));
        // The legend names each state once.
        assert_eq!(text.matches("✓ ready").count(), 1);
        assert!(text.contains("∅ off"));
        // Enter verb `run` (a detail page), the row keys and `back` (nested).
        assert!(text.contains("enter run"));
        assert!(text.contains("d delete"));
        assert!(text.contains("esc/ctrl+c back"));
    }

    #[test]
    fn rows_fit_every_width_and_badges_sit_at_the_right_edge() {
        let (store, layer) = opened(sample());
        for width in [24u16, 40, 71, 72, 100, 140] {
            let (buf, _) = draw(&store, &layer, width, 24);
            for line in lines(&buf) {
                assert!(str_width(&line) <= usize::from(width), "{width}: {line:?}");
            }
        }
        let (buf, _) = draw(&store, &layer, 90, 24);
        let row = lines(&buf)
            .into_iter()
            .find(|line| line.contains("› bash"))
            .expect("row");
        assert!(
            row.trim_end()
                .trim_end_matches('│')
                .trim_end()
                .ends_with("on")
        );
    }

    #[test]
    fn a_narrow_page_wraps_the_selected_detail_under_the_row() {
        let (store, layer) = opened(sample());
        let (buf, _) = draw(&store, &layer, 50, 24);
        let all = lines(&buf);
        let at = all.iter().position(|l| l.contains("› bash")).expect("row");
        assert!(!all[at].contains("ask"));
        assert!(all[at + 1].contains("ask"));
    }

    #[test]
    fn a_row_key_answers_with_the_row_and_the_key() {
        let (mut store, mut layer) = opened(sample());
        let outcome = layer.handle_key(&press(KeyCode::Char('d')), &store);
        let frames = answered(outcome, &mut store);
        let [frame] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        // The exact `ui.response` of WIRE.md §5.4 for a page row key.
        assert_eq!(
            serde_json::to_value(frame).expect("json"),
            json!({"type": "ui.response", "response": {
                "type": "extension_ui_response", "id": "p1", "value": "a", "key": "d"
            }})
        );
        assert!(store.overlay.top().is_none());
    }

    #[test]
    fn a_key_the_row_does_not_declare_does_nothing() {
        let (mut store, mut layer) = opened(sample());
        layer.handle_key(&press(KeyCode::Down), &store);
        assert_eq!(layer.selected(), 1);
        let outcome = layer.handle_key(&press(KeyCode::Char('d')), &store);
        assert!(answered(outcome, &mut store).is_empty());
        assert!(store.overlay.top().is_some());
    }

    #[test]
    fn a_row_key_with_ctrl_alt_or_super_does_nothing() {
        let (mut store, mut layer) = opened(sample());
        for modifiers in [
            KeyModifiers::CONTROL,
            KeyModifiers::ALT,
            KeyModifiers::SUPER,
        ] {
            let outcome = layer.handle_key(&KeyEvent::new(KeyCode::Char('d'), modifiers), &store);
            assert!(answered(outcome, &mut store).is_empty(), "{modifiers:?}");
            assert!(store.overlay.top().is_some(), "{modifiers:?}");
        }
        // Shift is part of the character: `e` with Shift is `E`, which the row does not declare.
        let outcome = layer.handle_key(
            &KeyEvent::new(KeyCode::Char('E'), KeyModifiers::SHIFT),
            &store,
        );
        assert!(answered(outcome, &mut store).is_empty());
        assert!(store.overlay.top().is_some());
    }

    #[test]
    fn enter_answers_the_row_without_a_key_and_escape_cancels() {
        let (mut store, mut layer) = opened(sample());
        layer.handle_key(&press(KeyCode::Down), &store);
        let frames = answered(layer.handle_key(&press(KeyCode::Enter), &store), &mut store);
        let [frame] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        assert_eq!(
            serde_json::to_value(frame).expect("json"),
            json!({"type": "ui.response", "response": {
                "type": "extension_ui_response", "id": "p1", "value": "b"
            }})
        );

        let (mut store, mut layer) = opened(sample());
        let frames = answered(layer.handle_key(&press(KeyCode::Esc), &store), &mut store);
        let [ClientFrame::UiResponse { response }] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        assert_eq!(response.answer, UiAnswer::Cancelled(true));
        assert_eq!(response.key, None);
    }

    #[test]
    fn a_leave_key_closes_the_page_and_is_typed_after_the_draft() {
        let mut page = sample();
        page.leave_on = vec!["/".into()];
        let (mut store, mut layer) = opened(page);
        store.editor.set_text("fix the");
        let frames = answered(
            layer.handle_key(&press(KeyCode::Char('/')), &store),
            &mut store,
        );
        let [ClientFrame::UiResponse { response }] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        assert_eq!(response.answer, UiAnswer::Cancelled(true));
        assert_eq!(store.editor.text(), "fix the/");
        assert!(store.overlay.top().is_none());
    }

    #[test]
    fn a_page_without_leave_keys_leaves_the_draft_alone_on_a_slash() {
        let (mut store, mut layer) = opened(sample());
        store.editor.set_text("fix the");
        answered(
            layer.handle_key(&press(KeyCode::Char('/')), &store),
            &mut store,
        );
        assert_eq!(store.editor.text(), "fix the");
        assert!(store.overlay.top().is_some());
    }

    #[test]
    fn page_wide_keys_apply_only_when_no_row_declares_keys() {
        let mut page = sample();
        for section in &mut page.sections {
            for row in &mut section.rows {
                row.keys.clear();
            }
        }
        page.keys = vec!["e".to_string()];
        let (mut store, mut layer) = opened(page);
        let frames = answered(
            layer.handle_key(&press(KeyCode::Char('e')), &store),
            &mut store,
        );
        let [ClientFrame::UiResponse { response }] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        assert_eq!(response.key.as_deref(), Some("e"));
    }

    #[test]
    fn initial_id_selects_its_row_and_clicks_select_but_double_clicks_open() {
        let mut page = sample();
        page.initial_id = Some("b".to_string());
        let (mut store, mut layer) = opened(page);
        assert_eq!(layer.selected(), 1);
        let (_, view) = draw(&store, &layer, 90, 24);
        let (target, pos) = row_region(&view, 0);
        let click = layer.handle_pointer(
            &PointerEvent::Click {
                target: target.clone(),
                pos,
            },
            &store,
        );
        assert!(answered(click, &mut store).is_empty());
        assert_eq!(layer.selected(), 0);
        let double = layer.handle_pointer(&PointerEvent::DoubleClick { target, pos }, &store);
        let frames = answered(double, &mut store);
        let [ClientFrame::UiResponse { response }] = frames.as_slice() else {
            panic!("{frames:?}");
        };
        assert_eq!(response.answer, UiAnswer::Value("a".to_string()));
    }

    #[test]
    fn a_click_on_the_selected_row_only_selects_it() {
        let (mut store, mut layer) = opened(sample());
        let (_, view) = draw(&store, &layer, 90, 24);
        let (target, pos) = row_region(&view, 0);
        assert_eq!(layer.selected(), 0);
        // Two single clicks (more than the multi-click interval apart) on the selected row answer nothing.
        for _ in 0..2 {
            let click = layer.handle_pointer(
                &PointerEvent::Click {
                    target: target.clone(),
                    pos,
                },
                &store,
            );
            assert!(answered(click, &mut store).is_empty());
            assert!(store.overlay.top().is_some());
        }
        // A click outside the rows (the blocker) does nothing either.
        let outside = layer.handle_pointer(
            &PointerEvent::Click {
                target: Target::Blocker { layer: 99 },
                pos: Position::new(0, 0),
            },
            &store,
        );
        assert!(answered(outside, &mut store).is_empty());
        assert!(store.overlay.top().is_some());
    }

    #[test]
    fn the_wheel_moves_the_cursor() {
        let (store, mut layer) = opened(sample());
        let wheel = PointerEvent::Scroll {
            target: None,
            pos: Position::new(0, 0),
            dx: 0,
            dy: 1,
        };
        layer.handle_pointer(&wheel, &store);
        assert_eq!(layer.selected(), 1);
        // It never wraps past the last row.
        layer.handle_pointer(&wheel, &store);
        assert_eq!(layer.selected(), 1);
    }

    #[test]
    fn long_pages_window_around_the_cursor_with_a_position_label() {
        let (store, mut layer) = opened(long_page(40));
        for _ in 0..30 {
            layer.handle_key(&press(KeyCode::Down), &store);
            draw(&store, &layer, 80, 14);
        }
        let (buf, view) = draw(&store, &layer, 80, 14);
        let text = lines(&buf).join("\n");
        assert!(text.contains("› row 30"), "{text}");
        assert!(!text.contains("row 0 "));
        let shown = rows_in_view(&view);
        let first = shown.first().copied().expect("rows");
        let last = shown.last().copied().expect("rows");
        assert!(
            text.contains(&format!("{}–{}/40", first + 1, last + 1)),
            "{text}"
        );
        assert!(
            view.interact
                .regions()
                .iter()
                .any(|region| matches!(region.target, Target::LayerBody { .. }))
        );
    }

    #[test]
    fn the_window_scrolls_only_when_the_cursor_reaches_its_edge() {
        let (store, mut layer) = opened(long_page(40));
        let (_, view) = draw(&store, &layer, 80, 14);
        let first_window = rows_in_view(&view);
        let last = *first_window.last().expect("rows");
        assert!(last >= 3, "{first_window:?}");
        // Moving inside the window leaves it where it is.
        while layer.selected() + 1 < last {
            layer.handle_key(&press(KeyCode::Down), &store);
            let (_, view) = draw(&store, &layer, 80, 14);
            assert_eq!(rows_in_view(&view), first_window);
        }
        // From the edge on, each step moves the window one line and keeps the next row in view; it never re-centres.
        for _ in 0..5 {
            let top = layer.top.get();
            layer.handle_key(&press(KeyCode::Down), &store);
            let (_, view) = draw(&store, &layer, 80, 14);
            assert_eq!(layer.top.get(), top + 1);
            let shown = rows_in_view(&view);
            assert_eq!(
                shown.last().copied(),
                Some(layer.selected() + 1),
                "{shown:?}"
            );
        }
    }

    #[test]
    fn page_keys_move_by_the_rows_in_view() {
        let (store, mut layer) = opened(long_page(40));
        let (_, view) = draw(&store, &layer, 80, 14);
        let in_view = rows_in_view(&view).len();
        layer.handle_key(&press(KeyCode::PageDown), &store);
        assert_eq!(layer.selected(), in_view);
        draw(&store, &layer, 80, 14);
        layer.handle_key(&press(KeyCode::PageUp), &store);
        assert_eq!(layer.selected(), 0);
        layer.handle_key(&press(KeyCode::End), &store);
        assert_eq!(layer.selected(), 39);
    }

    #[test]
    fn explicit_hints_replace_the_derived_ones_and_narrow_widths_drop_the_least_important() {
        let mut page = sample();
        page.hints = Some(vec![
            PageHint("enter".into(), "go".into(), Some(0.0)),
            PageHint("x".into(), "extra".into(), Some(9.0)),
            PageHint("Escape".into(), "leave".into(), Some(0.0)),
        ]);
        let (store, layer) = opened(page);
        let (buf, _) = draw(&store, &layer, 90, 24);
        let text = lines(&buf).join("\n");
        // Keys print as key text (`formatKeyText`): `Escape` is `esc`.
        assert!(text.contains("enter go · x extra · esc leave"), "{text}");
        let hint = |key: &str, label: &str, rank: u8| Hint {
            key: key.into(),
            label: label.into(),
            rank,
        };
        let kept = fit_hints(
            vec![
                hint("enter", "go", 0),
                hint("x", "extra", 9),
                hint("esc", "leave", 0),
            ],
            20,
        );
        assert_eq!(
            kept.iter().map(|h| h.key.as_str()).collect::<Vec<_>>(),
            ["enter", "esc"]
        );
    }

    #[test]
    fn float_hint_ranks_keep_their_order_and_ties_as_list_ranks() {
        let hints = ranked_hints(
            vec![
                ("a".into(), "one".into(), 0.5),
                ("b".into(), "two".into(), 1.0e9),
                ("c".into(), "three".into(), 0.5),
                ("d".into(), "four".into(), 0.75),
            ],
            KeyPlatform::Unix,
        );
        let ranks: Vec<u8> = hints.iter().map(|hint| hint.rank).collect();
        assert_eq!(ranks, [0, 2, 0, 1]);
    }

    #[test]
    fn an_empty_page_has_no_enter_hint_and_enter_answers_nothing() {
        let (mut store, mut layer) = opened(request(json!({
            "id": "p3", "title": "Empty",
            "sections": [{"heading": "None", "rows": [], "empty": "No rows"}]
        })));
        let (buf, _) = draw(&store, &layer, 60, 12);
        let text = lines(&buf).join("\n");
        assert!(text.contains("No rows"));
        assert!(!text.contains("enter"));
        let outcome = layer.handle_key(&press(KeyCode::Enter), &store);
        assert!(answered(outcome, &mut store).is_empty());
        let wheel = PointerEvent::Scroll {
            target: None,
            pos: Position::new(0, 0),
            dx: 0,
            dy: 1,
        };
        assert!(answered(layer.handle_pointer(&wheel, &store), &mut store).is_empty());
        assert!(store.overlay.top().is_some());
    }

    #[test]
    fn terminal_controls_in_host_text_never_reach_the_buffer() {
        let (store, layer) = opened(request(json!({
            "id": "p4", "title": "T\u{1b}[31mitle",
            "sections": [{"heading": "H", "rows": [{"id": "x", "name": "na\u{7}me"}]}]
        })));
        let (buf, _) = draw(&store, &layer, 60, 12);
        let text = lines(&buf).join("\n");
        assert!(!text.contains('\u{1b}') && !text.contains('\u{7}'));
        assert!(text.contains("Title") && text.contains("name"), "{text}");
    }

    #[test]
    fn line_breaks_and_tabs_in_one_row_fields_keep_the_row_on_one_line() {
        let (store, layer) = opened(request(json!({
            "id": "p6", "title": "Two\nlines",
            "sections": [{"heading": "Head\ning", "rows": [
                {"id": "x", "name": "two\nlines", "badge": "o\tn", "tone": "success"},
                {"id": "y", "name": "plain", "badge": "off"}
            ]}]
        })));
        for width in [30u16, 60, 90] {
            let (buf, _) = draw(&store, &layer, width, 12);
            let all = lines(&buf);
            for line in &all {
                assert!(str_width(line) <= usize::from(width), "{width}: {line:?}");
            }
            let text = all.join("\n");
            assert!(
                text.contains("Two lines") && text.contains("Head ing"),
                "{text}"
            );
            let row = all
                .iter()
                .find(|line| line.contains("› two lines"))
                .expect("row");
            let other = all.iter().find(|line| line.contains("plain")).expect("row");
            // Both badges end in the same column.
            let end = |line: &str| str_width(line.trim_end().trim_end_matches('│').trim_end());
            assert!(row.contains("o n"), "{row}");
            assert_eq!(end(row), end(other), "{width}: {row:?} / {other:?}");
        }
    }

    #[test]
    fn facts_scroll_when_they_do_not_fit_and_every_row_is_in_view() {
        let facts: Vec<_> = (0..30)
            .map(|i| json!({"label": format!("k{i}"), "value": format!("v{i}")}))
            .collect();
        let (store, mut layer) = opened(request(json!({
            "id": "p5", "title": "Facts", "facts": facts,
            "sections": [{"heading": "A", "rows": [{"id": "x", "name": "one"}]}]
        })));
        let (buf, _) = draw(&store, &layer, 80, 16);
        let before = lines(&buf).join("\n");
        assert!(
            before.contains("k0  v0") && before.contains("/30 facts"),
            "{before}"
        );
        layer.handle_key(&press(KeyCode::PageDown), &store);
        let (buf, _) = draw(&store, &layer, 80, 16);
        let text = lines(&buf).join("\n");
        assert!(!text.contains("k0  v0"), "{text}");
        // The row stays selected: the page keys scrolled the facts, not the list.
        assert_eq!(layer.selected(), 0);
        assert!(text.contains("› one"));
    }

    #[test]
    fn the_selected_row_uses_the_selection_background_fill() {
        let theme = Theme::default();
        let fill = theme.bg(Token::SelectedBg);
        assert_ne!(
            fill,
            Color::Reset,
            "the default theme has a selection background"
        );
        let (store, layer) = opened(sample());
        let (buf, _) = draw(&store, &layer, 90, 24);
        let selected_y = (0..buf.area.height)
            .find(|&y| {
                let row: String = (0..buf.area.width).map(|x| buf[(x, y)].symbol()).collect();
                row.contains('›')
            })
            .expect("selected row");
        assert!(
            (0..buf.area.width).any(|x| buf[(x, selected_y)].bg == fill),
            "selected row should carry SelectedBg fill"
        );
    }

    #[test]
    fn the_layout_is_built_once_per_width_across_selection_changes() {
        let (store, mut layer) = opened(sample());
        let (buf1, _) = draw(&store, &layer, 90, 24);
        draw(&store, &layer, 90, 24);
        assert_eq!(layer.plan_builds.get(), 1);
        assert!(lines(&buf1).join("\n").contains("› "));

        // Up/Down selection movement reuses the cached Plan without rebuilding.
        layer.handle_key(&press(KeyCode::Down), &store);
        let (buf2, _) = draw(&store, &layer, 90, 24);
        assert_eq!(layer.plan_builds.get(), 1);
        assert_ne!(lines(&buf1), lines(&buf2), "cursor should move on screen");

        // Narrow width (< 72) builds once and wraps selected detail across selection moves without rebuilding.
        let (narrow1, _) = draw(&store, &layer, 60, 24);
        assert_eq!(layer.plan_builds.get(), 2);
        layer.handle_key(&press(KeyCode::Up), &store);
        let (narrow2, _) = draw(&store, &layer, 60, 24);
        assert_eq!(layer.plan_builds.get(), 2);
        assert_ne!(
            lines(&narrow1),
            lines(&narrow2),
            "narrow selection change should update cursor and wrapped detail in place"
        );

        // A theme change lays the page out again.
        let mut store = store;
        store.app.theme_rev += 1;
        draw(&store, &layer, 60, 24);
        assert_eq!(layer.plan_builds.get(), 3);
    }
}
