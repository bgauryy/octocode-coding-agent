//! The ask card and the tabbed ask dialog.
//!
//! Ports `octocode/ask/card.ts` (`renderAskCard`),
//! `octocode/ask/dialog/{component,tabs,hints}.ts`, `octocode/ask/countdown.ts` and the answer
//! shapes of `octocode/shared/ask-answer.ts`.
//!
//! - [`CardView`] is the render projection of a question or of a `select` request's `ask` view; [`render_card`] draws
//!   it: the question in accent bold, dim metadata, the body quoted with `│` and collapsed to its preview, the details
//!   line (`▸ asks: …` and ` · tab details`), numbered options with `★`, `— description`, tones and the `✎` write-in
//!   row. A card with notes is compact until `tab`.
//! - [`AskLayer`] answers an `ask` request: tabs with `✓`/`◇` marks and a Submit tab with the review page, digits that
//!   only move, space that toggles a multi pick, Esc that declines. Its answer is `replies`, one per question id.
//! - The countdown (`auto: <labels> in Ns`) runs until the first key, click or wheel, which sends `ui.hold{id}`; the
//!   host takes the recommended options when it ends (`withDeadline`) and closes the dialog with `ui.dismiss`.
//! - [`paint_dialog`] is the shared frame: content lines windowed around the selected row, regions registered for
//!   rows and tabs, the hardware cursor, and the ranked hint line.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind};
use ratatui::layout::{Position, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, cmd};
use crate::protocol::{
    AskView, CancelReason, NoteTone, OptionRole, Question, QuestionType, Reply, UiAnswer,
    UiRequest, WriteIn,
};
use crate::store::{Action, OverlayAction, Store};
use crate::text::sanitize::sanitized as clean;
use crate::text::wrap::wrap_text;
use crate::text::{WrapOptions, str_width, truncate_line, wrap_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::interact::{Accepts, HoverStyle, Region, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState};

use super::approval;
use super::dialogs::{AreaEvent, TextArea};
use super::list_kit::{frame, hint, hint_line, key_text, modal_rect};

/// Body lines a collapsible body shows until expanded (`PREVIEW_LINES`).
pub const PREVIEW_LINES: usize = 3;
/// The write-in row of a free-text question.
pub const TYPE_OWN: &str = "Write an answer";
/// A multi question's submit row.
pub const SUBMIT_PICKS: &str = "Submit selection";
/// The line a permission note starts with when it says why the prompt asks.
const WHY: &str = "why it asks: ";
/// The widest the dialog grows.
pub const DIALOG_WIDTH: u16 = crate::ui::design::Overlay::Medium.width();

// ---------------------------------------------------------------------------------------------------------------
// the card
// ---------------------------------------------------------------------------------------------------------------

/// One option row of a card.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CardOption {
    pub label: String,
    pub description: Option<String>,
    pub recommended: bool,
    pub danger: bool,
}

/// The body a card quotes.
#[derive(Debug, Clone, PartialEq)]
pub struct CardBody {
    pub text: String,
    pub label: Option<String>,
    pub collapsible: bool,
    pub preview_lines: usize,
}

/// One line of the details block.
#[derive(Debug, Clone, PartialEq)]
pub struct CardNote {
    pub text: String,
    pub warning: bool,
}

/// The write-in row of a card.
#[derive(Debug, Clone, PartialEq)]
pub struct CardWriteIn {
    pub label: String,
    pub title: String,
    pub placeholder: Option<String>,
}

/// What a card draws (`AskView`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CardView {
    pub question: String,
    pub meta: Vec<String>,
    pub body: Option<CardBody>,
    pub notes: Vec<CardNote>,
    pub options: Vec<CardOption>,
    pub write_in: Option<CardWriteIn>,
    pub multi: bool,
}

fn body_of(body: &crate::protocol::QuestionBody) -> CardBody {
    CardBody {
        text: body.text.clone(),
        label: body.label.clone(),
        collapsible: body.collapsible == Some(true),
        preview_lines: body.preview_lines.map_or(PREVIEW_LINES, |lines| {
            usize::try_from(lines).unwrap_or(PREVIEW_LINES)
        }),
    }
}

fn notes_of(notes: &[crate::protocol::Note]) -> Vec<CardNote> {
    notes
        .iter()
        .map(|note| CardNote {
            text: note.text.clone(),
            warning: note.tone == NoteTone::Warning,
        })
        .collect()
}

/// The question as the card draws it (`viewOf`): its options, then the write-in row when not already one of them,
/// then a multi question's submit row.
pub fn view_of(question: &Question) -> CardView {
    let lead = question.body.as_ref().and_then(|body| {
        body.label
            .as_ref()
            .map(|label| format!("{label}\n{}\n\n", body.text))
    });
    let forwarded = lead
        .as_deref()
        .is_some_and(|lead| question.question.starts_with(lead));
    let mut options: Vec<CardOption> = question
        .options
        .iter()
        .map(|option| CardOption {
            label: option.label.clone(),
            description: option.description.clone().filter(|text| !text.is_empty()),
            recommended: option.recommended == Some(true),
            danger: option.tone.as_deref() == Some("danger"),
        })
        .collect();
    let write_in = question.write_in_row().map(|row| CardWriteIn {
        label: row.label.clone(),
        title: row.title.clone(),
        placeholder: row.placeholder.clone(),
    });
    if let Some(write_in) = &write_in
        && question.kind != QuestionType::Text
        && !options.iter().any(|option| option.label == write_in.label)
    {
        options.push(CardOption {
            label: write_in.label.clone(),
            ..CardOption::default()
        });
    }
    if question.kind == QuestionType::Multi {
        options.push(CardOption {
            label: SUBMIT_PICKS.to_string(),
            ..CardOption::default()
        });
    }
    CardView {
        question: question.question.clone(),
        meta: question.meta.clone(),
        body: if forwarded {
            None
        } else {
            question.body.as_ref().map(body_of)
        },
        notes: notes_of(&question.notes),
        options,
        write_in,
        multi: question.kind == QuestionType::Multi,
    }
}

/// What the tabbed dialog draws for a question (`questionView`): a free-text question keeps one row, the write-in.
pub fn question_view(question: &Question) -> CardView {
    let mut view = view_of(question);
    if question.kind == QuestionType::Text {
        view.options = vec![CardOption {
            label: TYPE_OWN.to_string(),
            ..CardOption::default()
        }];
        view.write_in = Some(CardWriteIn {
            label: TYPE_OWN.to_string(),
            title: question.question.clone(),
            placeholder: question
                .write_in_row()
                .and_then(|row| row.placeholder.clone()),
        });
    }
    view
}

/// A confirmation as a card (`confirmQuestion`): the title is the question, a non-blank message its body, `No` first
/// so Enter and a click never confirm by accident, no write-in row.
pub fn question_view_for_confirm(title: &str, message: &str) -> CardView {
    CardView {
        question: title.to_string(),
        body: (!message.trim().is_empty()).then(|| CardBody {
            text: message.to_string(),
            label: None,
            collapsible: false,
            preview_lines: PREVIEW_LINES,
        }),
        options: ["No", "Yes"]
            .iter()
            .map(|label| CardOption {
                label: (*label).to_string(),
                ..CardOption::default()
            })
            .collect(),
        ..CardView::default()
    }
}

