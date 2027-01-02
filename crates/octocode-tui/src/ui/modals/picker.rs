//! The engine shared by the pickers (model, thinking, session, tree, fork, settings, theme, hotkeys, commands):
//! a centred rounded frame, an optional header, the `⌕` search line (with the cursor, pastes and the `esc clears`
//! empty line of `list-view.ts`), rows of one or more lines with non-selectable headings between them, a window that
//! keeps the selection and one row of context in view, the ranked hint bar of `theme/hints.ts` with the `a–b/total`
//! position, and the registry regions (`ListRow` per item, one wheel body) every row needs.
//!
//! It leans on `list_kit::{modal_rect, frame}` only; the rest is here so a rewrite of the list kit
//! cannot change what a picker draws. Selection is an *item* index (not a row index): headings have no item.
//! Hint ranks follow `fitHints`: a lower rank is kept longer, ties drop the later hint, one hint always stays.

use crate::ui::design::Stress as _;
use std::cell::{Cell, RefCell};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, cmd};
use crate::store::{Action, OverlayAction, Store};
use crate::text::truncate_line;
use crate::theme::Token;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::interact::{Accepts, Region, Target};
use crate::ui::pointer::PointerEvent;

use super::list_kit::{VimStep, frame, modal_rect, vim_step};
pub use super::list_kit::{draw_lines, draw_search, hint, hint_line, key_text, move_key, position};

/// The widest picker (this keeps rows readable on a wide terminal).
pub const MAX_WIDTH: u16 = crate::ui::design::Overlay::Large.width();

/// Untrusted text (a message, label, name or path) as one row (`plainText`): every terminal control, bidi and
/// invisible character removed (`sanitizeTerminalText`), line breaks and tabs as spaces, trimmed.
pub fn plain(text: &str) -> String {
    crate::text::sanitize::sanitize_terminal_text(text)
        .replace(['\n', '\t'], " ")
        .trim()
        .to_string()
}

/// `↑/↓ move` with `rank` (`moveHint(rank)`).
pub fn move_hint(store: &Store, rank: u8) -> Hint {
    hint(move_key(store), "move", rank)
}

/// One drawn row: its lines and, for a selectable row, the item index it stands for.
#[derive(Debug, Clone, Default)]
pub struct PickRow {
    pub lines: Vec<Line<'static>>,
    pub item: Option<usize>,
    /// Spans of the first line drawn in the accent colour while the row is selected (`(span, bold)`), as
    /// `selectedText` paints a selected label.
    pub accent: Vec<(usize, bool)>,
    /// The column of its first line where the text that matters starts, after indentation and markers; with
    /// `RowsSpec::pan` the selected row's anchor decides how far the rows pan.
    pub anchor: usize,
    /// Lines the row takes; `lines` may stay empty when `RowsSpec::build` draws the row (only rows in view are
    /// built).
    pub height: usize,
}

impl PickRow {
    pub fn item(item: usize, lines: Vec<Line<'static>>) -> Self {
        Self {
            height: lines.len(),
            lines,
            item: Some(item),
            accent: Vec::new(),
            anchor: 0,
        }
    }

    /// An item whose `height` lines `RowsSpec::build` makes when it is in view.
    pub fn lazy(item: usize, height: usize) -> Self {
        Self {
            lines: Vec::new(),
            item: Some(item),
            accent: Vec::new(),
            anchor: 0,
            height,
        }
    }

    pub fn heading(line: Line<'static>) -> Self {
        Self {
            lines: vec![line],
            item: None,
            accent: Vec::new(),
            anchor: 0,
            height: 1,
        }
    }

    fn height(&self) -> usize {
        self.height.max(self.lines.len()).max(1)
    }
}

/// What a key did to a list's selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Nav {
    Moved,
    Confirm,
    Cancel,
    Other,
}

/// Applies the list keys (`tui.select.*`) to `selected` among `count` items. Moving clamps (Node wraps only in
/// autocomplete).
pub fn nav(store: &Store, key: &KeyEvent, selected: &mut usize, count: usize, page: usize) -> Nav {
    if key.kind == KeyEventKind::Release {
        return Nav::Other;
    }
    let last = count.saturating_sub(1);
    match store.keymap.command(KeyContext::List, key) {
        Some(cmd::SELECT_UP) => *selected = selected.saturating_sub(1),
        Some(cmd::SELECT_DOWN) => *selected = (*selected + 1).min(last),
        Some(cmd::SELECT_PAGE_UP) => *selected = selected.saturating_sub(page.max(1)),
        Some(cmd::SELECT_PAGE_DOWN) => *selected = (*selected + page.max(1)).min(last),
        Some(cmd::SELECT_HOME) => *selected = 0,
        Some(cmd::SELECT_END) => *selected = last,
        Some(cmd::SELECT_CONFIRM) => return Nav::Confirm,
        Some(cmd::SELECT_CANCEL) => return Nav::Cancel,
        _ => return Nav::Other,
    }
    Nav::Moved
}

/// Whether `key` is the list's cancel key (`tui.select.cancel`: Esc and Ctrl+C by default).
pub fn is_cancel(store: &Store, key: &KeyEvent) -> bool {
    key.kind != KeyEventKind::Release
        && store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL)
}

/// Vim keys of a list without a search line: `k`/`j` move, space confirms, `q` cancels.
pub fn vim(key: &KeyEvent, selected: &mut usize, count: usize) -> Nav {
    match vim_step(key, false) {
        Some(VimStep::Up) => *selected = selected.saturating_sub(1),
        Some(VimStep::Down) => *selected = (*selected + 1).min(count.saturating_sub(1)),
        Some(VimStep::Confirm) => return Nav::Confirm,
        Some(VimStep::Cancel) => return Nav::Cancel,
        None => return Nav::Other,
    }
    Nav::Moved
}

/// Types into `query` (a printable key appends, Backspace removes a grapheme). Returns whether it changed.
pub fn type_in(query: &mut String, key: &KeyEvent) -> bool {
    if key.kind == KeyEventKind::Release {
        return false;
    }
    match key.code {
        KeyCode::Backspace => {
            use unicode_segmentation::UnicodeSegmentation;
            match query.grapheme_indices(true).next_back() {
                Some((start, _)) => {
                    query.truncate(start);
                    true
                }
                None => false,
            }
        }
        KeyCode::Char(ch)
            if !ch.is_control()
                && !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            query.push(ch);
            true
        }
        _ => false,
    }
}

/// Appends a paste to `query` as one line of search text: line breaks and tabs become spaces, other
/// controls go. Returns whether it changed.
pub fn paste_into(query: &mut String, text: &str) -> bool {
    let line: String = crate::text::sanitize::sanitize_terminal_text(text)
        .chars()
        .map(|ch| {
            if matches!(ch, '\r' | '\n' | '\t') {
                ' '
            } else {
                ch
            }
        })
        .filter(|ch| !ch.is_control())
        .collect();
    if line.is_empty() {
        return false;
    }
    query.push_str(&line);
    true
}

