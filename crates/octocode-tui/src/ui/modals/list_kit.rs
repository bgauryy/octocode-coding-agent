//! The list kit the dialogs are built on: a centred rounded frame, list rows with a `›` cursor, a `⌕` search line, vim
//! keys while there is no search, numbered rows, label columns, a windowed list with an `a–b/total` foot, ranked hints
//! and rows registered as `Target::ListRow`. Ports `packages/tui/src/components/list-view.ts`,
//! `modes/interactive/components/list-kit.ts` and the ranked hint bar of `theme/hints.ts`. The pickers draw with their
//! own engine in `picker.rs` and share only the frame and the hint helpers.
//!
//! - Keys come from the keymap (`tui.select.*`). Without a search line `k`/`j` move, space confirms and `q` cancels
//!   (`list-view.ts:handleInput`); with one, printable keys type and Esc clears the query before it cancels.
//! - The wheel moves the cursor one row and never wraps; a click selects a row and a click on the selected row
//!   confirms where the list allows it (a safe-answer list such as a confirmation only selects).

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::{Position, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Widget};
use unicode_segmentation::UnicodeSegmentation;

use crate::keymap::{KeyContext, cmd, format_key_text};
use crate::store::Store;
use crate::text::{line_width, spans_width, str_width, truncate_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Ctx, Hint};
use crate::ui::interact::{Accepts, HoverStyle, Region, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState};

/// What a vim key asks of a list without a search line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VimStep {
    Up,
    Down,
    Confirm,
    Cancel,
}

/// The vim aliases of a list: `k`/`j` move, space confirms and `q` cancels. They exist only while the list has no
/// search line (`filterable` false), where no key types text (`list-view.ts:handleInput`); there is no setting.
pub fn vim_step(key: &KeyEvent, filterable: bool) -> Option<VimStep> {
    if filterable
        || key.kind == KeyEventKind::Release
        || key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
    {
        return None;
    }
    match key.code {
        KeyCode::Char('k') => Some(VimStep::Up),
        KeyCode::Char('j') => Some(VimStep::Down),
        KeyCode::Char(' ') => Some(VimStep::Confirm),
        KeyCode::Char('q') => Some(VimStep::Cancel),
        _ => None,
    }
}

/// A centred rectangle of at most `width` x `height` inside `area`.
pub fn modal_rect(area: Rect, width: u16, height: u16) -> Rect {
    let width = width
        .min(area.width.saturating_sub(4))
        .max(area.width.min(20));
    let height = height
        .min(area.height.saturating_sub(2))
        .max(area.height.min(3));
    Rect {
        x: area.x + (area.width - width) / 2,
        y: area.y + (area.height - height) / 2,
        width,
        height,
    }
}

/// Clears `rect`, draws the frame with `title`, returns the inner area.
pub fn frame(ctx: &Ctx<'_>, rect: Rect, title: &str, border: Token, buf: &mut Buffer) -> Rect {
    Clear.render(rect, buf);
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(ctx.theme.style(border))
        .title(Span::styled(format!(" {title} "), ctx.theme.bold(border)));
    let inner = block.inner(rect);
    block.render(rect, buf);
    Rect {
        x: inner.x + 1,
        width: inner.width.saturating_sub(2),
        ..inner
    }
}

/// Item rows a list may take: what the terminal leaves under `chrome` lines of title, hints and borders, between
/// `min` and `max` (`listRows`).
pub fn list_rows(screen_rows: u16, chrome: u16, max: usize, min: usize) -> usize {
    if screen_rows == 0 {
        return max;
    }
    usize::from(screen_rows.saturating_sub(chrome))
        .min(max)
        .max(min)
}

/// The width of a label column: the widest label between `min` and `max` (`labelColumn`).
pub fn label_column(labels: impl IntoIterator<Item = usize>, min: usize, max: usize) -> usize {
    labels.into_iter().max().unwrap_or(0).clamp(min, max)
}

// ---------------------------------------------------------------------------------------------------------------
// hints
// ---------------------------------------------------------------------------------------------------------------