/// A `select` request's `ask` view as a card.
pub fn view_of_ask(ask: &AskView) -> CardView {
    CardView {
        question: ask.question.clone(),
        meta: ask.meta.clone(),
        body: ask.body.as_ref().map(body_of),
        notes: notes_of(&ask.notes),
        options: ask
            .options
            .iter()
            .map(|option| CardOption {
                label: option.label.clone(),
                description: option.description.clone().filter(|text| !text.is_empty()),
                recommended: option.recommended == Some(true),
                danger: option.tone.as_deref() == Some("danger"),
            })
            .collect(),
        write_in: match &ask.write_in {
            Some(WriteIn::Row(row)) => Some(CardWriteIn {
                label: row.label.clone(),
                title: row.title.clone(),
                placeholder: row.placeholder.clone(),
            }),
            _ => None,
        },
        multi: ask.multi_select == Some(true),
    }
}

/// The index of the first recommended option, else 0: where the cursor starts (`startRow`).
pub fn start_row(view: &CardView) -> usize {
    view.options
        .iter()
        .position(|option| option.recommended)
        .unwrap_or(0)
}

/// The index of the write-in row (`writeInRow`).
pub fn write_in_row(view: &CardView) -> Option<usize> {
    let write_in = view.write_in.as_ref()?;
    view.options
        .iter()
        .position(|option| option.label == write_in.label)
}

/// The answers a confirmation lists first (`SAFE_ANSWERS`).
const SAFE_ANSWERS: [&str; 3] = ["Cancel", "No", "Not now"];

/// Whether a click may confirm these answers: never in a confirmation or a destructive dialog
/// (`clickMayConfirm`).
pub fn click_may_confirm(first_label: Option<&str>, destructive: bool) -> bool {
    !destructive && !first_label.is_some_and(|label| SAFE_ANSWERS.contains(&label))
}

fn preview_of(view: &CardView) -> usize {
    match &view.body {
        Some(body) if body.collapsible => body.preview_lines.max(1),
        _ => usize::MAX,
    }
}

/// The body as wrapped screen lines (real line breaks kept, sanitized), quoted at `width`.
fn body_lines(view: &CardView, width: usize) -> Vec<String> {
    let Some(body) = &view.body else {
        return Vec::new();
    };
    let room = width.saturating_sub(3).max(1);
    let mut out = Vec::new();
    for line in clean(&body.text).split('\n') {
        let wrapped = wrap_text(line, room);
        if wrapped.is_empty() {
            out.push(String::new());
        } else {
            out.extend(wrapped);
        }
    }
    out
}

/// Whether `tab` would reveal anything at `width` (`hasMore`).
pub fn has_more(view: &CardView, width: usize) -> bool {
    !view.notes.is_empty() || body_lines(view, width.max(1)).len() > preview_of(view)
}

/// What the card's owner tracks between key presses (`CardState`).
#[derive(Debug, Clone, Default)]
pub struct CardState {
    pub cursor: usize,
    /// The body is shown whole and the details block open.
    pub expanded: bool,
    /// Multi-select: the rows ticked.
    pub toggled: BTreeSet<usize>,
    /// The answer given so far (a multi-question dialog).
    pub answer: Option<String>,
    pub warning: Option<String>,
    /// `auto: Yes in 18s`, absent once an interaction stopped it.
    pub countdown: Option<String>,
    /// The write-in editor's lines while the user types in it.
    pub editor: Option<Vec<Line<'static>>>,
    /// Draw no option rows (a free-text question while its editor is open).
    pub hide_rows: bool,
}

/// A drawn card.
#[derive(Debug, Clone, Default)]
pub struct Card {
    pub lines: Vec<Line<'static>>,
    /// The card line each option's first row is drawn on, then the line after the last option (empty when no option
    /// rows are drawn).
    pub rows: Vec<usize>,
}

/// Appends `content` wrapped at `width`, first line led by `lead`, the rest indented under it (`add`).
fn add(lines: &mut Vec<Line<'static>>, lead: Span<'static>, content: Line<'static>, width: usize) {
    let indent = str_width(&lead.content).min(width.saturating_sub(1));
    let room = u16::try_from(width.saturating_sub(indent).max(1)).unwrap_or(u16::MAX);
    let wrapped = wrap_line(&content, room, &WrapOptions::default());
    if wrapped.is_empty() {
        lines.push(Line::from(vec![lead]));
        return;
    }
    for (index, line) in wrapped.into_iter().enumerate() {
        let mut spans = vec![if index == 0 {
            lead.clone()
        } else {
            Span::raw(" ".repeat(indent))
        }];
        spans.extend(line.spans);
        lines.push(Line::from(spans));
    }
}

fn text_line(text: &str, style: Style) -> Line<'static> {
    Line::from(Span::styled(clean(text), style))
}

/// `auto: Yes, No in 18s` (`countdownText`).
pub fn countdown_text(labels: &[String], seconds: u64) -> String {
    let labels: Vec<&str> = labels.iter().map(|label| plain_label(label)).collect();
    format!("auto: {} in {seconds}s", labels.join(", "))
}

/// The label without its `(Recommended)` suffix, which the `★` stands for.
fn plain_label(label: &str) -> &str {
    let trimmed = label.trim_end();
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("(recommended)") {
        trimmed[..trimmed.len() - "(recommended)".len()].trim_end()
    } else {
        label
    }
}