/// The wheel moves the cursor one row (`dy` > 0 down), never wrapping.
pub fn wheel(event: &PointerEvent, selected: &mut usize, count: usize) -> bool {
    if let PointerEvent::Scroll { dy, .. } = event
        && *dy != 0
    {
        let next = i64::try_from(*selected).unwrap_or(0) + i64::from((*dy).signum());
        *selected = usize::try_from(next.max(0))
            .unwrap_or(0)
            .min(count.saturating_sub(1));
        return true;
    }
    false
}

/// The item a pointer event on a `ListRow` of `layer` names, with whether it was a repeated click.
pub fn row_click(event: &PointerEvent, layer: u64) -> Option<(usize, bool)> {
    match event {
        PointerEvent::Click {
            target:
                Target::ListRow {
                    layer: owner,
                    index,
                },
            ..
        } if *owner == layer => Some((*index, false)),
        PointerEvent::DoubleClick {
            target:
                Target::ListRow {
                    layer: owner,
                    index,
                },
            ..
        }
        | PointerEvent::TripleClick {
            target:
                Target::ListRow {
                    layer: owner,
                    index,
                },
            ..
        } if *owner == layer => Some((*index, true)),
        _ => None,
    }
}

/// The areas of a picker inside its frame.
#[derive(Debug, Clone, Copy)]
pub struct Areas {
    pub header: Rect,
    pub search: Rect,
    pub body: Rect,
    pub footer: Rect,
    pub hint: Rect,
}

/// What `open` lays out.
#[derive(Debug, Clone, Copy)]
pub struct FrameSpec<'a> {
    pub title: &'a str,
    /// Lines between the title and the search line.
    pub header_rows: u16,
    /// Lines between the body and the hint bar (a selected row's description).
    pub footer_rows: u16,
    pub search: bool,
    /// The body rows wanted; the frame shrinks to the terminal.
    pub content_rows: usize,
}

/// The inner width a picker frame leaves on a terminal `cols` wide (for text a source wraps before drawing).
pub fn inner_width(cols: u16) -> usize {
    let width = MAX_WIDTH.min(cols.saturating_sub(4)).max(cols.min(20));
    usize::from(width.saturating_sub(4))
}

/// Opens the frame and returns the inner areas.
pub fn open(ctx: &Ctx<'_>, area: Rect, spec: &FrameSpec<'_>, buf: &mut Buffer) -> Areas {
    let search_rows = u16::from(spec.search);
    let body = u16::try_from(spec.content_rows.max(1)).unwrap_or(u16::MAX);
    let wanted = body
        .saturating_add(spec.header_rows)
        .saturating_add(spec.footer_rows)
        .saturating_add(search_rows)
        .saturating_add(3);
    let rect = modal_rect(area, MAX_WIDTH, wanted);
    let inner = frame(ctx, rect, spec.title, Token::BorderAccent, buf);
    let header = Rect {
        height: spec.header_rows.min(inner.height),
        ..inner
    };
    let search_rect = Rect {
        y: header.bottom(),
        height: search_rows.min(inner.bottom().saturating_sub(header.bottom())),
        ..inner
    };
    let hint = Rect {
        y: inner.bottom().saturating_sub(1).max(inner.y),
        height: 1.min(inner.height),
        ..inner
    };
    let body_top = search_rect.bottom();
    let room = hint.y.saturating_sub(body_top);
    let footer_height = spec.footer_rows.min(room.saturating_sub(1));
    let body_rect = Rect {
        y: body_top,
        height: room.saturating_sub(footer_height),
        ..inner
    };
    let footer = Rect {
        y: body_rect.bottom(),
        height: footer_height,
        ..inner
    };
    Areas {
        header,
        search: search_rect,
        body: body_rect,
        footer,
        hint,
    }
}

/// The scroll state of a list, kept across frames (a render takes `&self`, so the cells are interior).
#[derive(Debug, Default)]
pub struct Window {
    /// The first row drawn.
    pub top: Cell<usize>,
    /// Items fully shown in the last draw (the page size of PageUp/PageDown).
    pub page: Cell<usize>,
    /// The first line's rectangle of the selected row drawn in the last frame (for inline field editing).
    pub selected_rect: Cell<Option<Rect>>,
}

/// What `draw_rows` draws.
pub struct RowsSpec<'a> {
    pub rows: &'a [PickRow],
    /// The selected item index.
    pub selected: usize,
    /// The owning layer (the `ListRow` and wheel targets).
    pub layer: u64,
    /// The selected row takes the `selectedBg` fill across the width (session and tree rows); otherwise the
    /// selection shows by the cursor and the row's `accent` spans (`listTheme`).
    pub fill: bool,
    /// The selected row is drawn bold (tree rows).
    pub bold: bool,
    /// A window that starts inside a group shows the group's heading again on its first line (model rows).
    pub sticky: bool,
    /// Draws a `PickRow::lazy` row in view: called with the row's index in `rows`.
    pub build: Option<&'a dyn Fn(usize) -> Vec<Line<'static>>>,
    /// The rows pan sideways together to keep the selected row's text (after its `anchor`) readable (tree rows).
    pub pan: bool,
}

impl<'a> RowsSpec<'a> {
    pub fn new(rows: &'a [PickRow], selected: usize, layer: u64) -> Self {
        Self {
            rows,
            selected,
            layer,
            fill: true,
            bold: false,
            sticky: false,
            build: None,
            pan: false,
        }
    }
}

/// The heading of the group `first` sits in, when `first` is an item below it.
fn sticky_heading(rows: &[PickRow], first: usize) -> Option<usize> {
    rows.get(first)?.item?;
    (0..first).rev().find(|index| rows[*index].item.is_none())
}