/// A command's keys as hints print them (`keyText`): joined by `/`; empty when unbound.
pub fn key_text(store: &Store, command: &str) -> String {
    if store.keymap.keys(command).is_empty() {
        String::new()
    } else {
        store.keymap.shortcut_text(command)
    }
}

/// `↑/↓` from the bound select keys (`moveHint`).
pub fn move_key(store: &Store) -> String {
    let arrow = |command: &str, glyph: &str, name: &str| -> String {
        match store.keymap.keys(command).into_iter().next() {
            Some(key) if key != name => format_key_text(&key, store.keymap.platform()),
            _ => glyph.to_string(),
        }
    };
    format!(
        "{}/{}",
        arrow(cmd::SELECT_UP, "↑", "up"),
        arrow(cmd::SELECT_DOWN, "↓", "down")
    )
}

/// A hint (`key verb`) with a rank: a lower rank is kept longer.
pub fn hint(key: impl Into<String>, label: impl Into<String>, rank: u8) -> Hint {
    Hint {
        key: key.into(),
        label: label.into(),
        rank,
    }
}

/// The dialog hint pair: Enter's verb first, Esc's last (`dialogHints`).
pub fn dialog_hints(store: &Store, enter_verb: &str, cancel_verb: &str) -> Vec<Hint> {
    vec![
        hint(key_text(store, cmd::SELECT_CONFIRM), enter_verb, 1),
        hint(key_text(store, cmd::SELECT_CANCEL), cancel_verb, 0),
    ]
}

/// The columns of one hint: `key label`, with no gap when either part is empty.
fn hint_width(hint: &Hint) -> usize {
    match (hint.key.is_empty(), hint.label.is_empty()) {
        (true, _) => str_width(&hint.label),
        (false, true) => str_width(&hint.key),
        (false, false) => str_width(&hint.key) + 1 + str_width(&hint.label),
    }
}

fn hints_width(hints: &[Hint]) -> usize {
    hints.iter().map(hint_width).sum::<usize>()
        + str_width(glyphs::SEPARATOR) * hints.len().saturating_sub(1)
}

/// The hints that fit `width` columns, in their original order; the least needed (highest rank, then the later one)
/// go first and one always stays (`fitHints`).
pub fn fit_hints(hints: Vec<Hint>, width: usize) -> Vec<Hint> {
    let mut kept = hints;
    while kept.len() > 1 && hints_width(&kept) > width {
        let mut drop = 0;
        for index in 1..kept.len() {
            if kept[index].rank >= kept[drop].rank {
                drop = index;
            }
        }
        kept.remove(drop);
    }
    kept
}

/// The spans of `key verb · key verb`: keys dim and verbs muted (`rawKeyHint`). Fit the hints first.
pub fn hint_spans(ctx: &Ctx<'_>, hints: &[Hint]) -> Vec<Span<'static>> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    for (index, hint) in hints.iter().enumerate() {
        if index > 0 {
            spans.push(Span::styled(glyphs::SEPARATOR, ctx.theme.style(Token::Dim)));
        }
        if !hint.key.is_empty() {
            spans.push(Span::styled(hint.key.clone(), ctx.theme.style(Token::Dim)));
        }
        if !hint.label.is_empty() {
            let gap = if hint.key.is_empty() { "" } else { " " };
            spans.push(Span::styled(
                format!("{gap}{}", hint.label),
                ctx.theme.style(Token::Muted),
            ));
        }
    }
    spans
}

/// The one hint line: the hints fitted to `width`, `position` (`a–b/total`) at the right when room is left, the
/// whole line cut with `…` when even one hint is too wide.
pub fn hint_line(
    ctx: &Ctx<'_>,
    hints: &[Hint],
    width: usize,
    position: Option<&str>,
) -> Line<'static> {
    let kept = fit_hints(hints.to_vec(), width);
    let mut line = Line::from(hint_spans(ctx, &kept));
    if let Some(position) = position {
        let room = width.saturating_sub(line_width(&line));
        let own = str_width(position);
        if room >= own + 2 {
            line.spans.push(Span::raw(" ".repeat(room - own)));
            line.spans.push(Span::styled(
                position.to_string(),
                ctx.theme.style(Token::Muted),
            ));
        }
    }
    truncate_line(&line, width)
}