/// The card's lines at `width`, without borders or key hints (`renderAskCard`).
pub fn render_card(ctx: &Ctx<'_>, view: &CardView, state: &CardState, width: u16) -> Card {
    let theme = ctx.theme;
    let w = usize::from(width).max(1);
    let mut lines: Vec<Line<'static>> = Vec::new();
    let dim = theme.style(Token::Dim);
    let compact = !view.notes.is_empty() && !state.expanded;
    let one_row = |lines: &mut Vec<Line<'static>>, spans: Vec<Span<'static>>| {
        let mut row = vec![Span::raw(" ")];
        row.extend(spans);
        lines.push(truncate_line(&Line::from(row), w));
    };

    // `\r\n`, `\r` and `\n` each break one line (`split(/\r\n|\r|\n/)`).
    for line in view.question.replace("\r\n", "\n").split(['\r', '\n']) {
        add(
            &mut lines,
            Span::raw(" "),
            if line.is_empty() {
                Line::default()
            } else {
                text_line(line, theme.bold(Token::Accent))
            },
            w,
        );
    }
    if compact && !view.meta.is_empty() {
        let joined = view
            .meta
            .iter()
            .map(|line| clean(line))
            .collect::<Vec<_>>()
            .join(glyphs::set().sep);
        one_row(&mut lines, vec![Span::styled(joined, dim)]);
    } else {
        for line in &view.meta {
            add(&mut lines, Span::raw(" "), text_line(line, dim), w);
        }
    }
    if let Some(body) = &view.body {
        if let Some(label) = &body.label {
            add(&mut lines, Span::raw(" "), text_line(label, dim), w);
        }
        let all = body_lines(view, w);
        let limit = if state.expanded {
            all.len()
        } else {
            preview_of(view).min(all.len())
        };
        let rest = all.len() - limit;
        for (index, line) in all.iter().take(limit).enumerate() {
            let quoted = vec![
                Span::raw(" "),
                Span::styled(glyphs::set().border_v, dim),
                Span::raw(" "),
                Span::styled(line.clone(), theme.style(Token::Text)),
            ];
            if compact && rest > 0 && index + 1 == limit {
                let more = format!(
                    " {ell} +{rest} lines{sep}tab",
                    ell = glyphs::set().ellipsis,
                    sep = glyphs::set().sep
                );
                let room = w.saturating_sub(str_width(&more) + 4).max(1);
                let mut row = truncate_line(&Line::from(quoted), room + 3).spans;
                row.push(Span::styled(more, dim));
                lines.push(truncate_line(&Line::from(row), w));
            } else {
                lines.push(truncate_line(&Line::from(quoted), w));
            }
        }
        if rest > 0 && !compact {
            add(
                &mut lines,
                Span::raw("   "),
                Line::from(Span::styled(
                    format!(
                        "{ell} +{rest} lines{sep}tab show all",
                        ell = glyphs::set().ellipsis,
                        sep = glyphs::set().sep
                    ),
                    dim,
                )),
                w,
            );
        }
    }
    let note_glyph = glyphs::set().collapsed;
    if !view.notes.is_empty() && state.expanded {
        for note in &view.notes {
            let token = if note.warning {
                Token::Warning
            } else {
                Token::Dim
            };
            add(
                &mut lines,
                Span::raw(" "),
                text_line(&format!("{note_glyph} {}", note.text), theme.style(token)),
                w,
            );
        }
    } else if !view.notes.is_empty() {
        let warn = view.notes.iter().any(|note| note.warning);
        let mut asks: Vec<String> = view
            .notes
            .iter()
            .map(|note| clean(&note.text))
            .filter(|text| text.starts_with(WHY))
            .map(|text| text[WHY.len()..].to_string())
            .collect();
        // The system's own reasons come before the mode's general one.
        asks.sort_by_key(|text| text.ends_with(" mode asks)"));
        let mut names: Vec<String> = Vec::new();
        for note in &view.notes {
            let name = clean(&note.text)
                .split(':')
                .next()
                .unwrap_or("")
                .to_string();
            if !names.contains(&name) {
                names.push(name);
            }
        }
        let summary = if asks.is_empty() {
            names.join(glyphs::set().sep)
        } else {
            format!("asks: {}", asks.join("; "))
        };
        let tail = format!("{}tab details", glyphs::set().sep);
        let tail = tail.as_str();
        let room = w.saturating_sub(str_width(tail) + 3).max(1);
        let token = if warn { Token::Warning } else { Token::Dim };
        let head = truncate_line(
            &Line::from(Span::styled(
                format!(" {note_glyph} {summary}"),
                theme.style(token),
            )),
            room + 3,
        );
        let mut row = head.spans;
        row.push(Span::styled(tail, dim));
        lines.push(truncate_line(&Line::from(row), w));
    }
    if let Some(answer) = &state.answer {
        add(
            &mut lines,
            Span::raw(" "),
            text_line(
                &format!("Current answer: {answer}"),
                theme.style(Token::Success),
            ),
            w,
        );
    }
    if let Some(countdown) = &state.countdown {
        add(
            &mut lines,
            Span::raw(" "),
            text_line(countdown, theme.style(Token::Warning)),
            w,
        );
    }
    let mut rows = Vec::new();
    if !state.hide_rows {
        if !compact {
            lines.push(Line::default());
        }
        let write = write_in_row(view);
        for (index, option) in view.options.iter().enumerate() {
            rows.push(lines.len());
            let selected = index == state.cursor;
            let action = write.is_some_and(|write| index >= write);
            let boxed = if view.multi && !action {
                if state.toggled.contains(&index) {
                    "[x] "
                } else {
                    "[ ] "
                }
            } else {
                ""
            };
            let label = clean(&option.label);
            let text = if view.multi && write.is_some_and(|write| index > write) {
                format!(
                    "{} {label} ({} selected)",
                    crate::theme::glyphs::set().state(&crate::protocol::UiState::Done),
                    state.toggled.len()
                )
            } else if Some(index) == write {
                format!("{label} {}", crate::theme::glyphs::set().edit)
            } else {
                label
            };
            let token = if selected {
                Token::Accent
            } else if action {
                Token::Success
            } else if option.danger {
                Token::Error
            } else {
                Token::Text
            };
            let head = format!("{}. {boxed}{text}", index + 1);
            let mut spans = vec![Span::styled(head.clone(), theme.style(token))];
            if option.recommended {
                spans.push(Span::styled(
                    format!(" {}", glyphs::set().star),
                    theme.style(Token::Accent),
                ));
            }
            let lead = if selected {
                Span::styled(
                    format!("{} ", glyphs::set().cursor),
                    theme.style(Token::Accent),
                )
            } else {
                Span::raw("  ")
            };
            let description = option
                .description
                .as_deref()
                .map(clean)
                .filter(|text| !text.is_empty());
            let muted = theme.style(Token::Muted);
            match description {
                Some(description) if !compact || selected => {
                    let inline_fits = str_width(&format!(
                        "  {head} {} {} {description}",
                        glyphs::set().star,
                        glyphs::set().em_dash
                    )) <= w;
                    if compact && inline_fits {
                        spans.push(Span::styled(
                            format!(" {} {description}", glyphs::set().em_dash),
                            muted,
                        ));
                        add(&mut lines, lead, Line::from(spans), w);
                    } else {
                        add(&mut lines, lead, Line::from(spans), w);
                        add(
                            &mut lines,
                            Span::raw("     "),
                            Line::from(Span::styled(description, muted)),
                            w,
                        );
                    }
                }
                _ => add(&mut lines, lead, Line::from(spans), w),
            }
        }
        if !view.options.is_empty() {
            rows.push(lines.len());
        }
    }
    if let Some(warning) = &state.warning {
        lines.push(Line::default());
        add(
            &mut lines,
            Span::raw(" "),
            text_line(warning, theme.style(Token::Warning)),
            w,
        );
    }
    if let Some(editor) = &state.editor {
        lines.push(Line::default());
        for line in editor {
            let mut spans = vec![Span::raw(" ")];
            spans.extend(line.spans.clone());
            lines.push(Line::from(spans));
        }
    }
    Card { lines, rows }
}

// ---------------------------------------------------------------------------------------------------------------
// the shared frame
// ---------------------------------------------------------------------------------------------------------------

/// A pointer target spanning part of the content.
#[derive(Debug, Clone)]
pub struct Hit {
    pub line: usize,
    pub lines: usize,
    pub col: u16,
    pub width: u16,
    pub target: Target,
}

/// A dialog's lines and what is clickable in them.
#[derive(Debug, Clone, Default)]
pub struct Content {
    /// Pinned header lines drawn above the scrollable body (never scrolled away, e.g. `AskLayer` tabs).
    pub pinned: Vec<Line<'static>>,
    /// Clickable regions inside `pinned` (line indices relative to `pinned`).
    pub pinned_hits: Vec<Hit>,
    pub lines: Vec<Line<'static>>,
    pub hits: Vec<Hit>,
    /// The hardware cursor: content line and column.
    pub cursor: Option<(usize, u16)>,
    /// The line range the window keeps in view (the selected row).
    pub focus: Option<(usize, usize)>,
}