/// Draws the rows into `area` with the selection kept in view (with one row of context above and below when the area
/// has more than two lines, `list-view.ts` `visibleRange`); registers the wheel body and one `ListRow` region per item.
/// Returns the first and last item index drawn.
pub fn draw_rows(
    ctx: &Ctx<'_>,
    area: Rect,
    spec: &RowsSpec<'_>,
    window: &Window,
    buf: &mut Buffer,
    view: &mut ViewState,
) -> Option<(usize, usize)> {
    let rows = spec.rows;
    let layer = spec.layer;
    view.interact
        .add(Region::scrollable(area, Target::LayerBody { layer }).accepts(Accepts::SCROLL));
    let height = usize::from(area.height);
    if height == 0 || rows.is_empty() {
        window.page.set(1);
        window.selected_rect.set(None);
        return None;
    }
    window.selected_rect.set(None);
    let selected_row = rows.iter().position(|row| row.item == Some(spec.selected));
    let mut first = window.top.get().min(rows.len() - 1);
    if let Some(selected_row) = selected_row {
        let context = height > 2;
        let low = if context {
            (0..selected_row)
                .rev()
                .find(|index| rows[*index].item.is_some())
                .unwrap_or(selected_row)
        } else {
            selected_row
        };
        let high = if context {
            (selected_row + 1..rows.len())
                .find(|index| rows[*index].item.is_some())
                .unwrap_or(selected_row)
        } else {
            selected_row
        };
        if low < first {
            first = low;
            while first > 0 && rows[first - 1].item.is_none() {
                first -= 1;
            }
        }
        loop {
            let room = height
                .saturating_sub(usize::from(
                    spec.sticky && sticky_heading(rows, first).is_some(),
                ))
                .max(1);
            let used: usize = rows[first..=high.max(first)]
                .iter()
                .map(PickRow::height)
                .sum();
            if used <= room || first >= selected_row {
                break;
            }
            first += 1;
        }
    }
    window.top.set(first);
    let theme = ctx.theme;
    let width = usize::from(area.width);
    let line_rect = |y: usize| Rect {
        x: area.x,
        y: area.y + u16::try_from(y).unwrap_or(0),
        width: area.width,
        height: 1,
    };
    let mut y = 0usize;
    let scroll = if spec.pan {
        pan_scroll(rows, first, height, width, spec.selected)
    } else {
        0
    };
    if spec.sticky
        && let Some(heading) = sticky_heading(rows, first)
        && height > 1
        && let Some(line) = rows[heading].lines.first()
    {
        let mut spans = vec![Span::raw(" ")];
        spans.extend(line.spans.iter().cloned());
        let rect = line_rect(0);
        buf.set_line(
            rect.x,
            rect.y,
            &truncate_line(&Line::from(spans), width),
            rect.width,
        );
        y = 1;
    }
    let mut range: Option<(usize, usize)> = None;
    let mut shown_items = 0usize;
    for (index, row) in rows.iter().enumerate().skip(first) {
        let row_height = row.height();
        if y + row_height > height && y > 0 {
            break;
        }
        let is_selected = row.item.is_some() && row.item == Some(spec.selected);
        let built;
        let lines: &[Line<'static>] = match spec.build {
            Some(build) if row.lines.is_empty() && row.item.is_some() => {
                built = build(index);
                &built
            }
            _ => &row.lines,
        };
        for (offset, line) in lines.iter().enumerate() {
            if y + offset >= height {
                break;
            }
            let prefix = match row.item {
                Some(_) => crate::ui::list_row::cursor(theme, is_selected && offset == 0),
                None => Span::raw(" "),
            };
            let mut spans = vec![prefix];
            let panned;
            let line = if scroll > 0 {
                panned = skip_columns(line, scroll);
                &panned
            } else {
                line
            };
            if is_selected && offset == 0 {
                spans.extend(selected_spans(theme, line, &row.accent));
            } else {
                spans.extend(line.spans.iter().cloned());
            }
            let mut drawn = truncate_line(&Line::from(spans), width);
            let rect = line_rect(y + offset);
            if is_selected && offset == 0 {
                window.selected_rect.set(Some(rect));
            }
            if is_selected && spec.bold {
                drawn = drawn.patch_style(
                    ratatui::style::Style::default().emphasize(crate::ui::design::Emphasis::Strong),
                );
            }
            if is_selected && spec.fill {
                crate::ui::list_row::fill_selected(theme, buf, rect);
                drawn = drawn.patch_style(crate::ui::design::selected_row_style(theme));
            }
            buf.set_line(rect.x, rect.y, &drawn, rect.width);
        }
        if let Some(item) = row.item {
            let visible_lines = row_height.min(height - y);
            view.interact.add(crate::ui::list_row::region(
                Rect {
                    height: u16::try_from(visible_lines).unwrap_or(1),
                    ..line_rect(y)
                },
                Target::ListRow { layer, index: item },
            ));
            range = Some(range.map_or((item, item), |(low, _)| (low, item)));
            shown_items += 1;
        }
        y += row_height;
        if y >= height {
            break;
        }
    }
    window.page.set(shown_items.max(1));
    range
}

/// The empty-state line (`emptyState`): two columns in, muted, and the one key that recovers.
pub fn empty_line(ctx: &Ctx<'_>, text: &str, recover: Option<&str>) -> Line<'static> {
    let mut spans = vec![Span::styled(
        format!("  {text}"),
        ctx.theme.style(Token::Muted),
    )];
    if let Some(recover) = recover {
        spans.push(Span::styled(
            format!("{}{recover}", crate::theme::glyphs::set().sep),
            ctx.theme.style(Token::Muted),
        ));
    }
    Line::from(spans)
}

/// Where a `PickSource` wants the selection after one of its own keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Select {
    /// The first entry.
    First,
    /// The entry with this id; when it is gone, the source's `nearest`, else the first.
    Id(usize),
    PageUp,
    PageDown,
}

/// One row of a `PickSource`: an optional heading above it, its lines, and the id `confirm` receives.
#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub heading: Option<Line<'static>>,
    pub lines: Vec<Line<'static>>,
    pub id: usize,
    /// Spans of the first line painted in the accent colour while the entry is selected (`(span, bold)`).
    pub accent: Vec<(usize, bool)>,
    /// See [`PickRow::anchor`].
    pub anchor: usize,
}

impl Entry {
    pub fn new(id: usize, line: Line<'static>) -> Self {
        Self {
            heading: None,
            lines: vec![line],
            id,
            accent: Vec::new(),
            anchor: 0,
        }
    }

    /// The selected entry draws span `span` of its first line in bold accent (the label, `selectedText`).
    pub fn label(mut self, span: usize) -> Self {
        self.accent.push((span, true));
        self
    }
}

/// What a `PickerLayer` lists and does. State a picker keeps (a provider filter, a mode) lives in the source.
pub trait PickSource {
    fn title(&self, store: &Store) -> String;

    /// Lines above the search line.
    fn header(&self, _ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        Vec::new()
    }