/// Draws `lines` one per row from `area`'s top.
pub fn draw_lines(area: Rect, lines: &[Line<'static>], buf: &mut Buffer) {
    for (offset, line) in lines.iter().enumerate() {
        if offset >= usize::from(area.height) {
            break;
        }
        buf.set_line(
            area.x,
            area.y + u16::try_from(offset).unwrap_or(0),
            &truncate_line(line, usize::from(area.width)),
            area.width,
        );
    }
}

/// `⌕ query` or the dim placeholder.
pub fn search_line(ctx: &Ctx<'_>, query: &str, placeholder: &str) -> Line<'static> {
    let glyph = Span::styled(
        format!("{} ", glyphs::set().search),
        ctx.theme.style(Token::Muted),
    );
    if query.is_empty() {
        Line::from(vec![
            glyph,
            Span::styled(placeholder.to_string(), ctx.theme.style(Token::Dim)),
        ])
    } else {
        Line::from(vec![
            glyph,
            Span::styled(query.to_string(), ctx.theme.style(Token::Text)),
        ])
    }
}

/// Draws the search line into `area` and puts the terminal cursor where typing goes (`list-view.ts` shows the
/// hardware cursor in a focused search line).
pub fn draw_search(
    ctx: &Ctx<'_>,
    area: Rect,
    query: &str,
    placeholder: &str,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    if area.height == 0 || area.width == 0 {
        return;
    }
    draw_lines(area, &[search_line(ctx, query, placeholder)], buf);
    let column = str_width(glyphs::set().search) + 1 + str_width(query);
    let x = area.x
        + u16::try_from(column)
            .unwrap_or(u16::MAX)
            .min(area.width - 1);
    view.cursor = Some(CursorRequest {
        position: Position { x, y: area.y },
    });
}

/// `a–b/total` while the list scrolls (1-based positions).
pub fn position(range: Option<(usize, usize)>, total: usize) -> Option<String> {
    let (low, high) = range?;
    (high + 1 - low < total).then(|| format!("{}–{}/{}", low + 1, high + 1, total))
}

// ---------------------------------------------------------------------------------------------------------------
// rows
// ---------------------------------------------------------------------------------------------------------------

/// One list row.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ListRow {
    pub label: String,
    pub detail: String,
    /// Drawn before the label (`✓`, `★`, `[x]`).
    pub mark: String,
    /// Draw in the error tone (a dangerous option).
    pub danger: bool,
}

impl ListRow {
    pub fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            ..Self::default()
        }
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }
}

/// How a list draws.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RowStyle {
    /// `1.`–`9.` before each label (dialog answers).
    pub numbered: bool,
    /// Draw the `⌕` search line (the placeholder shows while the query is empty).
    pub search: Option<String>,
    /// The label column width; `None` computes it from the labels.
    pub column: Option<usize>,
    /// The empty-state message (`No items` by default).
    pub empty: Option<String>,
    /// Draw no cursor `›` and no accent on the selected row.
    pub plain: bool,
    /// The detail follows the label after two spaces instead of sitting in a column (`numberedRow`).
    pub inline: bool,
}

/// Selection, filter and scroll of a list.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ListState {
    pub selected: usize,
    pub filter: String,
    pub scroll: usize,
    /// Item rows the last render showed: the page size of the page keys.
    pub page: usize,
    /// Up at the first row goes to the last and down at the last to the first (autocomplete); off by default.
    pub wrap: bool,
}

/// What a key did to a list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListOutcome {
    Moved,
    Confirm(usize),
    Cancel,
    Filtered,
    Ignored,
}

fn pop_grapheme(text: &mut String) {
    if let Some((index, _)) = text.grapheme_indices(true).next_back() {
        text.truncate(index);
    }
}