/// The content width a dialog of `area` gets (frame, border and padding taken off).
pub fn content_width(area: Rect) -> u16 {
    modal_rect(area, DIALOG_WIDTH, 3)
        .width
        .saturating_sub(4)
        .max(1)
}

/// Draws `content` in a frame with `hints` under it; registers the hits for `layer`.
pub fn paint_dialog(
    ctx: &Ctx<'_>,
    area: Rect,
    title: &str,
    border: Token,
    layer: u64,
    content: &Content,
    hints: Vec<Hint>,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    paint_dialog_with_scroll(
        ctx, area, title, border, layer, content, hints, None, buf, view,
    );
}

#[allow(clippy::too_many_arguments)]
fn paint_dialog_with_scroll(
    ctx: &Ctx<'_>,
    area: Rect,
    title: &str,
    border: Token,
    layer: u64,
    content: &Content,
    hints: Vec<Hint>,
    scroll: Option<&Cell<usize>>,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    // Pinned header, content, a blank line, the hints, and the two borders.
    let wanted = u16::try_from(content.pinned.len() + content.lines.len())
        .unwrap_or(u16::MAX)
        .saturating_add(4);
    let rect = modal_rect(area, DIALOG_WIDTH, wanted);
    view.interact
        .add(Region::scrollable(rect, Target::LayerBody { layer }).accepts(Accepts::SCROLL));
    let inner = frame(ctx, rect, title, border, buf);
    let inner_body_height = usize::from(inner.height.saturating_sub(2));
    let pinned_h = content.pinned.len().min(inner_body_height);
    for (offset, line) in content.pinned.iter().take(pinned_h).enumerate() {
        let y = inner.y + u16::try_from(offset).unwrap_or(0);
        buf.set_line(inner.x, y, line, inner.width);
    }
    for hit in &content.pinned_hits {
        let end = hit.line + hit.lines;
        if end > pinned_h || hit.width == 0 {
            continue;
        }
        let rect = Rect {
            x: inner.x + hit.col,
            y: inner.y + u16::try_from(hit.line).unwrap_or(0),
            width: hit.width.min(inner.width.saturating_sub(hit.col)),
            height: u16::try_from(hit.lines).unwrap_or(1),
        };
        view.interact.add(
            Region::new(rect, hit.target.clone())
                .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER)
                .hover(HoverStyle::Bg(Token::SelectedBg)),
        );
    }
    let body_y = inner.y + u16::try_from(pinned_h).unwrap_or(0);
    let avail = inner_body_height.saturating_sub(pinned_h);
    let total = content.lines.len();
    let mut top = scroll.map_or(0, Cell::get);
    if let Some((start, end)) = content.focus {
        if start < top {
            top = start;
        } else if end > top + avail {
            top = end.saturating_sub(avail);
        }
    }
    top = top.min(total.saturating_sub(avail));
    if let Some(cell) = scroll {
        cell.set(top);
    }
    for (offset, line) in content.lines.iter().skip(top).take(avail).enumerate() {
        let y = body_y + u16::try_from(offset).unwrap_or(0);
        buf.set_line(inner.x, y, line, inner.width);
    }
    for hit in &content.hits {
        let end = hit.line + hit.lines;
        if hit.line < top || end > top + avail || hit.width == 0 {
            continue;
        }
        let rect = Rect {
            x: inner.x + hit.col,
            y: body_y + u16::try_from(hit.line - top).unwrap_or(0),
            width: hit.width.min(inner.width.saturating_sub(hit.col)),
            height: u16::try_from(hit.lines).unwrap_or(1),
        };
        view.interact.add(
            Region::new(rect, hit.target.clone())
                .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER)
                .hover(HoverStyle::Bg(Token::SelectedBg)),
        );
    }
    if let Some((line, col)) = content.cursor
        && line >= top
        && line < top + avail
    {
        view.cursor = Some(CursorRequest {
            position: Position {
                x: (inner.x + col).min(inner.right().saturating_sub(1)),
                y: body_y + u16::try_from(line - top).unwrap_or(0),
            },
        });
    } else {
        view.cursor = None;
    }
    buf.set_line(
        inner.x,
        inner.bottom().saturating_sub(1),
        &hint_line(ctx, &hints, usize::from(inner.width), None),
        inner.width,
    );
}

/// The hits of the option rows of `card`, registered as list rows of `layer`.
pub fn row_hits(card: &Card, layer: u64, base: usize, width: u16) -> Vec<Hit> {
    let mut hits = Vec::new();
    for (index, pair) in card.rows.windows(2).enumerate() {
        hits.push(Hit {
            line: base + pair[0],
            lines: pair[1].saturating_sub(pair[0]).max(1),
            col: 0,
            width,
            target: Target::ListRow { layer, index },
        });
    }
    hits
}

// ---------------------------------------------------------------------------------------------------------------
// countdown
// ---------------------------------------------------------------------------------------------------------------

/// A timer the card shows: started at `from`, `seconds` long, stopped by the first interaction.
#[derive(Debug)]
pub struct Countdown {
    deadline: Instant,
    stopped: Cell<bool>,
}

impl Countdown {
    pub fn new(from: Instant, seconds: u64) -> Self {
        Self {
            deadline: from + Duration::from_secs(seconds),
            stopped: Cell::new(false),
        }
    }

    /// Whether it still counts down at `now`.
    pub fn running(&self, now: Instant) -> bool {
        !self.stopped.get() && now < self.deadline
    }

    /// Whole seconds left, rounded up so the card never shows 0s while it still waits.
    pub fn remaining(&self, now: Instant) -> u64 {
        let left = self.deadline.saturating_duration_since(now);
        left.as_millis().div_ceil(1000) as u64
    }

    /// Whether it was still running.
    pub fn stop(&self, now: Instant) -> bool {
        let was = self.running(now);
        self.stopped.set(true);
        was
    }

    /// When the shown second changes next.
    pub fn next_in(&self, now: Instant) -> Option<Duration> {
        if !self.running(now) {
            return None;
        }
        let left = self.deadline.saturating_duration_since(now).as_millis() as u64;
        Some(Duration::from_millis(((left.max(1) - 1) % 1000) + 1))
    }

    /// Whether the deadline passed (a confirmation's expiry answers then).
    pub fn expired(&self, now: Instant) -> bool {
        now >= self.deadline
    }

    /// The expiry instant of this countdown (independent of visual ticks or focus).
    pub fn expiry_deadline(&self) -> Instant {
        self.deadline
    }
}

/// The ids of the options a timed-out question takes: a choice its first recommended option, a multi all of them.
pub fn recommended_ids(question: &Question) -> Vec<String> {
    if !matches!(question.kind, QuestionType::Choice | QuestionType::Multi) {
        return Vec::new();
    }
    let ids = question
        .options
        .iter()
        .filter(|option| option.recommended == Some(true))
        .map(|option| option.id.clone());
    if question.kind == QuestionType::Multi {
        ids.collect()
    } else {
        ids.take(1).collect()
    }
}

/// The labels of the options [`recommended_ids`] takes.
pub fn recommended_labels(question: &Question) -> Vec<String> {
    let ids = recommended_ids(question);
    question
        .options
        .iter()
        .filter(|option| ids.contains(&option.id))
        .map(|option| option.label.clone())
        .collect()
}