    /// The search placeholder; `None` for a list without a search line (it then has vim keys).
    fn placeholder(&self) -> Option<&'static str> {
        Some("type to search")
    }

    /// The entries for `query`, in order; `None` while the data loads.
    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>>;

    /// A cheap fingerprint of the data `entries` reads, so the layer reuses the entries it built while nothing
    /// changed; `None` builds them on every call (small lists).
    fn stamp(&self, _store: &Store) -> Option<u64> {
        None
    }

    /// Lines under the list about the highlighted entry (`id`), such as a setting's description.
    fn detail(&self, _ctx: &Ctx<'_>, _id: Option<usize>) -> Vec<Line<'static>> {
        Vec::new()
    }

    /// The empty-state text and its recovery hint; with a query and no recovery the layer adds `esc clears`.
    fn empty(&self, _store: &Store, query: &str) -> (String, Option<String>) {
        if query.is_empty() {
            ("No items".to_string(), None)
        } else {
            (format!("No items match \"{}\"", query.trim()), None)
        }
    }

    /// The actions of confirming entry `id`.
    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action>;

    /// The selection moved to entry `id` (a live preview).
    /// Returns `(actions, changed)` where `changed` is `true` only when moving mutated source state
    /// that invalidates built entries.
    fn moved(&mut self, _id: usize, _store: &Store) -> (Vec<Action>, bool) {
        (Vec::new(), false)
    }

    /// Actions that run when the picker is cancelled (before it closes).
    fn cancelled(&mut self, _store: &Store) -> Vec<Action> {
        Vec::new()
    }

    /// Keys of its own, tried before the list keys; `Some` consumes the key. `current` is the entry id highlighted.
    fn key(
        &mut self,
        _key: &KeyEvent,
        _store: &Store,
        _current: Option<usize>,
        _query: &str,
    ) -> Option<Vec<Action>> {
        None
    }

    fn hints(&self, store: &Store, has_rows: bool, query: &str) -> Vec<Hint>;

    /// The entry position selected when the data first arrives.
    fn initial(&self, _store: &Store, _entries: &[Entry]) -> usize {
        0
    }

    /// Where the selection goes after the last handled key changed what the list shows.
    fn take_select(&mut self) -> Option<Select> {
        None
    }

    /// Whether confirming closes the picker.
    fn closes_on_confirm(&self) -> bool {
        true
    }

    /// Whether a click on the selected row confirms it (`clickConfirms`); settings rows only select.
    fn click_confirms(&self) -> bool {
        true
    }

    /// Whether the selected row takes the full-width `selectedBg` / `REVERSED` fill (`list_row`).
    fn fill_selected(&self) -> bool {
        true
    }

    /// Whether the selected row's entire text is drawn bold (tree rows).
    fn bold_selected(&self) -> bool {
        false
    }

    /// Called at the start of `PickerLayer::render` with the actual render `area.width`, so sources size against
    /// `area.width` instead of `store.app.cols`.
    fn render_width(&self, _area_width: u16) {}

    /// Draws an active inline field editor (`LineInput`) and anchors `view.cursor` when `editing()` is true.
    fn draw_edit(
        &self,
        _ctx: &Ctx<'_>,
        _selected_row: Option<Rect>,
        _footer: Rect,
        _buf: &mut Buffer,
        _view: &mut ViewState,
    ) {
    }

    /// Whether the rows pan sideways to keep the selected row's text readable (tree rows).
    fn pan_rows(&self) -> bool {
        false
    }

    /// Whether a window that starts inside a group repeats the group's heading (model rows).
    fn sticky_headings(&self) -> bool {
        false
    }

    /// The query changed. `true` keeps the highlighted entry when it is still listed (`typeKeepingSelection`);
    /// `false` highlights the best match.
    fn query_changed(&mut self) -> bool {
        false
    }

    /// The position to select when the entry with `id` is no longer listed (`Select::Id`).
    fn nearest(&self, _store: &Store, _entries: &[Entry], _id: usize) -> Option<usize> {
        None
    }

    /// Whether an input of the source's own (a tree label, a setting's value) has the focus: it takes every key first
    /// (the cancel key closes it instead of clearing the search) and every paste, and the mouse does nothing.
    fn editing(&self) -> bool {
        false
    }

    /// Text pasted while `editing`.
    fn paste(&mut self, _text: &str) {}
}

/// `text` cut to at most `max` UTF-16 code units, the length the host's schema counts (`maxLength`).
pub fn cap_utf16(text: &str, max: usize) -> String {
    let mut used = 0usize;
    text.chars()
        .take_while(|ch| {
            used += ch.len_utf16();
            used <= max
        })
        .collect()
}

/// The entries a layer built and what they were built from.
struct Built {
    query: String,
    epoch: u64,
    stamp: u64,
    /// The theme revision of a draw; `None` when built for key handling only (the default theme's styles).
    theme_rev: Option<u64>,
    entries: Option<Vec<Entry>>,
    rows: Vec<PickRow>,
}

/// Columns the viewport rows pan left (`renderHorizontalViewport`): none until the selected row's anchor lies too far
/// right to show some of its text, then enough to bring the anchor near the left edge, never past the widest row.
fn pan_scroll(
    rows: &[PickRow],
    first: usize,
    height: usize,
    width: usize,
    selected: usize,
) -> usize {
    const GUTTER: usize = crate::ui::design::space::INDENT;
    const MIN_ANCHOR_CONTENT: usize = 4;
    const MAX_ANCHOR_CONTENT: usize = 20;
    const MIN_CONTEXT: usize = 2;
    const MAX_CONTEXT: usize = 12;
    let viewport = width.saturating_sub(GUTTER);
    let mut widest = 0usize;
    let mut anchor = None;
    let mut used = 0usize;
    for row in rows.iter().skip(first) {
        let row_height = row.height();
        if used + row_height > height && used > 0 {
            break;
        }
        if row.item.is_some() {
            widest = widest.max(row.lines.first().map_or(0, crate::text::line_width));
            if row.item == Some(selected) {
                anchor = Some(row.anchor);
            }
        }
        used += row_height;
        if used >= height {
            break;
        }
    }
    let max_scroll = widest.saturating_sub(viewport);
    let Some(anchor) = anchor.filter(|_| max_scroll > 0) else {
        return 0;
    };
    let visible = (viewport / 3).clamp(MIN_ANCHOR_CONTENT, MAX_ANCHOR_CONTENT);
    if anchor <= viewport.saturating_sub(visible) {
        return 0;
    }
    let context = (viewport / 4).clamp(MIN_CONTEXT, MAX_CONTEXT);
    max_scroll.min(anchor.saturating_sub(context))
}

/// `line` without its first `columns` cells. A wide character cut in half leaves a blank in its place.
fn skip_columns(line: &Line<'static>, columns: usize) -> Line<'static> {
    use unicode_segmentation::UnicodeSegmentation;
    let mut skipped = 0usize;
    let mut spans = Vec::with_capacity(line.spans.len());
    for span in &line.spans {
        let mut kept = String::new();
        for grapheme in span.content.graphemes(true) {
            let width = crate::text::str_width(grapheme);
            if skipped >= columns {
                kept.push_str(grapheme);
            } else if skipped + width > columns {
                kept.push_str(&" ".repeat(skipped + width - columns));
                skipped += width;
            } else {
                skipped += width;
            }
        }
        if !kept.is_empty() {
            spans.push(Span::styled(kept, span.style));
        }
    }
    Line::from(spans)
}

/// The spans of a selected row's first line: the accented spans take the selected-row gradient (the flat accent where
/// the terminal has none), the others keep their style.
fn selected_spans(
    theme: &crate::theme::Theme,
    line: &Line<'static>,
    accent: &[(usize, bool)],
) -> Vec<Span<'static>> {
    let mut spans = Vec::with_capacity(line.spans.len());
    for (index, span) in line.spans.iter().enumerate() {
        match accent.iter().find(|(target, _)| *target == index) {
            Some(&(_, bold)) => {
                let base = if bold {
                    Style::default().emphasize(crate::ui::design::Emphasis::Strong)
                } else {
                    Style::default()
                };
                spans.extend(theme.selected_spans(&span.content, base));
            }
            None => spans.push(span.clone()),
        }
    }
    spans
}