impl ListState {
    /// Indices of `rows` that match the filter.
    #[cfg(test)]
    pub fn visible(&self, rows: &[ListRow]) -> Vec<usize> {
        if self.filter.is_empty() {
            return (0..rows.len()).collect();
        }
        let labels: Vec<String> = rows
            .iter()
            .map(|row| format!("{} {}", row.label, row.detail))
            .collect();
        crate::text::fuzzy::rank(&labels, &self.filter, usize::MAX, false)
            .into_iter()
            .map(|hit| hit.index)
            .collect()
    }

    fn page_size(&self) -> usize {
        if self.page == 0 { 8 } else { self.page }
    }

    fn step(&mut self, delta: isize, count: usize) {
        if count == 0 {
            return;
        }
        let next = self.selected as isize + delta;
        self.selected = if self.wrap {
            next.rem_euclid(count as isize) as usize
        } else {
            next.clamp(0, count as isize - 1) as usize
        };
    }

    /// Applies a key to the list of `visible` rows. `filterable` is whether typing searches (the kit then also has a
    /// search line); without it the vim keys `k`, `j`, space and `q` work.
    pub fn handle_key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        visible: &[usize],
        filterable: bool,
    ) -> ListOutcome {
        if key.kind == KeyEventKind::Release {
            return ListOutcome::Ignored;
        }
        let count = visible.len();
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER);
        match store.keymap.command(KeyContext::List, key) {
            Some(cmd::SELECT_CANCEL) => {
                if filterable && !self.filter.is_empty() {
                    self.filter.clear();
                    self.selected = 0;
                    self.scroll = 0;
                    return ListOutcome::Filtered;
                }
                return ListOutcome::Cancel;
            }
            Some(cmd::SELECT_UP) => self.step(-1, count),
            Some(cmd::SELECT_DOWN) => self.step(1, count),
            Some(cmd::SELECT_PAGE_UP) => self.step(-(self.page_size() as isize), count),
            Some(cmd::SELECT_PAGE_DOWN) => self.step(self.page_size() as isize, count),
            Some(cmd::SELECT_HOME) => self.selected = 0,
            Some(cmd::SELECT_END) => self.selected = count.saturating_sub(1),
            Some(cmd::SELECT_CONFIRM) => return self.confirm(visible),
            _ => match key.code {
                _ if let Some(vim) = vim_step(key, filterable) => match vim {
                    VimStep::Cancel => return ListOutcome::Cancel,
                    VimStep::Up => self.step(-1, count),
                    VimStep::Down => self.step(1, count),
                    VimStep::Confirm => return self.confirm(visible),
                },
                KeyCode::Backspace if filterable => {
                    pop_grapheme(&mut self.filter);
                    self.selected = 0;
                    self.scroll = 0;
                    return ListOutcome::Filtered;
                }
                KeyCode::Char(ch) if filterable && plain && !ch.is_control() => {
                    self.filter.push(ch);
                    self.selected = 0;
                    self.scroll = 0;
                    return ListOutcome::Filtered;
                }
                _ => return ListOutcome::Ignored,
            },
        }
        ListOutcome::Moved
    }

    fn confirm(&self, visible: &[usize]) -> ListOutcome {
        visible
            .get(self.selected)
            .map_or(ListOutcome::Ignored, |index| ListOutcome::Confirm(*index))
    }

    /// Draws `rows` (the visible subset) into `area`, registering each row for `layer`.
    pub fn render(
        &mut self,
        ctx: &Ctx<'_>,
        area: Rect,
        rows: &[ListRow],
        visible: &[usize],
        layer: u64,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        self.render_styled(
            ctx,
            area,
            rows,
            visible,
            layer,
            buf,
            view,
            &RowStyle::default(),
        );
    }

    /// [`Self::render`] with a row style: numbered rows, a search line, a fixed label column.
    pub fn render_styled(
        &mut self,
        ctx: &Ctx<'_>,
        area: Rect,
        rows: &[ListRow],
        visible: &[usize],
        layer: u64,
        buf: &mut Buffer,
        view: &mut ViewState,
        style: &RowStyle,
    ) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let theme = ctx.theme;
        let mut top = area.y;
        let mut room = usize::from(area.height);
        if let Some(placeholder) = &style.search {
            self.search_line(ctx, area, placeholder, buf, view);
            top += 1;
            room -= 1;
        }
        view.interact
            .add(Region::scrollable(area, Target::LayerBody { layer }).accepts(Accepts::SCROLL));
        if visible.is_empty() {
            self.page = room.max(1);
            if room > 0 {
                let message = style.empty.as_deref().unwrap_or("No items");
                let text = if self.filter.is_empty() {
                    format!("  {message}")
                } else {
                    format!("  {message} · esc clears")
                };
                // `listTheme().empty`: muted.
                buf.set_line(
                    area.x,
                    top,
                    &truncate_line(
                        &Line::from(Span::styled(text, theme.style(Token::Muted))),
                        usize::from(area.width),
                    ),
                    area.width,
                );
            }
            return;
        }
        // A list that does not fit keeps one line for `a–b/total`.
        let windowed = visible.len() > room;
        let rows_in_view = if windowed && room >= 2 {
            room - 1
        } else {
            room
        };
        self.page = rows_in_view.max(1);
        self.selected = self.selected.min(visible.len() - 1);
        let count = visible.len();
        let context = usize::from(rows_in_view > 2);
        if self.selected < self.scroll + context {
            self.scroll = self.selected.saturating_sub(context);
        }
        if self.selected + context >= self.scroll + rows_in_view {
            self.scroll = (self.selected + context + 1).saturating_sub(rows_in_view);
        }
        self.scroll = self.scroll.min(count.saturating_sub(rows_in_view));

        let column = style.column.unwrap_or_else(|| {
            label_column(
                visible
                    .iter()
                    .filter_map(|index| rows.get(*index))
                    .map(|row| str_width(&row.label) + str_width(&row.mark)),
                8,
                32,
            )
        });
        let row_width = usize::from(area.width).saturating_sub(2);
        let end = (self.scroll + rows_in_view).min(count);
        for position in self.scroll..end {
            let Some(row) = visible.get(position).and_then(|index| rows.get(*index)) else {
                continue;
            };
            let y = top + u16::try_from(position - self.scroll).unwrap_or(0);
            let selected = position == self.selected;
            let line = row_line(ctx, row, selected, style, position, row_width, column);
            let cursor = if selected && !style.plain {
                Span::styled(
                    format!("{} ", glyphs::set().cursor),
                    theme.style(Token::Accent),
                )
            } else {
                Span::raw("  ")
            };
            let mut spans = vec![cursor];
            spans.extend(line.spans);
            buf.set_line(area.x, y, &Line::from(spans), area.width);
            view.interact.add(
                Region::new(
                    Rect {
                        x: area.x,
                        y,
                        width: area.width,
                        height: 1,
                    },
                    Target::ListRow {
                        layer,
                        index: position,
                    },
                )
                .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER)
                .hover(HoverStyle::Bg(Token::SelectedBg)),
            );
        }
        if windowed && room >= 2 {
            let foot = format!(
                "  {}",
                position(Some((self.scroll, end - 1)), count).unwrap_or_default()
            );
            buf.set_line(
                area.x,
                top + u16::try_from(rows_in_view).unwrap_or(0),
                &truncate_line(
                    &Line::from(Span::styled(foot, theme.style(Token::Muted))),
                    usize::from(area.width),
                ),
                area.width,
            );
        }
    }

    fn search_line(
        &self,
        ctx: &Ctx<'_>,
        area: Rect,
        placeholder: &str,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        let theme = ctx.theme;
        let glyph = format!(" {} ", glyphs::set().search);
        let glyph = glyph.as_str();
        let (text, token) = if self.filter.is_empty() {
            (placeholder, Token::Dim)
        } else {
            (self.filter.as_str(), Token::Text)
        };
        let line = Line::from(vec![
            Span::styled(glyph, theme.style(Token::Text)),
            Span::styled(text.to_string(), theme.style(token)),
        ]);
        buf.set_line(
            area.x,
            area.y,
            &truncate_line(&line, usize::from(area.width)),
            area.width,
        );
        let typed = if self.filter.is_empty() {
            0
        } else {
            str_width(&self.filter)
        };
        let x = area.x + u16::try_from(str_width(glyph) + typed).unwrap_or(0);
        view.cursor = Some(CursorRequest {
            position: Position {
                x: x.min(area.right().saturating_sub(1)),
                y: area.y,
            },
        });
    }

    /// Applies a pointer event on this list (`ListRow.index` is the visible position); a click on the selected row
    /// confirms.
    pub fn handle_pointer(&mut self, event: &PointerEvent, visible: &[usize]) -> ListOutcome {
        self.handle_pointer_with(event, visible, true)
    }

    /// [`Self::handle_pointer`] where `click_confirms` says whether a click on the selected row confirms (not in a
    /// confirmation or a list of safe answers).
    pub fn handle_pointer_with(
        &mut self,
        event: &PointerEvent,
        visible: &[usize],
        click_confirms: bool,
    ) -> ListOutcome {
        match event {
            PointerEvent::Click {
                target: Target::ListRow { index, .. },
                ..
            } => {
                if *index >= visible.len() {
                    return ListOutcome::Ignored;
                }
                let was_selected = *index == self.selected;
                self.selected = *index;
                if was_selected && click_confirms {
                    self.confirm(visible)
                } else {
                    ListOutcome::Moved
                }
            }
            PointerEvent::DoubleClick {
                target: Target::ListRow { index, .. },
                ..
            } => {
                if *index >= visible.len() {
                    return ListOutcome::Ignored;
                }
                self.selected = *index;
                if click_confirms {
                    self.confirm(visible)
                } else {
                    ListOutcome::Moved
                }
            }
            PointerEvent::Scroll { dy, .. } if *dy != 0 => {
                // One row a notch, never wrapping (`list-view.ts` `handleMouse`).
                let wrap = std::mem::replace(&mut self.wrap, false);
                self.step(if *dy < 0 { -1 } else { 1 }, visible.len());
                self.wrap = wrap;
                ListOutcome::Moved
            }
            _ => ListOutcome::Ignored,
        }
    }
}