/// Seconds the whole batch waits before its recommended options are taken: every question must carry the same timeout
/// and a recommended option (`autoSeconds`).
pub fn auto_seconds(questions: &[Question]) -> Option<u64> {
    let seconds = questions.first()?.timeout_seconds?;
    questions
        .iter()
        .all(|question| {
            question.timeout_seconds == Some(seconds) && !recommended_ids(question).is_empty()
        })
        .then_some(u64::from(seconds))
}

// ---------------------------------------------------------------------------------------------------------------
// the tabbed dialog
// ---------------------------------------------------------------------------------------------------------------

/// An answer given to one question.
#[derive(Debug, Clone, PartialEq)]
struct Given {
    answer: String,
    reply: Reply,
}

/// The ask dialog layer: `ask` requests.
pub struct AskLayer {
    id: u64,
    request_id: String,
    questions: Vec<Question>,
    views: Vec<CardView>,
    approval: bool,
    tab: usize,
    cursor: usize,
    expanded: bool,
    typing: bool,
    answers: BTreeMap<usize, Given>,
    toggled: Vec<BTreeSet<usize>>,
    drafts: Vec<String>,
    warning: String,
    editor: TextArea,
    countdown: Option<Countdown>,
    /// A lone confirmation's expiry (`confirmInAsk`): `auto: No in Ns`, which no key stops.
    expiry: Option<Countdown>,
    seen_external: u64,
    /// Sticky viewport scroll offset for the scrollable options body (below pinned tabs).
    scroll: Cell<usize>,
    /// Answered or closed: later keys, clicks and deadlines do nothing.
    finished: bool,
}