/// A complete picker layer around a `PickSource`.
pub struct PickerLayer<S> {
    pub id: u64,
    pub source: S,
    pub query: String,
    pub selected: usize,
    initialized: bool,
    window: Window,
    /// Bumped whenever the source may have changed (any call that takes it mutably).
    epoch: u64,
    built: RefCell<Option<Built>>,
    /// The theme and its revision at the last draw, so key handling builds rows exactly as the next frame will.
    last_theme: RefCell<Option<(crate::theme::Theme, u64)>>,
    /// The last draw left no row for the body: a dialog the user cannot see takes no key but the cancel key.
    body_hidden: Cell<bool>,
}

impl<S: PickSource> PickerLayer<S> {
    pub fn new(id: u64, source: S) -> Self {
        Self {
            id,
            source,
            query: String::new(),
            selected: 0,
            initialized: false,
            window: Window::default(),
            epoch: 0,
            built: RefCell::new(None),
            last_theme: RefCell::new(None),
            body_hidden: Cell::new(false),
        }
    }

    fn rows_of(entries: &[Entry]) -> Vec<PickRow> {
        let mut rows = Vec::new();
        for (position, entry) in entries.iter().enumerate() {
            if let Some(heading) = &entry.heading {
                rows.push(PickRow::heading(heading.clone()));
            }
            let mut row = PickRow::item(position, entry.lines.clone());
            row.accent = entry.accent.clone();
            row.anchor = entry.anchor;
            rows.push(row);
        }
        rows
    }

    /// Runs `f` on the entries and rows for the current query, building them only when the query, the source or the
    /// data changed. `ctx` is a draw's (`themed`) or `None` for key handling, which needs only ids.
    fn with_built<R>(
        &self,
        store: &Store,
        ctx: Option<&Ctx<'_>>,
        f: impl FnOnce(Option<&[Entry]>, &[PickRow]) -> R,
    ) -> R {
        let stamp = self.source.stamp(store);
        if let Some(ctx) = ctx {
            let rev = ctx.store.app.theme_rev;
            let mut last = self.last_theme.borrow_mut();
            if last.as_ref().is_none_or(|(_, seen)| *seen != rev) {
                *last = Some((ctx.theme.clone(), rev));
            }
        }
        // Key handling reuses the drawn theme while it is current; before the first draw it builds with the plain one.
        let remembered = self
            .last_theme
            .borrow()
            .as_ref()
            .filter(|(_, rev)| *rev == store.app.theme_rev)
            .cloned();
        let theme_rev = match (ctx, &remembered) {
            (Some(ctx), _) => Some(ctx.store.app.theme_rev),
            (None, Some((_, rev))) => Some(*rev),
            (None, None) => None,
        };
        let fresh = {
            let built = self.built.borrow();
            match (built.as_ref(), stamp) {
                (Some(built), Some(stamp)) => {
                    built.query == self.query
                        && built.epoch == self.epoch
                        && built.stamp == stamp
                        && (theme_rev.is_none() || built.theme_rev == theme_rev)
                }
                _ => false,
            }
        };
        if !fresh {
            let entries = match ctx {
                Some(ctx) => self.source.entries(ctx, &self.query),
                None => {
                    let theme = remembered.map_or_else(
                        || crate::theme::Theme::plain(crate::theme::ColorMode::NoColor),
                        |(theme, _)| theme,
                    );
                    let ctx = Ctx::new(store, &theme, store.now, 0.0);
                    self.source.entries(&ctx, &self.query)
                }
            };
            let rows = entries.as_deref().map(Self::rows_of).unwrap_or_default();
            *self.built.borrow_mut() = Some(Built {
                query: self.query.clone(),
                epoch: self.epoch,
                stamp: stamp.unwrap_or(0),
                theme_rev,
                entries,
                rows,
            });
        }
        let built = self.built.borrow();
        match built.as_ref() {
            Some(built) => f(built.entries.as_deref(), &built.rows),
            None => f(None, &[]),
        }
    }

    fn close(&self) -> Action {
        Action::Overlay(OverlayAction::Close(self.id))
    }

    fn current(&self, store: &Store) -> Option<usize> {
        self.with_built(store, None, |entries, _| {
            entries
                .and_then(|entries| entries.get(self.selected))
                .map(|entry| entry.id)
        })
    }

    fn confirm_selected(&mut self, store: &Store) -> KeyOutcome {
        let Some(id) = self.current(store) else {
            return KeyOutcome::consumed();
        };
        let mut actions = self.source.confirm(id, store);
        self.epoch += 1;
        if self.source.closes_on_confirm() {
            actions.push(self.close());
        } else if let Some(select) = self.source.take_select() {
            // A confirm that shows other rows (a submenu) says where the selection goes.
            self.apply_select(select, store);
        }
        KeyOutcome::Consumed(actions)
    }

    fn after_move(&mut self, store: &Store) -> KeyOutcome {
        self.after_move_with(store, Vec::new())
    }

    fn after_move_with(&mut self, store: &Store, mut actions: Vec<Action>) -> KeyOutcome {
        if let Some(id) = self.current(store) {
            let (more, changed) = self.source.moved(id, store);
            actions.extend(more);
            if changed {
                self.epoch += 1;
            }
        }
        KeyOutcome::Consumed(actions)
    }

    fn apply_select(&mut self, select: Select, store: &Store) {
        let page = self.window.page.get().max(1);
        let selected = self.selected;
        let next = self.with_built(store, None, |entries, _| {
            let entries = entries.unwrap_or_default();
            let last = entries.len().saturating_sub(1);
            match select {
                Select::First => 0,
                Select::Id(id) => entries
                    .iter()
                    .position(|entry| entry.id == id)
                    .or_else(|| self.source.nearest(store, entries, id))
                    .unwrap_or(0),
                Select::PageUp => selected.saturating_sub(page),
                Select::PageDown => (selected + page).min(last),
            }
        });
        self.selected = next;
    }

    /// The query changed (typed, erased, pasted or cleared): keep the highlighted entry or take the best match.
    fn query_edited(&mut self, store: &Store, before: Option<usize>) {
        let keep = self.source.query_changed();
        self.epoch += 1;
        self.selected = 0;
        if keep && let Some(id) = before {
            self.apply_select(Select::Id(id), store);
        }
    }

    fn cancel(&mut self, store: &Store) -> KeyOutcome {
        let mut actions = self.source.cancelled(store);
        self.epoch += 1;
        actions.push(self.close());
        KeyOutcome::Consumed(actions)
    }