/// One row without the cursor mark: the number, the mark, the label and the muted detail in its column
/// (`numberedRow`, `columnRow`).
pub fn row_line(
    ctx: &Ctx<'_>,
    row: &ListRow,
    selected: bool,
    style: &RowStyle,
    position: usize,
    width: usize,
    column: usize,
) -> Line<'static> {
    let theme = ctx.theme;
    let label_token = if row.danger && !selected {
        Token::Error
    } else if selected && !style.plain {
        Token::Accent
    } else {
        Token::Text
    };
    let label_style = if selected && !style.plain {
        theme.bold(label_token)
    } else {
        theme.style(label_token)
    };
    // The selected row's label is the selected-row gradient (`theme/gradients.ts`), the flat accent without one.
    let label_spans = |label: String| -> Vec<Span<'static>> {
        if selected && !style.plain {
            theme.selected_spans(
                &label,
                ratatui::style::Style::default().add_modifier(ratatui::style::Modifier::BOLD),
            )
        } else {
            vec![Span::styled(label, label_style)]
        }
    };
    let mut head: Vec<Span<'static>> = Vec::new();
    if style.numbered {
        let number = if position < 9 {
            format!("{}. ", position + 1)
        } else {
            "   ".to_string()
        };
        head.push(Span::styled(number, theme.style(Token::Dim)));
    }
    if !row.mark.is_empty() {
        head.push(Span::styled(
            format!("{} ", row.mark),
            theme.style(Token::Success),
        ));
    }
    let head_width = spans_width(&head);
    let label = crate::text::sanitize::sanitize_terminal_text(&row.label).replace('\n', " ");
    let detail = crate::text::sanitize::sanitize_terminal_text(&row.detail).replace('\n', " ");
    let mut spans = head;
    if style.inline {
        spans.extend(label_spans(label));
        if !detail.is_empty() {
            spans.push(Span::styled(
                format!("  {detail}"),
                theme.style(Token::Muted),
            ));
        }
        return truncate_line(&Line::from(spans), width);
    }
    if detail.is_empty() || width < head_width + column + 12 {
        spans.extend(label_spans(label));
        return truncate_line(&Line::from(spans), width);
    }
    // The label cut to its column, then the detail one gap after it (`columnRow`).
    let label_line = truncate_line(&Line::from(label_spans(label)), column);
    let used = line_width(&label_line);
    spans.extend(label_line.spans);
    spans.push(Span::raw(
        " ".repeat(column.saturating_sub(used).max(1) + 1),
    ));
    spans.push(Span::styled(detail, theme.style(Token::Muted)));
    truncate_line(&Line::from(spans), width)
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use ratatui::crossterm::event::KeyModifiers;
    use ratatui::layout::Position;

    use super::*;
    use crate::theme::Theme;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn rows(count: usize) -> Vec<ListRow> {
        (0..count)
            .map(|index| ListRow::new(format!("row {index}")).detail(format!("detail {index}")))
            .collect()
    }

    fn draw(
        state: &mut ListState,
        rows: &[ListRow],
        width: u16,
        height: u16,
        style: &RowStyle,
    ) -> (Buffer, ViewState) {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        let visible = state.visible(rows);
        state.render_styled(&ctx, area, rows, &visible, 7, &mut buf, &mut view, style);
        (buf, view)
    }

    /// A row as text: a wide character's second cell is skipped.
    fn text(buf: &Buffer, y: u16) -> String {
        let mut out = String::new();
        let mut x = 0;
        while x < buf.area.width {
            let symbol = buf[(x, y)].symbol();
            out.push_str(symbol);
            x += u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
        }
        out.trim_end().to_string()
    }

    #[test]
    fn vim_keys_work_without_a_search_and_type_with_one() {
        let store = Store::new();
        let rows = rows(5);
        let mut state = ListState::default();
        let visible = state.visible(&rows);
        assert_eq!(
            state.handle_key(&key(KeyCode::Char('j')), &store, &visible, false),
            ListOutcome::Moved
        );
        assert_eq!(state.selected, 1);
        state.handle_key(&key(KeyCode::Char('k')), &store, &visible, false);
        assert_eq!(state.selected, 0);
        assert_eq!(
            state.handle_key(&key(KeyCode::Char(' ')), &store, &visible, false),
            ListOutcome::Confirm(0)
        );
        assert_eq!(
            state.handle_key(&key(KeyCode::Char('q')), &store, &visible, false),
            ListOutcome::Cancel
        );
        // With a search line the same keys type.
        assert_eq!(
            state.handle_key(&key(KeyCode::Char('q')), &store, &visible, true),
            ListOutcome::Filtered
        );
        assert_eq!(state.filter, "q");
    }

    #[test]
    fn escape_clears_a_query_before_it_cancels_and_up_clamps() {
        let store = Store::new();
        let rows = rows(3);
        let mut state = ListState::default();
        let visible = state.visible(&rows);
        state.filter = "ro".to_string();
        assert_eq!(
            state.handle_key(&key(KeyCode::Esc), &store, &visible, true),
            ListOutcome::Filtered
        );
        assert!(state.filter.is_empty());
        assert_eq!(
            state.handle_key(&key(KeyCode::Esc), &store, &visible, true),
            ListOutcome::Cancel
        );
        // Up at the first row stays (no wrap), Down at the last stays.
        state.handle_key(&key(KeyCode::Up), &store, &visible, true);
        assert_eq!(state.selected, 0);
        state.selected = 2;
        state.handle_key(&key(KeyCode::Down), &store, &visible, true);
        assert_eq!(state.selected, 2);
    }

    #[test]
    fn an_empty_list_reads_no_items_and_names_esc_only_with_a_query() {
        let mut state = ListState::default();
        let none: Vec<ListRow> = Vec::new();
        let (buf, _) = draw(&mut state, &none, 40, 4, &RowStyle::default());
        assert_eq!(text(&buf, 0), "  No items");

        state.filter = "zzz".to_string();
        let rows = rows(2);
        let (buf, _) = draw(&mut state, &rows, 40, 4, &RowStyle::default());
        assert_eq!(text(&buf, 0), "  No items · esc clears");
    }

    #[test]
    fn a_long_list_windows_and_counts_its_foot() {
        let rows = rows(30);
        let mut state = ListState::default();
        let (buf, _) = draw(&mut state, &rows, 50, 6, &RowStyle::default());
        assert_eq!(state.page, 5);
        assert!(text(&buf, 0).starts_with("› row 0"));
        assert_eq!(text(&buf, 5), "  1–5/30");
        state.selected = 29;
        let (buf, _) = draw(&mut state, &rows, 50, 6, &RowStyle::default());
        assert_eq!(text(&buf, 5), "  26–30/30");
        assert!(text(&buf, 4).contains("› row 29"));
    }

    #[test]
    fn numbered_rows_and_the_search_line_draw_and_register_rows() {
        let rows = vec![ListRow::new("No"), ListRow::new("Yes")];
        let mut state = ListState::default();
        let style = RowStyle {
            numbered: true,
            search: Some("type".to_string()),
            ..RowStyle::default()
        };
        let (buf, view) = draw(&mut state, &rows, 40, 5, &style);
        assert_eq!(text(&buf, 0), " ⌕ type");
        assert_eq!(text(&buf, 1), "› 1. No");
        assert_eq!(text(&buf, 2), "  2. Yes");
        assert!(
            view.interact
                .by_target(&Target::ListRow { layer: 7, index: 1 })
                .is_some()
        );
        assert!(view.cursor.is_some());
    }

    #[test]
    fn wide_labels_cut_at_the_width_and_keep_the_detail_column() {
        let rows = vec![ListRow::new("日本語のとても長いラベルです").detail("説明")];
        for width in [12u16, 24, 60] {
            let mut state = ListState::default();
            let (buf, _) = draw(&mut state, &rows, width, 2, &RowStyle::default());
            let line = text(&buf, 0);
            assert!(
                crate::text::str_width(&line) <= usize::from(width),
                "{line}"
            );
        }
        let mut state = ListState::default();
        let (buf, _) = draw(
            &mut state,
            &[ListRow::new("model").detail("the default")],
            60,
            2,
            &RowStyle::default(),
        );
        assert_eq!(text(&buf, 0), "› model    the default");
    }

    #[test]
    fn a_click_on_the_selected_row_confirms_and_the_wheel_moves_one_row() {
        let mut state = ListState::default();
        let visible: Vec<usize> = (0..4).collect();
        let click = |index| PointerEvent::Click {
            target: Target::ListRow { layer: 1, index },
            pos: Position { x: 0, y: 0 },
        };
        assert_eq!(
            state.handle_pointer(&click(2), &visible),
            ListOutcome::Moved
        );
        assert_eq!(state.selected, 2);
        assert_eq!(
            state.handle_pointer(&click(2), &visible),
            ListOutcome::Confirm(2)
        );
        // A safe-answer list only selects.
        assert_eq!(
            state.handle_pointer_with(&click(2), &visible, false),
            ListOutcome::Moved
        );
        let wheel = |dy| PointerEvent::Scroll {
            target: Some(Target::LayerBody { layer: 1 }),
            pos: Position { x: 0, y: 0 },
            dx: 0,
            dy,
        };
        state.handle_pointer(&wheel(5), &visible);
        assert_eq!(state.selected, 3);
        state.handle_pointer(&wheel(1), &visible);
        assert_eq!(state.selected, 3);
        state.handle_pointer(&wheel(-1), &visible);
        assert_eq!(state.selected, 2);
    }

    #[test]
    fn hints_drop_the_least_needed_first() {
        let hints = vec![
            hint("↑/↓", "move", 5),
            hint("enter", "select", 1),
            hint("esc", "cancel", 0),
        ];
        let kept = fit_hints(hints.clone(), 80);
        assert_eq!(kept.len(), 3);
        let kept = fit_hints(hints.clone(), 25);
        assert_eq!(
            kept.iter()
                .map(|hint| hint.label.as_str())
                .collect::<Vec<_>>(),
            vec!["select", "cancel"]
        );
        let kept = fit_hints(hints, 4);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].label, "cancel");
    }
}