impl AskLayer {
    /// The layer for `request_id`, which must be an `ask` request in `store`.
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let Some(UiRequest::Ask(ask)) = store.overlay.ui_request(request_id) else {
            return None;
        };
        let mut questions = ask.questions.clone();
        for question in &mut questions {
            if question.kind == QuestionType::Confirm {
                // A confirmation lists No first (`confirmQuestion`), so Enter and a click never confirm by accident.
                // Replies name options by id, so the order is the card's alone.
                question
                    .options
                    .sort_by_key(|option| option.role != Some(OptionRole::No));
            }
        }
        let expiry = match questions.as_slice() {
            [question] if question.kind == QuestionType::Confirm => ask
                .timeout
                .filter(|ms| *ms > 0)
                .map(|ms| Countdown::new(store.now, ms.div_ceil(1000))),
            _ => None,
        };
        let views: Vec<CardView> = questions.iter().map(question_view).collect();
        let mut layer = Self {
            id,
            request_id: request_id.to_string(),
            approval: ask.approval == Some(true)
                || questions.iter().any(|q| q.kind == QuestionType::Approval),
            tab: 0,
            cursor: views.first().map_or(0, start_row),
            expanded: false,
            typing: questions
                .first()
                .is_some_and(|question| question.kind == QuestionType::Text),
            answers: BTreeMap::new(),
            toggled: vec![BTreeSet::new(); questions.len()],
            drafts: vec![String::new(); questions.len()],
            warning: String::new(),
            editor: TextArea::new(""),
            countdown: auto_seconds(&questions).map(|seconds| Countdown::new(store.now, seconds)),
            expiry,
            seen_external: store
                .overlay
                .external
                .as_ref()
                .map_or(0, |external| external.seq),
            scroll: Cell::new(0),
            finished: false,
            questions,
            views,
        };
        layer.editor.set("");
        Some(layer)
    }

    fn multi(&self) -> bool {
        self.questions.len() > 1
    }

    fn on_submit_tab(&self) -> bool {
        self.tab == self.questions.len()
    }

    /// The first interaction stops the countdown and tells the host to hold its own.
    fn interact(&mut self, now: Instant) -> Vec<Action> {
        let Some(countdown) = &self.countdown else {
            return Vec::new();
        };
        if countdown.stop(now) {
            return vec![Action::Overlay(OverlayAction::Hold {
                request_id: self.request_id.clone(),
            })];
        }
        Vec::new()
    }

    fn answer_action(&self, answer: UiAnswer) -> Action {
        Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer,
        })
    }

    /// Every question answered or declined.
    fn finish(&self) -> Vec<Action> {
        if self.answers.is_empty() {
            return vec![self.answer_action(UiAnswer::Cancelled(true))];
        }
        let replies = self
            .questions
            .iter()
            .enumerate()
            .map(|(index, question)| {
                self.answers
                    .get(&index)
                    .map(|given| given.reply.clone())
                    .unwrap_or_else(|| Reply::Cancelled {
                        id: question.id.clone(),
                        cancelled: CancelReason::Declined,
                    })
            })
            .collect();
        vec![self.answer_action(UiAnswer::Replies(replies))]
    }

    /// Records question `index`'s answer from the option rows picked and the text typed, then moves on.
    fn answer(
        &mut self,
        index: usize,
        picked: &BTreeSet<usize>,
        text: Option<String>,
    ) -> Vec<Action> {
        let Some(question) = self.questions.get(index) else {
            return Vec::new();
        };
        let rows: Vec<_> = picked
            .iter()
            .filter_map(|at| question.options.get(*at))
            .collect();
        let mut parts: Vec<String> = rows.iter().map(|option| option.label.clone()).collect();
        parts.extend(text.iter().cloned());
        let reply = Reply::Answer {
            id: question.id.clone(),
            picks: rows.iter().map(|option| option.id.clone()).collect(),
            text: text.filter(|text| !text.is_empty()),
            auto: None,
        };
        self.answers.insert(
            index,
            Given {
                answer: parts.join(", "),
                reply,
            },
        );
        if !self.multi() {
            return self.finish();
        }
        self.tab = if index + 1 < self.questions.len() {
            index + 1
        } else {
            self.questions.len()
        };
        self.enter_tab();
        Vec::new()
    }

    /// Cursor, editor and warning for the tab just reached.
    fn enter_tab(&mut self) {
        self.scroll.set(0);
        self.cursor = self.views.get(self.tab).map_or(0, start_row);
        self.warning.clear();
        self.typing = self
            .questions
            .get(self.tab)
            .is_some_and(|question| question.kind == QuestionType::Text);
        let draft = if self.typing {
            self.drafts.get(self.tab).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        self.editor.set(&draft);
    }

    fn move_tab(&mut self, step: isize) {
        let count = self.questions.len() as isize + 1;
        self.tab = (self.tab as isize + step).rem_euclid(count) as usize;
        self.enter_tab();
    }

    /// The write-in row when it is one of the question's own options (an approval's deny-with-a-note): the answer
    /// picks that option and the text rides beside it (`checkedReplies` rejects a confirm or approval reply with no
    /// pick, and `permissionAnswer` reads the note from the `deny_note` pick).
    fn own_write_in(&self) -> Option<usize> {
        let question = self.questions.get(self.tab)?;
        let row = write_in_row(self.views.get(self.tab)?)?;
        (question.kind != QuestionType::Multi && row < question.options.len()).then_some(row)
    }

    fn submit_typed(&mut self, value: &str) -> Vec<Action> {
        let text = value.trim().to_string();
        self.editor.set("");
        if let Some(row) = self.own_write_in() {
            // No note typed: the option alone (a deny-with-a-note without a note is a plain deny).
            self.typing = false;
            if let Some(draft) = self.drafts.get_mut(self.tab) {
                draft.clone_from(&text);
            }
            let tab = self.tab;
            return self.answer(
                tab,
                &BTreeSet::from([row]),
                (!text.is_empty()).then_some(text),
            );
        }
        if text.is_empty() {
            // A free-text question has no rows to fall back to: stay in the editor so the next keys are typed.
            if self
                .questions
                .get(self.tab)
                .is_some_and(|question| question.kind == QuestionType::Text)
            {
                self.warning = "Type an answer, then press Enter".to_string();
            } else {
                self.typing = false;
            }
            return Vec::new();
        }
        self.typing = false;
        if let Some(draft) = self.drafts.get_mut(self.tab) {
            *draft = text.clone();
        }
        let picked = self.toggled.get(self.tab).cloned().unwrap_or_default();
        let tab = self.tab;
        self.answer(tab, &picked, Some(text))
    }

    fn toggle(&mut self) {
        if let Some(set) = self.toggled.get_mut(self.tab)
            && !set.remove(&self.cursor)
        {
            set.insert(self.cursor);
        }
    }

    fn choose(&mut self) -> Vec<Action> {
        let Some(question) = self.questions.get(self.tab) else {
            return Vec::new();
        };
        let count = question.options.len();
        let multi = question.kind == QuestionType::Multi;
        let view = &self.views[self.tab];
        if write_in_row(view) == Some(self.cursor) {
            self.typing = true;
            let draft = self.drafts.get(self.tab).cloned().unwrap_or_default();
            self.editor.set(&draft);
            return Vec::new();
        }
        if !multi {
            let picked = BTreeSet::from([self.cursor]);
            let tab = self.tab;
            return self.answer(tab, &picked, None);
        }
        // Multi-select: Enter on an option toggles it; only the Submit row answers.
        if self.cursor < count {
            self.toggle();
            return Vec::new();
        }
        let picked = self.toggled.get(self.tab).cloned().unwrap_or_default();
        if picked.is_empty() {
            self.warning = "Select at least one option, or write an answer".to_string();
            return Vec::new();
        }
        let tab = self.tab;
        self.answer(tab, &picked, None)
    }

    fn question_key(&mut self, key: &KeyEvent, store: &Store) -> Vec<Action> {
        self.warning.clear();
        let count = self
            .views
            .get(self.tab)
            .map_or(0, |view| view.options.len());
        let multi_question = self
            .questions
            .get(self.tab)
            .is_some_and(|question| question.kind == QuestionType::Multi);
        let command = store.keymap.command(KeyContext::List, key);
        let plain = key.modifiers.is_empty();
        match (command, key.code) {
            (Some(cmd::SELECT_UP), _) => self.cursor = self.cursor.saturating_sub(1),
            (Some(cmd::SELECT_DOWN), _) => {
                self.cursor = (self.cursor + 1).min(count.saturating_sub(1));
            }
            // Number keys only move the cursor, so a stray digit never answers or toggles.
            (_, KeyCode::Char(digit @ '1'..='9'))
                if plain && usize::from(digit as u8 - b'0') <= count =>
            {
                self.cursor = usize::from(digit as u8 - b'1');
            }
            // One question: tab shows a forwarded body whole (several questions move between tabs with it).
            (_, KeyCode::Tab) if !self.multi() && plain => self.expanded = !self.expanded,
            _ if multi_question
                && store.keymap.command(KeyContext::Dialog, key) == Some(cmd::ASK_TOGGLE)
                && self
                    .questions
                    .get(self.tab)
                    .is_some_and(|question| self.cursor < question.options.len()) =>
            {
                self.toggle();
            }
            (Some(cmd::SELECT_CONFIRM), _) => return self.choose(),
            _ => {}
        }
        Vec::new()
    }

    fn handle_typing(&mut self, key: &KeyEvent, store: &Store) -> Vec<Action> {
        match self.editor.handle_key(key, &store.keymap) {
            AreaEvent::Cancel => {
                if let Some(draft) = self.drafts.get_mut(self.tab) {
                    *draft = self.editor.text().to_string();
                }
                self.typing = false;
                self.editor.set("");
                Vec::new()
            }
            AreaEvent::Submit => {
                let value = self.editor.text().to_string();
                self.submit_typed(&value)
            }
            AreaEvent::External => vec![Action::Overlay(OverlayAction::EditExternally {
                request_id: self.request_id.clone(),
                text: self.editor.text().to_string(),
            })],
            AreaEvent::Changed => {
                self.warning.clear();
                Vec::new()
            }
            AreaEvent::Ignored => Vec::new(),
        }
    }

    fn keys(&mut self, key: &KeyEvent, store: &Store) -> Vec<Action> {
        if self.typing {
            return self.handle_typing(key, store);
        }
        let dialog = store.keymap.command(KeyContext::Dialog, key);
        if self.multi() && dialog == Some(cmd::ASK_NEXT) {
            self.move_tab(1);
            return Vec::new();
        }
        if self.multi() && dialog == Some(cmd::ASK_PREVIOUS) {
            self.move_tab(-1);
            return Vec::new();
        }
        if store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL) {
            return self.finish();
        }
        if self.on_submit_tab() {
            if store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CONFIRM)
                && self.answers.len() == self.questions.len()
            {
                return self.finish();
            }
            return Vec::new();
        }
        self.question_key(key, store)
    }

    fn may_confirm(&self) -> bool {
        let Some(view) = self.views.get(self.tab) else {
            return false;
        };
        click_may_confirm(
            view.options.first().map(|option| option.label.as_str()),
            view.options.iter().any(|option| option.danger),
        )
    }

    // ---- drawing -------------------------------------------------------------------------------------------------

    fn name_of(&self, index: usize) -> String {
        self.questions
            .get(index)
            .map(|question| {
                clean(
                    &question
                        .header
                        .clone()
                        .unwrap_or_else(|| format!("Q{}", index + 1)),
                )
            })
            .unwrap_or_default()
    }

    fn tabs_line(
        &self,
        ctx: &Ctx<'_>,
        max_width: usize,
    ) -> (Line<'static>, Vec<(u16, u16, usize)>) {
        let theme = ctx.theme;
        let selected_bg = crate::ui::design::selected_row_style(theme);
        let mut items: Vec<(usize, Vec<Span<'static>>, usize)> =
            Vec::with_capacity(self.questions.len() + 1);
        for index in 0..self.questions.len() {
            let answered = self.answers.contains_key(&index);
            let mark = if answered {
                glyphs::set().state(&crate::protocol::UiState::Done)
            } else {
                glyphs::set().state(&crate::protocol::UiState::Waiting)
            };
            let name = format!(" {} ", self.name_of(index));
            let active = index == self.tab;
            let mark_style = theme.style(if answered {
                Token::Success
            } else {
                Token::Muted
            });
            let name_style = if active {
                theme.style(Token::Text)
            } else {
                theme.style(if answered {
                    Token::Success
                } else {
                    Token::Muted
                })
            };
            let (lead, mark_style, name_style) = if active {
                (
                    Span::styled(" ", theme.style(Token::Text).patch(selected_bg)),
                    mark_style.patch(selected_bg),
                    name_style.patch(selected_bg),
                )
            } else {
                (
                    Span::styled(" ", theme.style(Token::Muted)),
                    mark_style,
                    name_style,
                )
            };
            let parts = vec![
                lead,
                Span::styled(mark, mark_style),
                Span::styled(name, name_style),
            ];
            let width: usize = parts.iter().map(|span| str_width(&span.content)).sum();
            items.push((index, parts, width));
        }
        let submit = format!(
            " {} Submit ",
            crate::theme::glyphs::set().state(&crate::protocol::UiState::Done)
        );
        let submit_style = if self.tab == self.questions.len() {
            theme.style(Token::Text).patch(selected_bg)
        } else if self.answers.len() == self.questions.len() {
            theme.style(Token::Success)
        } else {
            theme.style(Token::Dim)
        };
        let submit_parts = vec![Span::styled(submit, submit_style)];
        let submit_w: usize = submit_parts
            .iter()
            .map(|span| str_width(&span.content))
            .sum();
        items.push((self.questions.len(), submit_parts, submit_w));

        let total_w: usize =
            items.iter().map(|(_, _, w)| *w).sum::<usize>() + items.len().saturating_sub(1);
        let count = items.len();
        let active = self.tab.min(count.saturating_sub(1));
        let (first, last) = if total_w <= max_width || count <= 1 {
            (0, count.saturating_sub(1))
        } else {
            let left_mark = format!("{} ", glyphs::set().arrow_left);
            let right_mark = format!(" {}", glyphs::set().arrow_right);
            let lw = str_width(&left_mark);
            let rw = str_width(&right_mark);
            let fits = |lo: usize, hi: usize| -> bool {
                let tabs_w: usize = items[lo..=hi].iter().map(|(_, _, w)| *w).sum::<usize>()
                    + hi.saturating_sub(lo);
                let extra = usize::from(lo > 0) * lw + usize::from(hi + 1 < count) * rw;
                tabs_w + extra <= max_width
            };
            let mut lo = active;
            let mut hi = active;
            loop {
                let mut grew = false;
                if hi + 1 < count && fits(lo, hi + 1) {
                    hi += 1;
                    grew = true;
                }
                if lo > 0 && fits(lo - 1, hi) {
                    lo -= 1;
                    grew = true;
                }
                if !grew {
                    break;
                }
            }
            (lo, hi)
        };

        let mut spans: Vec<Span<'static>> = Vec::new();
        let mut spots = Vec::new();
        let mut column: u16 = 0;
        if first > 0 {
            let left_mark = format!("{} ", glyphs::set().arrow_left);
            column += u16::try_from(str_width(&left_mark)).unwrap_or(0);
            spans.push(Span::styled(left_mark, theme.style(Token::Muted)));
        }
        for (pos, (index, parts, width)) in items[first..=last].iter().enumerate() {
            if pos > 0 {
                spans.push(Span::raw(" "));
                column += 1;
            }
            let room = max_width.saturating_sub(usize::from(column));
            if *width <= room {
                spots.push((column, u16::try_from(*width).unwrap_or(0), *index));
                column += u16::try_from(*width).unwrap_or(0);
                spans.extend(parts.iter().cloned());
            } else if room > 0 {
                let cut = truncate_line(&Line::from(parts.clone()), room);
                let cut_w: usize = cut.spans.iter().map(|s| str_width(&s.content)).sum();
                spots.push((column, u16::try_from(cut_w).unwrap_or(0), *index));
                column += u16::try_from(cut_w).unwrap_or(0);
                spans.extend(cut.spans);
            }
        }
        if last + 1 < count {
            let right_mark = format!(" {}", glyphs::set().arrow_right);
            spans.push(Span::styled(right_mark, theme.style(Token::Muted)));
        }
        (Line::from(spans), spots)
    }

    fn content(&self, ctx: &Ctx<'_>, width: u16) -> Content {
        let theme = ctx.theme;
        let mut content = Content::default();
        let w = usize::from(width);
        if self.multi() {
            let (line, spots) = self.tabs_line(ctx, w.saturating_sub(1).max(1));
            for (col, tab_width, index) in spots {
                content.pinned_hits.push(Hit {
                    line: content.pinned.len(),
                    lines: 1,
                    col: col + 1,
                    width: tab_width,
                    target: Target::Tab {
                        layer: self.id,
                        index,
                    },
                });
            }
            let mut row = vec![Span::raw(" ")];
            row.extend(line.spans);
            content.pinned.push(Line::from(row));
            content.pinned.push(Line::default());
        }
        if self.on_submit_tab() {
            for index in 0..self.questions.len() {
                let given = self.answers.get(&index);
                let mut spans = vec![Span::styled(
                    format!("{}: ", self.name_of(index)),
                    theme.style(Token::Muted),
                )];
                spans.push(match given {
                    Some(given) => Span::styled(clean(&given.answer), theme.style(Token::Text)),
                    None => Span::styled("(unanswered)", theme.style(Token::Warning)),
                });
                add(&mut content.lines, Span::raw(" "), Line::from(spans), w);
            }
            content.lines.push(Line::default());
            let (text, token) = if self.answers.len() == self.questions.len() {
                (
                    format!("{} to submit", key_text(ctx.store, cmd::SELECT_CONFIRM)),
                    Token::Success,
                )
            } else {
                (
                    "Answer every question to submit".to_string(),
                    Token::Warning,
                )
            };
            add(
                &mut content.lines,
                Span::raw(" "),
                Line::from(Span::styled(text, theme.style(token))),
                w,
            );
            return content;
        }
        let Some(question) = self.questions.get(self.tab) else {
            return content;
        };
        let view = &self.views[self.tab];
        let kind = if question.kind == QuestionType::Multi {
            "Choose one or more, then Submit selection"
        } else {
            "Choose one"
        };
        add(
            &mut content.lines,
            Span::raw(" "),
            Line::from(Span::styled(
                format!(
                    "Question {} of {}{}{kind}",
                    self.tab + 1,
                    self.questions.len(),
                    glyphs::set().sep
                ),
                theme.style(Token::Muted),
            )),
            w,
        );
        let now = ctx.now;
        let countdown = match (&self.countdown, &self.expiry) {
            (Some(countdown), _) if countdown.running(now) => Some(countdown_text(
                &recommended_labels(question),
                countdown.remaining(now),
            )),
            (_, Some(expiry)) if expiry.running(now) => {
                Some(countdown_text(&["No".to_string()], expiry.remaining(now)))
            }
            _ => None,
        };
        // The editor's rows: the write-in's title, then the text.
        let editor_lines = self
            .typing
            .then(|| self.editor.lines(ctx, width.saturating_sub(2), 6));
        let state = CardState {
            cursor: self.cursor,
            // Several questions use tab to move between them: their bodies show whole.
            expanded: self.expanded || self.multi(),
            toggled: self.toggled.get(self.tab).cloned().unwrap_or_default(),
            answer: self
                .answers
                .get(&self.tab)
                .map(|given| given.answer.clone()),
            warning: (!self.warning.is_empty()).then(|| self.warning.clone()),
            countdown,
            editor: editor_lines.as_ref().map(|(lines, _)| lines.clone()),
            hide_rows: question.kind == QuestionType::Text && self.typing,
        };
        let card = render_card(ctx, view, &state, width);
        let base = content.lines.len();
        if !self.typing {
            content.hits.extend(row_hits(&card, self.id, base, width));
            if let (Some(start), Some(end)) =
                (card.rows.get(self.cursor), card.rows.get(self.cursor + 1))
            {
                content.focus = Some((base + start, base + end));
            }
        }
        if let Some((_, (row, col))) = editor_lines {
            // Blank line, then the editor rows, each led by one space.
            let editor_top = base + card.lines.len() - state.editor.as_ref().map_or(0, Vec::len);
            content.cursor = Some((editor_top + row, col + 1));
            content.focus = Some((editor_top + row, editor_top + row + 1));
        }
        content.lines.extend(card.lines);
        content
    }

    fn hints(&self, store: &Store) -> Vec<Hint> {
        let confirm = key_text(store, cmd::SELECT_CONFIRM);
        let cancel = key_text(store, cmd::SELECT_CANCEL);
        if self.typing {
            return vec![
                hint(key_text(store, cmd::SUBMIT), "submit", 0),
                hint(cancel, "back", 1),
                hint(key_text(store, cmd::EDITOR_EXTERNAL), "external editor", 3),
            ];
        }
        let question = self.questions.get(self.tab);
        let mut hints = Vec::new();
        if self.multi() {
            hints.push(hint(
                format!(
                    "{}/{}",
                    key_text(store, cmd::ASK_PREVIOUS),
                    key_text(store, cmd::ASK_NEXT)
                ),
                "questions",
                3,
            ));
        }
        if question.is_some() {
            hints.push(hint(
                format!("{}/1-9", super::list_kit::move_key(store)),
                "move",
                2,
            ));
        }
        match question.map(|question| question.kind.clone()) {
            None => hints.push(hint(confirm, "submit", 0)),
            Some(QuestionType::Multi) => hints.push(hint(
                format!("{}/{confirm}", key_text(store, cmd::ASK_TOGGLE)),
                "toggle",
                0,
            )),
            Some(_) => hints.push(hint(confirm, "select", 0)),
        }
        if question.is_some() && !self.multi() {
            let more = self
                .views
                .get(self.tab)
                .is_some_and(|view| has_more(view, usize::from(DIALOG_WIDTH - 4)));
            if more {
                hints.push(hint(
                    "tab",
                    if self.expanded { "less" } else { "show all" },
                    4,
                ));
            }
        }
        hints.push(hint(cancel, "cancel", 1));
        hints
    }
}