    fn count(&self, store: &Store) -> usize {
        self.with_built(store, None, |entries, _| entries.map_or(0, <[Entry]>::len))
    }
}

impl<S: PickSource> Component for PickerLayer<S> {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        // A modal draws over the whole screen; the root never asks a layer for its height.
        20
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        self.source.render_width(area.width);
        let header = self.source.header(ctx);
        let placeholder = self.source.placeholder();
        let title = self.source.title(ctx.store);
        let editing = self.source.editing();
        self.with_built(ctx.store, Some(ctx), |entries, rows| {
            let total = entries.map_or(0, <[Entry]>::len);
            let selected = self.selected.min(total.saturating_sub(1));
            let content: usize = rows.iter().map(PickRow::height).sum();
            let detail = self.source.detail(
                ctx,
                entries
                    .and_then(|entries| entries.get(selected))
                    .map(|entry| entry.id),
            );
            let spec = FrameSpec {
                title: &title,
                header_rows: u16::try_from(header.len()).unwrap_or(0),
                footer_rows: u16::try_from(detail.len()).unwrap_or(0),
                search: placeholder.is_some(),
                content_rows: content.clamp(1, 14),
            };
            let areas = open(ctx, area, &spec, buf);
            self.body_hidden.set(areas.body.height == 0);
            draw_lines(areas.header, &header, buf);
            draw_lines(areas.footer, &detail, buf);
            if let Some(placeholder) = placeholder {
                if editing {
                    draw_lines(
                        areas.search,
                        &[super::list_kit::search_line(ctx, &self.query, placeholder)],
                        buf,
                    );
                } else {
                    draw_search(ctx, areas.search, &self.query, placeholder, buf, view);
                }
            }
            let mut range = None;
            match entries {
                None => draw_lines(
                    areas.body,
                    &[crate::ui::design::loading_line(
                        ctx,
                        2,
                        &format!("Loading{}", crate::theme::glyphs::set().ellipsis),
                    )],
                    buf,
                ),
                Some([]) => {
                    let (text, recover) = self.source.empty(ctx.store, &self.query);
                    let recover = recover.or_else(|| {
                        (placeholder.is_some() && !self.query.is_empty())
                            .then(|| "esc clears".to_string())
                    });
                    draw_lines(
                        areas.body,
                        &[empty_line(ctx, &text, recover.as_deref())],
                        buf,
                    );
                }
                Some(_) => {
                    let spec = RowsSpec {
                        fill: self.source.fill_selected(),
                        bold: self.source.bold_selected(),
                        sticky: self.source.sticky_headings(),
                        pan: self.source.pan_rows(),
                        ..RowsSpec::new(rows, selected, self.id)
                    };
                    range = draw_rows(ctx, areas.body, &spec, &self.window, buf, view);
                }
            }
            if editing {
                view.cursor = None;
                self.source.draw_edit(
                    ctx,
                    self.window.selected_rect.get(),
                    areas.footer,
                    buf,
                    view,
                );
            }
            let mut hints = self.source.hints(ctx.store, total > 0, &self.query);
            // With a filter typed the first cancel press only clears it.
            if !editing && !self.query.is_empty() {
                let cancel = key_text(ctx.store, cmd::SELECT_CANCEL);
                for hint in hints.iter_mut().filter(|hint| hint.key == cancel) {
                    hint.label = "clear".to_string();
                }
            }
            draw_lines(
                areas.hint,
                &[hint_line(
                    ctx,
                    &hints,
                    usize::from(areas.hint.width),
                    position(range, total).as_deref(),
                )],
                buf,
            );
        });
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<std::time::Duration> {
        let loading = self.with_built(ctx.store, None, |entries, _| entries.is_none());
        loading
            .then(|| crate::ui::design::loader_frame_in(ctx, crate::theme::glyphs::Family::Braille))
            .flatten()
    }
}

impl<S: PickSource> Layer for PickerLayer<S> {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        if self.body_hidden.get() {
            return if is_cancel(store, key) {
                self.cancel(store)
            } else {
                KeyOutcome::consumed()
            };
        }
        let count = self.count(store);
        self.selected = self.selected.min(count.saturating_sub(1));
        let searchable = self.source.placeholder().is_some();
        // The cancel key clears a typed query before it cancels; an open input of the source closes
        // first.
        if searchable && !self.source.editing() && is_cancel(store, key) && !self.query.is_empty() {
            let before = self.current(store);
            self.query.clear();
            self.query_edited(store, before);
            return KeyOutcome::consumed();
        }
        let current = self.current(store);
        if let Some(actions) = self.source.key(key, store, current, &self.query) {
            self.epoch += 1;
            if let Some(select) = self.source.take_select() {
                self.apply_select(select, store);
                return self.after_move_with(store, actions);
            }
            return KeyOutcome::Consumed(actions);
        }
        let page = self.window.page.get();
        let before = self.selected;
        match nav(store, key, &mut self.selected, count, page) {
            Nav::Moved if self.selected != before => return self.after_move(store),
            Nav::Moved => return KeyOutcome::consumed(),
            Nav::Confirm => return self.confirm_selected(store),
            Nav::Cancel => return self.cancel(store),
            Nav::Other => {}
        }
        if searchable {
            if type_in(&mut self.query, key) {
                self.query_edited(store, current);
            }
        } else {
            match vim(key, &mut self.selected, count) {
                Nav::Moved if self.selected != before => return self.after_move(store),
                Nav::Confirm => return self.confirm_selected(store),
                Nav::Cancel => return self.cancel(store),
                Nav::Moved | Nav::Other => {}
            }
        }
        KeyOutcome::consumed()
    }

    fn handle_pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        if self.source.editing() {
            return KeyOutcome::consumed();
        }
        let count = self.count(store);
        if let Some((item, repeated)) = row_click(event, self.id) {
            if item >= count {
                return KeyOutcome::consumed();
            }
            // A click selects; a click on the selected row confirms where the list allows it (`clickConfirms`).
            let was_selected = item == self.selected;
            self.selected = item;
            if self.source.click_confirms() && (was_selected || repeated) {
                return self.confirm_selected(store);
            }
            if was_selected {
                return KeyOutcome::consumed();
            }
            return self.after_move(store);
        }
        let before = self.selected;
        if wheel(event, &mut self.selected, count) && self.selected != before {
            return self.after_move(store);
        }
        KeyOutcome::consumed()
    }

    fn handle_paste(&mut self, text: &str, store: &Store) -> KeyOutcome {
        if self.source.editing() {
            self.source.paste(text);
            self.epoch += 1;
        } else if self.source.placeholder().is_some() {
            let before = self.current(store);
            if paste_into(&mut self.query, text) {
                self.query_edited(store, before);
            }
        }
        KeyOutcome::consumed()
    }

    fn sync(&mut self, store: &Store) {
        if self.initialized {
            return;
        }
        let initial = self.with_built(store, None, |entries, _| {
            entries.map(|entries| {
                self.source
                    .initial(store, entries)
                    .min(entries.len().saturating_sub(1))
            })
        });
        if let Some(initial) = initial {
            self.initialized = true;
            self.selected = initial;
        }
    }
}