impl Component for AskLayer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        let content = self.content(ctx, width.saturating_sub(4));
        u16::try_from(content.pinned.len() + content.lines.len())
            .unwrap_or(u16::MAX)
            .saturating_add(4)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let content = self.content(ctx, content_width(area));
        let (title, border) = approval::decorate(
            if self.approval {
                "Permission"
            } else {
                "Question"
            },
            self.approval,
        );
        paint_dialog_with_scroll(
            ctx,
            area,
            &title,
            border,
            self.id,
            &content,
            self.hints(ctx.store),
            Some(&self.scroll),
            buf,
            view,
        );
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        if !ctx.focused || self.finished {
            return None;
        }
        let auto = self
            .countdown
            .as_ref()
            .and_then(|countdown| countdown.next_in(ctx.now));
        let expiry = self
            .expiry
            .as_ref()
            .and_then(|expiry| expiry.next_in(ctx.now));
        auto.into_iter().chain(expiry).min()
    }
}

impl AskLayer {
    /// Marks the dialog finished once `actions` answer it.
    fn settle(&mut self, actions: Vec<Action>) -> KeyOutcome {
        self.finished |= actions
            .iter()
            .any(|action| matches!(action, Action::Overlay(OverlayAction::AnswerUi { .. })));
        KeyOutcome::Consumed(actions)
    }
}

impl Layer for AskLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.finished {
            return KeyOutcome::consumed();
        }
        // Any key hands the dialog to the person: it never takes a half-given answer.
        let mut actions = self.interact(store.now);
        actions.extend(self.keys(key, store));
        self.settle(actions)
    }

    fn handle_pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        let pressed = matches!(
            event,
            PointerEvent::Click { .. }
                | PointerEvent::DoubleClick { .. }
                | PointerEvent::Scroll { .. }
        );
        if !pressed || self.finished {
            return KeyOutcome::consumed();
        }
        let mut actions = self.interact(store.now);
        match event {
            PointerEvent::Click {
                target: Target::Tab { index, .. },
                ..
            } if self.multi() && !self.typing => {
                self.tab = (*index).min(self.questions.len());
                self.enter_tab();
            }
            PointerEvent::Click {
                target: Target::ListRow { index, .. },
                ..
            }
            | PointerEvent::DoubleClick {
                target: Target::ListRow { index, .. },
                ..
            } if !self.typing && !self.on_submit_tab() => {
                let count = self
                    .views
                    .get(self.tab)
                    .map_or(0, |view| view.options.len());
                if *index < count {
                    // A click on the row that was already selected (or a double click) confirms, unless a safe
                    // or destructive answer makes that a keyboard act.
                    let confirms = (*index == self.cursor
                        || matches!(event, PointerEvent::DoubleClick { .. }))
                        && self.may_confirm();
                    self.cursor = *index;
                    self.warning.clear();
                    if confirms {
                        actions.extend(self.choose());
                    }
                }
            }
            PointerEvent::Scroll { dy, .. } if !self.typing && !self.on_submit_tab() => {
                let count = self
                    .views
                    .get(self.tab)
                    .map_or(0, |view| view.options.len());
                self.cursor = if *dy < 0 {
                    self.cursor.saturating_sub(1)
                } else if *dy > 0 {
                    (self.cursor + 1).min(count.saturating_sub(1))
                } else {
                    self.cursor
                };
            }
            _ => {}
        }
        self.settle(actions)
    }

    /// A lone confirmation's expiry times its question out (`AskDialog.timeOut`), whatever was pressed.
    fn tick(&mut self, now: Instant, _store: &Store) -> Vec<Action> {
        match &self.expiry {
            Some(expiry) if !self.finished && expiry.expired(now) => {
                self.finished = true;
                let replies = self
                    .questions
                    .iter()
                    .map(|question| Reply::Cancelled {
                        id: question.id.clone(),
                        cancelled: CancelReason::Timeout,
                    })
                    .collect();
                vec![self.answer_action(UiAnswer::Replies(replies))]
            }
            _ => Vec::new(),
        }
    }

    fn next_deadline(&self, _store: &Store) -> Option<Instant> {
        (!self.finished)
            .then(|| self.expiry.as_ref().map(Countdown::expiry_deadline))
            .flatten()
    }

    fn handle_paste(&mut self, text: &str, store: &Store) -> KeyOutcome {
        if self.finished {
            return KeyOutcome::consumed();
        }
        let actions = self.interact(store.now);
        if self.typing {
            self.editor.handle_paste(text);
        }
        KeyOutcome::Consumed(actions)
    }

    fn sync(&mut self, store: &Store) {
        let Some(external) = store.overlay.external.as_ref() else {
            return;
        };
        if external.seq <= self.seen_external || external.request_id != self.request_id {
            return;
        }
        self.seen_external = external.seq;
        match &external.result {
            Ok(text) => {
                if self.typing {
                    self.editor.set(text.strip_suffix('\n').unwrap_or(text));
                }
            }
            Err(error) => self.warning = format!("External editor failed: {error}"),
        }
    }
}

#[cfg(test)]
mod tests;