/// A fingerprint helper for `PickSource::stamp`.
pub fn stamp_of(parts: impl IntoIterator<Item = impl std::hash::Hash>) -> u64 {
    use std::hash::Hasher;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for part in parts {
        part.hash(&mut hasher);
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use ratatui::layout::Position;

    use super::testing::{draw, key, screen};
    use super::*;
    use crate::text::str_width;
    use ratatui::style::Modifier;

    fn text(line: &Line<'static>) -> String {
        line.spans.iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn hint_bar_drops_the_highest_rank_first_and_keeps_one_hint() {
        let store = Store::new();
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        // The model picker's hints (`pickerHints`): equal ranks drop the later one first.
        let hints = [
            hint("↑/↓", "move", 1),
            hint("enter", "switch", 1),
            hint("esc", "cancel", 0),
        ];
        assert_eq!(
            text(&hint_line(&ctx, &hints, 80, None)),
            "↑/↓ move · enter switch · esc cancel"
        );
        assert_eq!(
            text(&hint_line(&ctx, &hints, 22, None)),
            "↑/↓ move · esc cancel"
        );
        let narrowest = text(&hint_line(&ctx, &hints, 5, None));
        assert!(
            narrowest.starts_with("esc") && str_width(&narrowest) <= 5,
            "{narrowest}"
        );
    }

    #[test]
    fn hint_keys_are_dim_and_verbs_muted() {
        let store = Store::new();
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let line = hint_line(&ctx, &[hint("enter", "select", 0)], 40, None);
        assert_eq!(line.spans[0].style, theme.style(Token::Dim));
        assert_eq!(line.spans[1].style, theme.style(Token::Muted));
    }

    #[test]
    fn typing_removes_whole_graphemes() {
        let mut query = String::from("a👍🏽");
        assert!(type_in(
            &mut query,
            &KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE)
        ));
        assert_eq!(query, "a");
        assert!(type_in(
            &mut query,
            &KeyEvent::new(KeyCode::Char('日'), KeyModifiers::NONE)
        ));
        assert_eq!(query, "a日");
        assert!(!type_in(
            &mut query,
            &KeyEvent::new(KeyCode::Char('x'), KeyModifiers::CONTROL)
        ));
    }

    #[test]
    fn plain_text_drops_controls_bidi_and_line_breaks() {
        assert_eq!(plain("  a\u{1b}[31mred\u{1b}[0m\nb\u{202e}c\t "), "ared bc");
    }

    /// A searchable source over fixed words; `keep` keeps the selection across query edits.
    struct Words {
        words: Vec<&'static str>,
        keep: bool,
        confirmed: Vec<usize>,
    }

    impl PickSource for Words {
        fn title(&self, _store: &Store) -> String {
            "Words".into()
        }
        fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
            Some(
                self.words
                    .iter()
                    .enumerate()
                    .filter(|(_, word)| word.contains(query))
                    .map(|(id, word)| {
                        Entry::new(
                            id,
                            Line::from(Span::styled(
                                word.to_string(),
                                ctx.theme.style(Token::Text),
                            )),
                        )
                        .label(0)
                    })
                    .collect(),
            )
        }
        fn confirm(&mut self, id: usize, _store: &Store) -> Vec<Action> {
            self.confirmed.push(id);
            Vec::new()
        }
        fn hints(&self, _store: &Store, _has_rows: bool, _query: &str) -> Vec<Hint> {
            vec![hint("esc", "cancel", 0)]
        }
        fn query_changed(&mut self) -> bool {
            self.keep
        }
    }

    fn words(keep: bool) -> PickerLayer<Words> {
        let mut layer = PickerLayer::new(
            1,
            Words {
                words: vec!["alpha", "beta", "alphabet", "gamma"],
                keep,
                confirmed: Vec::new(),
            },
        );
        layer.sync(&Store::new());
        layer
    }

    #[test]
    fn ctrl_c_clears_a_query_before_it_cancels() {
        let store = Store::new();
        let mut layer = words(false);
        super::testing::typed(&mut layer, &store, "al");
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert_eq!(layer.handle_key(&ctrl_c, &store), KeyOutcome::consumed());
        assert!(layer.query.is_empty());
        assert_eq!(
            layer.handle_key(&ctrl_c, &store),
            KeyOutcome::Consumed(vec![Action::Overlay(OverlayAction::Close(1))])
        );
    }

    #[test]
    fn a_picker_with_no_visible_rows_takes_no_key_but_cancel() {
        let store = Store::new();
        let mut layer = words(false);
        // Too short for a body: the frame, search line and hint bar take every row.
        let (rows, _) = draw(&layer, &store, 40, 5);
        assert!(!screen(&rows).contains("alpha"), "{}", screen(&rows));
        super::testing::typed(&mut layer, &store, "al");
        assert!(layer.query.is_empty(), "typing edits nothing the user sees");
        let enter = KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(layer.handle_key(&enter, &store), KeyOutcome::consumed());
        assert!(
            layer.source.confirmed.is_empty(),
            "no row is confirmed unseen"
        );
        let esc = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(
            layer.handle_key(&esc, &store),
            KeyOutcome::Consumed(vec![Action::Overlay(OverlayAction::Close(1))])
        );
        // Room again: keys work.
        draw(&layer, &store, 40, 12);
        super::testing::typed(&mut layer, &store, "al");
        assert_eq!(layer.query, "al");
    }

    #[test]
    fn a_paste_searches_as_one_line_and_a_modal_never_passes_it_on() {
        let store = Store::new();
        let mut layer = words(false);
        assert_eq!(
            layer.handle_paste("alp\nha\u{1b}[2J", &store),
            KeyOutcome::consumed()
        );
        assert_eq!(layer.query, "alp ha");
        layer.query.clear();
        layer.handle_paste("bet", &store);
        let (rows, _) = draw(&layer, &store, 40, 12);
        let shown = screen(&rows);
        assert!(
            shown.contains("beta") && !shown.contains("gamma"),
            "{shown}"
        );
    }

    #[test]
    fn a_click_selects_and_a_click_on_the_selected_row_confirms() {
        let store = Store::new();
        let mut layer = words(false);
        let click = |index| PointerEvent::Click {
            target: Target::ListRow { layer: 1, index },
            pos: Position::new(0, 0),
        };
        layer.handle_pointer(&click(2), &store);
        assert_eq!(layer.selected, 2);
        assert!(layer.source.confirmed.is_empty());
        layer.handle_pointer(&click(2), &store);
        assert_eq!(layer.source.confirmed, vec![2]);
        // A row past the list is ignored.
        layer.handle_pointer(&click(9), &store);
        assert_eq!(layer.selected, 2);
    }

    #[test]
    fn typing_keeps_the_highlighted_entry_when_the_source_asks() {
        let store = Store::new();
        let mut kept = words(true);
        kept.handle_key(&key(KeyCode::End), &store);
        kept.handle_key(&key(KeyCode::Up), &store);
        assert_eq!(kept.current(&store), Some(2));
        super::testing::typed(&mut kept, &store, "alpha");
        assert_eq!(kept.current(&store), Some(2), "alphabet stays highlighted");
        let mut best = words(false);
        best.handle_key(&key(KeyCode::End), &store);
        super::testing::typed(&mut best, &store, "a");
        assert_eq!(best.selected, 0);
    }

    #[test]
    fn the_selected_label_is_accent_bold_with_selected_bg_fill_and_the_empty_line_names_esc() {
        let store = Store::new();
        let theme = crate::theme::Theme::default();
        let mut layer = words(false);
        let (rows, view) = draw(&layer, &store, 40, 12);
        let at = rows
            .iter()
            .position(|row| row.contains("› alpha"))
            .expect("row");
        assert!(view.cursor.is_some(), "the search line owns the cursor");
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let area = Rect::new(0, 0, 40, 12);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        layer.render(&ctx, area, &mut buf, &mut view);
        let byte = rows[at].find("alpha").expect("label");
        let x = u16::try_from(str_width(&rows[at][..byte])).unwrap_or(0);
        let cell = &buf[(x, u16::try_from(at).unwrap_or(0))];
        assert_eq!(cell.fg, theme.style(Token::Accent).fg.unwrap_or_default());
        assert!(cell.modifier.contains(Modifier::BOLD));
        assert_eq!(
            cell.bg,
            theme.style(Token::SelectedBg).bg.unwrap_or_default()
        );
        super::testing::typed(&mut layer, &store, "zz");
        let (rows, _) = draw(&layer, &store, 60, 12);
        assert!(
            screen(&rows).contains("No items match \"zz\" · esc clears"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn the_window_keeps_one_row_of_context_below_the_selection() {
        let store = Store::new();
        let mut layer = PickerLayer::new(
            1,
            Words {
                words: vec!["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"],
                keep: false,
                confirmed: Vec::new(),
            },
        );
        layer.sync(&store);
        // A 9-line terminal leaves 3 body rows (the frame, the search line and the hint line take the rest).
        for _ in 0..4 {
            layer.handle_key(&key(KeyCode::Down), &store);
        }
        let (rows, _) = draw(&layer, &store, 30, 9);
        let shown = screen(&rows);
        let selected = rows
            .iter()
            .position(|row| row.contains("› a5"))
            .expect(&shown);
        assert!(
            rows.get(selected + 1).is_some_and(|row| row.contains("a6")),
            "{shown}"
        );
    }

    #[test]
    fn cursor_movement_reuses_built_cache_and_keeps_epoch_constant() {
        struct Counted {
            words: Vec<&'static str>,
            builds: Cell<usize>,
        }
        impl PickSource for Counted {
            fn title(&self, _store: &Store) -> String {
                "Counted".into()
            }
            fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
                self.builds.set(self.builds.get() + 1);
                Some(
                    self.words
                        .iter()
                        .enumerate()
                        .filter(|(_, word)| word.contains(query))
                        .map(|(id, word)| {
                            Entry::new(
                                id,
                                Line::from(Span::styled(
                                    word.to_string(),
                                    ctx.theme.style(Token::Text),
                                )),
                            )
                            .label(0)
                        })
                        .collect(),
                )
            }
            fn stamp(&self, _store: &Store) -> Option<u64> {
                Some(1)
            }
            fn confirm(&mut self, _id: usize, _store: &Store) -> Vec<Action> {
                Vec::new()
            }
            fn hints(&self, _store: &Store, _has_rows: bool, _query: &str) -> Vec<Hint> {
                vec![hint("esc", "cancel", 0)]
            }
        }

        let store = Store::new();
        let mut layer = PickerLayer::new(
            7,
            Counted {
                words: vec!["alpha", "beta", "gamma", "delta"],
                builds: Cell::new(0),
            },
        );
        layer.sync(&store);
        // First themed draw populates `self.built`.
        super::testing::draw(&layer, &store, 60, 16);
        let builds_after_draw = layer.source.builds.get();
        let epoch_after_draw = layer.epoch;

        layer.handle_key(&super::testing::key(KeyCode::Down), &store);
        assert_eq!(layer.selected, 1);
        assert_eq!(layer.epoch, epoch_after_draw);
        super::testing::draw(&layer, &store, 60, 16);
        assert_eq!(layer.source.builds.get(), builds_after_draw);

        layer.handle_key(&super::testing::key(KeyCode::Down), &store);
        assert_eq!(layer.selected, 2);
        assert_eq!(layer.epoch, epoch_after_draw);
        super::testing::draw(&layer, &store, 60, 16);
        assert_eq!(layer.source.builds.get(), builds_after_draw);

        layer.handle_key(&super::testing::key(KeyCode::Up), &store);
        assert_eq!(layer.selected, 1);
        assert_eq!(layer.epoch, epoch_after_draw);
        super::testing::draw(&layer, &store, 60, 16);
        assert_eq!(layer.source.builds.get(), builds_after_draw);
    }
}

#[cfg(test)]
pub mod testing {
    //! Rendering and key helpers for picker tests.

    use std::time::Instant;

    use ratatui::buffer::Buffer;
    use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::layout::Rect;

    use crate::store::Store;
    use crate::theme::Theme;
    use crate::ui::ViewState;
    use crate::ui::component::{Ctx, Layer};

    pub fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    pub fn ctrl(ch: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(ch), KeyModifiers::CONTROL)
    }

    pub fn typed(layer: &mut dyn Layer, store: &Store, text: &str) {
        for ch in text.chars() {
            layer.handle_key(&key(KeyCode::Char(ch)), store);
        }
    }

    /// The layer drawn on a `width` x `height` terminal: its text rows and the view (for regions).
    pub fn draw(
        layer: &dyn Layer,
        store: &Store,
        width: u16,
        height: u16,
    ) -> (Vec<String>, ViewState) {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 1_700_000_000_000.0);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        layer.render(&ctx, area, &mut buf, &mut view);
        let rows = (0..height)
            .map(|y| {
                let mut row = String::new();
                let mut x = 0;
                while x < width {
                    let symbol = buf[(x, y)].symbol();
                    row.push_str(symbol);
                    // A wide glyph covers the cells after it.
                    x += u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
                }
                row.trim_end().to_string()
            })
            .collect();
        (rows, view)
    }

    pub fn screen(rows: &[String]) -> String {
        rows.join("\n")
    }
}
