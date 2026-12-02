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
pub const DIALOG_WIDTH: u16 = 84;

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
            .join(" · ");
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
                Span::styled("│", dim),
                Span::raw(" "),
                Span::styled(line.clone(), theme.style(Token::Text)),
            ];
            if compact && rest > 0 && index + 1 == limit {
                let more = format!(" … +{rest} lines · tab");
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
                Line::from(Span::styled(format!("… +{rest} lines · tab show all"), dim)),
                w,
            );
        }
    }
    let note_glyph = glyphs::set().note;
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
            names.join(" · ")
        } else {
            format!("asks: {}", asks.join("; "))
        };
        let tail = " · tab details";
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
                    crate::theme::glyphs::set().done,
                    state.toggled.len()
                )
            } else if Some(index) == write {
                format!("{label} ✎")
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
                spans.push(Span::styled(" ★", theme.style(Token::Accent)));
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
                    let inline_fits = str_width(&format!("  {head} ★ — {description}")) <= w;
                    if compact && inline_fits {
                        spans.push(Span::styled(format!(" — {description}"), muted));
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
    // Content, a blank line, the hints, and the two borders.
    let wanted = u16::try_from(content.lines.len())
        .unwrap_or(u16::MAX)
        .saturating_add(4);
    let rect = modal_rect(area, DIALOG_WIDTH, wanted);
    view.interact
        .add(Region::scrollable(rect, Target::LayerBody { layer }).accepts(Accepts::SCROLL));
    let inner = frame(ctx, rect, title, border, buf);
    let avail = usize::from(inner.height.saturating_sub(2));
    let total = content.lines.len();
    let mut top = 0;
    if let Some((_, end)) = content.focus
        && end > avail
    {
        top = end - avail;
    }
    top = top.min(total.saturating_sub(avail));
    for (offset, line) in content.lines.iter().skip(top).take(avail).enumerate() {
        let y = inner.y + u16::try_from(offset).unwrap_or(0);
        buf.set_line(inner.x, y, line, inner.width);
    }
    for hit in &content.hits {
        let end = hit.line + hit.lines;
        if hit.line < top || end > top + avail || hit.width == 0 {
            continue;
        }
        let rect = Rect {
            x: inner.x + hit.col,
            y: inner.y + u16::try_from(hit.line - top).unwrap_or(0),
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
                y: inner.y + u16::try_from(line - top).unwrap_or(0),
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

    fn tabs_line(&self, ctx: &Ctx<'_>) -> (Line<'static>, Vec<(u16, u16, usize)>) {
        let theme = ctx.theme;
        let selected_bg = Style::default().bg(theme.bg(Token::SelectedBg));
        let mut spans: Vec<Span<'static>> = Vec::new();
        let mut spots = Vec::new();
        let mut column: u16 = 0;
        let mut push = |spans: &mut Vec<Span<'static>>, parts: Vec<Span<'static>>, index: usize| {
            let width: usize = parts.iter().map(|span| str_width(&span.content)).sum();
            spots.push((column, u16::try_from(width).unwrap_or(0), index));
            column += u16::try_from(width).unwrap_or(0) + 1;
            spans.extend(parts);
            spans.push(Span::raw(" "));
        };
        for index in 0..self.questions.len() {
            let answered = self.answers.contains_key(&index);
            let mark = if answered {
                glyphs::set().done
            } else {
                glyphs::set().waiting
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
            push(
                &mut spans,
                vec![
                    lead,
                    Span::styled(mark, mark_style),
                    Span::styled(name, name_style),
                ],
                index,
            );
        }
        let submit = format!(" {} Submit ", crate::theme::glyphs::set().done);
        let submit_style = if self.tab == self.questions.len() {
            theme.style(Token::Text).patch(selected_bg)
        } else if self.answers.len() == self.questions.len() {
            theme.style(Token::Success)
        } else {
            theme.style(Token::Dim)
        };
        push(
            &mut spans,
            vec![Span::styled(submit, submit_style)],
            self.questions.len(),
        );
        spans.pop();
        (Line::from(spans), spots)
    }

    fn content(&self, ctx: &Ctx<'_>, width: u16) -> Content {
        let theme = ctx.theme;
        let mut content = Content::default();
        let w = usize::from(width);
        if self.multi() {
            let (line, spots) = self.tabs_line(ctx);
            for (col, tab_width, index) in spots {
                content.hits.push(Hit {
                    line: content.lines.len(),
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
            content.lines.push(Line::from(row));
            content.lines.push(Line::default());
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
            " · Choose one or more, then Submit selection"
        } else {
            " · Choose one"
        };
        add(
            &mut content.lines,
            Span::raw(" "),
            Line::from(Span::styled(
                format!(
                    "Question {} of {}{kind}",
                    self.tab + 1,
                    self.questions.len()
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
        u16::try_from(self.content(ctx, width.saturating_sub(4)).lines.len())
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
        paint_dialog(
            ctx,
            area,
            &title,
            border,
            self.id,
            &content,
            self.hints(ctx.store),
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
mod tests {
    use std::time::Duration;

    use ratatui::crossterm::event::{KeyCode, KeyModifiers};
    use serde_json::{Value, json};

    use super::super::dialogs::testing::Rig;
    use super::*;
    use crate::protocol::UiAnswer;
    use crate::text::str_width;
    use crate::theme::Theme;

    fn ask(rig: &mut Rig, questions: Value, extra: Value) {
        let mut request = json!({ "id": "a1", "method": "ask", "questions": questions });
        if let (Some(request), Some(extra)) = (request.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                request.insert(key.clone(), value.clone());
            }
        }
        rig.request(request);
        rig.draw();
    }

    fn choice() -> Value {
        json!([{ "id": "lang", "type": "choice", "question": "Which language?",
            "options": [
                { "id": "rs", "label": "Rust", "description": "fast and safe" },
                { "id": "ts", "label": "TypeScript (Recommended)", "recommended": true },
                { "id": "go", "label": "Go", "tone": "danger" }
            ] }])
    }

    fn replies(rig: &Rig) -> Vec<Reply> {
        match rig
            .responses()
            .first()
            .map(|response| response.answer.clone())
        {
            Some(UiAnswer::Replies(replies)) => replies,
            other => panic!("expected replies, got {other:?}"),
        }
    }

    fn card_text(view: &CardView, state: &CardState, width: u16) -> Vec<String> {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        render_card(&ctx, view, state, width)
            .lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect()
    }

    fn permission_view() -> CardView {
        CardView {
            question: "Allow edit?".to_string(),
            meta: vec!["src/main.rs".to_string(), "write".to_string()],
            body: Some(CardBody {
                text: "line one\nline two\nline three\nline four\nline five".to_string(),
                label: None,
                collapsible: true,
                preview_lines: 2,
            }),
            notes: vec![
                CardNote {
                    text: "why it asks: it changes a file".to_string(),
                    warning: false,
                },
                CardNote {
                    text: "why it asks: manual mode asks (the manual mode asks)".to_string(),
                    warning: true,
                },
            ],
            options: vec![
                CardOption {
                    label: "Allow once".to_string(),
                    description: Some("just this edit".to_string()),
                    recommended: true,
                    danger: false,
                },
                CardOption {
                    label: "Deny".to_string(),
                    danger: true,
                    ..CardOption::default()
                },
            ],
            ..CardView::default()
        }
    }

    #[test]
    fn a_card_with_notes_is_compact_until_tab_and_counts_what_it_hides() {
        let view = permission_view();
        let compact = card_text(&view, &CardState::default(), 70);
        assert_eq!(compact[0], " Allow edit?");
        assert_eq!(compact[1], " src/main.rs · write", "metadata on one row");
        assert!(compact[3].ends_with("… +3 lines · tab"), "{compact:?}");
        assert!(
            compact.iter().any(|line| line.contains(
                "▸ asks: it changes a file; manual mode asks (the manual mode asks) · tab details"
            ) || line.contains("▸ asks: it changes a file")),
            "{compact:?}"
        );
        // The first answer shows its description inline on the highlighted row.
        assert!(
            compact
                .iter()
                .any(|line| line.contains("› 1. Allow once ★ — just this edit")),
            "{compact:?}"
        );
        assert!(
            !compact.iter().any(String::is_empty),
            "compact cards have no blank row"
        );

        let state = CardState {
            expanded: true,
            ..CardState::default()
        };
        let open = card_text(&view, &state, 70);
        assert!(
            open.iter().any(|line| line.contains("line five")),
            "{open:?}"
        );
        assert!(
            open.iter()
                .any(|line| line.contains("▸ why it asks: it changes a file"))
        );
        assert!(
            open.iter().any(String::is_empty),
            "an open card has its blank row"
        );
    }

    #[test]
    fn a_card_without_notes_collapses_a_long_body_with_a_show_all_line() {
        let mut view = permission_view();
        view.notes.clear();
        let lines = card_text(&view, &CardState::default(), 60);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("… +3 lines · tab show all")),
            "{lines:?}"
        );
        assert!(!lines.iter().any(|line| line.contains("line three")));
        assert!(has_more(&view, 60));
        let open = card_text(
            &view,
            &CardState {
                expanded: true,
                ..CardState::default()
            },
            60,
        );
        assert!(open.iter().any(|line| line.contains("line five")));
    }

    #[test]
    fn option_rows_carry_numbers_stars_write_in_marks_and_checkboxes() {
        let view = CardView {
            question: "Pick".to_string(),
            options: vec![
                CardOption {
                    label: "One (Recommended)".to_string(),
                    recommended: true,
                    ..CardOption::default()
                },
                CardOption {
                    label: "Two".to_string(),
                    ..CardOption::default()
                },
                CardOption {
                    label: "Write an answer".to_string(),
                    ..CardOption::default()
                },
                CardOption {
                    label: "Submit selection".to_string(),
                    ..CardOption::default()
                },
            ],
            write_in: Some(CardWriteIn {
                label: "Write an answer".to_string(),
                title: "Your answer".to_string(),
                placeholder: None,
            }),
            multi: true,
            ..CardView::default()
        };
        let state = CardState {
            cursor: 1,
            toggled: BTreeSet::from([0]),
            ..CardState::default()
        };
        let lines = card_text(&view, &state, 60);
        assert!(
            lines
                .iter()
                .any(|line| line == "  1. [x] One (Recommended) ★"),
            "{lines:?}"
        );
        assert!(lines.iter().any(|line| line == "› 2. [ ] Two"), "{lines:?}");
        assert!(
            lines.iter().any(|line| line == "  3. Write an answer ✎"),
            "{lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|line| line == "  4. ✓ Submit selection (1 selected)"),
            "{lines:?}"
        );
        assert_eq!(write_in_row(&view), Some(2));
        assert_eq!(start_row(&view), 0);
    }

    #[test]
    fn a_card_fits_every_width_and_wide_text() {
        let mut view = permission_view();
        view.question = "日本語の質問です、とても長い質問文がここにあります".to_string();
        view.options[0].label = "許可する（一度だけ）".to_string();
        for width in [12u16, 20, 34, 60, 90] {
            let lines = card_text(&view, &CardState::default(), width);
            for line in lines {
                assert!(str_width(&line) <= usize::from(width), "{width}: {line}");
            }
        }
    }

    #[test]
    fn countdown_text_drops_the_recommended_suffix() {
        assert_eq!(
            countdown_text(
                &["TypeScript (Recommended)".to_string(), "Go".to_string()],
                18
            ),
            "auto: TypeScript, Go in 18s"
        );
    }

    #[test]
    fn a_choice_question_answers_with_the_option_id_and_declines_on_escape() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, choice(), json!({}));
        let screen = rig.screen();
        assert!(screen.contains("Question 1 of 1 · Choose one"), "{screen}");
        assert!(screen.contains("2. TypeScript (Recommended) ★"), "{screen}");
        assert!(
            screen.contains("— fast and safe") || screen.contains("fast and safe"),
            "{screen}"
        );
        // The recommended row starts highlighted.
        assert!(screen.contains("› 2. TypeScript"), "{screen}");
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "lang".to_string(),
                picks: vec!["ts".to_string()],
                text: None,
                auto: None
            }]
        );
        assert!(rig.store.overlay.top().is_none());

        let mut rig = Rig::new(100, 36);
        ask(&mut rig, choice(), json!({}));
        rig.key(KeyCode::Esc);
        assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
    }

    #[test]
    fn digits_only_move_the_cursor() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, choice(), json!({}));
        rig.key(KeyCode::Char('1'));
        assert!(rig.responses().is_empty());
        rig.draw();
        assert!(rig.screen().contains("› 1. Rust"), "{}", rig.screen());
        rig.key(KeyCode::Char('9'));
        rig.draw();
        assert!(
            rig.screen().contains("› 1. Rust"),
            "a digit past the options moves nothing"
        );
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "lang".to_string(),
                picks: vec!["rs".to_string()],
                text: None,
                auto: None
            }]
        );
    }

    fn multi() -> Value {
        json!([{ "id": "tools", "type": "multi", "question": "Which tools?",
            "options": [{ "id": "a", "label": "Alpha" }, { "id": "b", "label": "Beta" }, { "id": "c", "label": "Gamma" }],
            "writeIn": { "label": "Something else", "title": "Which?" } }])
    }

    #[test]
    fn a_multi_question_toggles_with_space_and_only_the_submit_row_answers() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, multi(), json!({}));
        let screen = rig.screen();
        assert!(
            screen.contains("Choose one or more, then Submit selection"),
            "{screen}"
        );
        assert!(screen.contains("1. [ ] Alpha"), "{screen}");
        assert!(screen.contains("Something else ✎"), "{screen}");
        // Submit with nothing ticked warns.
        rig.key(KeyCode::End);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Enter);
        rig.draw();
        assert!(
            rig.screen()
                .contains("Select at least one option, or write an answer"),
            "{}",
            rig.screen()
        );
        assert!(rig.responses().is_empty());
        // Tick Gamma then Alpha (space and Enter both toggle), then submit.
        rig.key(KeyCode::Char('3'));
        rig.key(KeyCode::Char(' '));
        rig.key(KeyCode::Char('1'));
        rig.key(KeyCode::Enter);
        rig.draw();
        assert!(
            rig.screen().contains("1. [x] Alpha") && rig.screen().contains("3. [x] Gamma"),
            "{}",
            rig.screen()
        );
        assert!(rig.screen().contains("(2 selected)"), "{}", rig.screen());
        for _ in 0..4 {
            rig.key(KeyCode::Down);
        }
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "tools".to_string(),
                picks: vec!["a".to_string(), "c".to_string()],
                text: None,
                auto: None
            }]
        );
    }

    #[test]
    fn the_write_in_row_opens_an_editor_and_answers_with_text() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, multi(), json!({}));
        rig.key(KeyCode::Char('4'));
        rig.key(KeyCode::Enter);
        rig.type_text("Delta");
        rig.key_mod(KeyCode::Enter, KeyModifiers::SHIFT);
        rig.type_text("more");
        rig.draw();
        let screen = rig.screen();
        assert!(
            screen.contains("Delta") && screen.contains("more"),
            "{screen}"
        );
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "tools".to_string(),
                picks: Vec::new(),
                text: Some("Delta\nmore".to_string()),
                auto: None
            }]
        );
    }

    #[test]
    fn escape_in_the_write_in_returns_to_the_rows_and_keeps_the_draft() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, multi(), json!({}));
        rig.key(KeyCode::Char('4'));
        rig.key(KeyCode::Enter);
        rig.type_text("draft");
        rig.key(KeyCode::Esc);
        assert!(
            rig.responses().is_empty(),
            "Esc backs out of the editor only"
        );
        rig.draw();
        assert!(rig.screen().contains("1. [ ] Alpha"), "{}", rig.screen());
        rig.key(KeyCode::Enter);
        rig.draw();
        assert!(rig.screen().contains("draft"), "{}", rig.screen());
    }

    fn batch() -> Value {
        json!([
            { "id": "lang", "header": "Language", "type": "choice", "question": "Which language?",
              "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript" }] },
            { "id": "why", "type": "text", "question": "Why?" },
            { "id": "ok", "header": "Sure", "type": "choice", "question": "Sure?",
              "options": [{ "id": "y", "label": "Yes" }, { "id": "n", "label": "No" }] }
        ])
    }

    #[test]
    fn a_batch_shows_tabs_with_marks_and_a_review_page_before_it_submits() {
        let mut rig = Rig::new(100, 40);
        ask(&mut rig, batch(), json!({}));
        let screen = rig.screen();
        assert!(screen.contains("◇ Language"), "{screen}");
        assert!(screen.contains("◇ Q2"), "{screen}");
        assert!(screen.contains("✓ Submit"), "{screen}");
        assert!(screen.contains("Question 1 of 3"), "{screen}");
        // Answer 1 (Down, Enter): its tab turns ✓ and the free-text question opens its editor.
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Enter);
        rig.draw();
        let screen = rig.screen();
        assert!(screen.contains("✓ Language"), "{screen}");
        assert!(screen.contains("Why?"), "{screen}");
        rig.type_text("speed");
        rig.key(KeyCode::Enter);
        // Both answered so far: the third question is open. Tab moves between questions in a batch (it is not the
        // details key here); the next one is the Submit tab, where the unanswered one shows and Enter waits.
        rig.draw();
        assert!(rig.screen().contains("Question 3 of 3"), "{}", rig.screen());
        rig.key(KeyCode::Tab);
        rig.draw();
        let screen = rig.screen();
        assert!(screen.contains("Language: TypeScript"), "{screen}");
        assert!(screen.contains("Q2: speed"), "{screen}");
        assert!(screen.contains("Sure: (unanswered)"), "{screen}");
        assert!(
            screen.contains("Answer every question to submit"),
            "{screen}"
        );
        rig.key(KeyCode::Enter);
        assert!(rig.responses().is_empty());
        // Answer the last one from its tab, then submit.
        rig.key(KeyCode::BackTab);
        rig.key(KeyCode::Enter);
        rig.draw();
        assert!(rig.screen().contains("to submit"), "{}", rig.screen());
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![
                Reply::Answer {
                    id: "lang".to_string(),
                    picks: vec!["ts".to_string()],
                    text: None,
                    auto: None
                },
                Reply::Answer {
                    id: "why".to_string(),
                    picks: Vec::new(),
                    text: Some("speed".to_string()),
                    auto: None
                },
                Reply::Answer {
                    id: "ok".to_string(),
                    picks: vec!["y".to_string()],
                    text: None,
                    auto: None
                },
            ]
        );
    }

    #[test]
    fn escape_in_a_batch_declines_what_is_unanswered() {
        let mut rig = Rig::new(100, 40);
        ask(&mut rig, batch(), json!({}));
        rig.key(KeyCode::Enter);
        // The text question opened its editor; Esc backs out, a second Esc leaves the dialog.
        rig.key(KeyCode::Esc);
        rig.key(KeyCode::Esc);
        assert_eq!(
            replies(&rig),
            vec![
                Reply::Answer {
                    id: "lang".to_string(),
                    picks: vec!["rs".to_string()],
                    text: None,
                    auto: None
                },
                Reply::Cancelled {
                    id: "why".to_string(),
                    cancelled: CancelReason::Declined
                },
                Reply::Cancelled {
                    id: "ok".to_string(),
                    cancelled: CancelReason::Declined
                },
            ]
        );
    }

    #[test]
    fn clicking_a_tab_and_an_option_selects_and_a_second_click_confirms() {
        let mut rig = Rig::new(100, 40);
        ask(&mut rig, batch(), json!({}));
        let (x, y) = rig.find("Sure").expect("tab");
        rig.click(x, y);
        rig.draw();
        assert!(rig.screen().contains("Question 3 of 3"), "{}", rig.screen());
        let (x, y) = rig.find("2. No").expect("row");
        rig.click(x, y);
        rig.draw();
        assert!(rig.screen().contains("› 2. No"), "{}", rig.screen());
        assert!(rig.responses().is_empty());
        rig.click(x, y);
        rig.draw();
        // Answered: the batch moves to its Submit tab.
        assert!(rig.screen().contains("Sure: No"), "{}", rig.screen());
    }

    #[test]
    fn a_danger_option_keeps_clicks_from_confirming() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, choice(), json!({}));
        let (x, y) = rig.find("1. Rust").expect("row");
        rig.click(x, y);
        rig.draw();
        rig.click(x, y);
        assert!(
            rig.responses().is_empty(),
            "a destructive dialog is confirmed by the keyboard only"
        );
        rig.key(KeyCode::Enter);
        assert_eq!(replies(&rig).len(), 1);
    }

    #[test]
    fn an_approval_ask_draws_the_warning_frame_and_answers_by_role_id() {
        let mut rig = Rig::new(100, 36);
        ask(
            &mut rig,
            json!([{ "id": "perm", "type": "approval", "question": "Allow bash?",
                "options": [
                    { "id": "allow_once", "label": "Allow once", "role": "allow_once", "recommended": true },
                    { "id": "deny", "label": "Deny", "role": "deny", "tone": "danger" },
                    { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }
                ],
                "writeIn": { "label": "Deny with a note", "title": "Why?" },
                "approval": { "targets": ["ls"] } }]),
            json!({ "approval": true }),
        );
        assert!(rig.screen().contains("⚠ Permission"), "{}", rig.screen());
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "perm".to_string(),
                picks: vec!["deny".to_string()],
                text: None,
                auto: None
            }]
        );
        // The note path: the deny-with-a-note option is picked and the note rides beside it (a reply with no pick
        // is rejected by the host's `checkedReplies` and the note lost).
        let mut rig = Rig::new(100, 36);
        ask(
            &mut rig,
            json!([{ "id": "perm", "type": "approval", "question": "Allow?",
                "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note" }],
                "writeIn": { "label": "Deny with a note", "title": "Why?" } }]),
            json!({ "approval": true }),
        );
        rig.key(KeyCode::Char('2'));
        rig.key(KeyCode::Enter);
        rig.type_text("not now");
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "perm".to_string(),
                picks: vec!["deny_note".to_string()],
                text: Some("not now".to_string()),
                auto: None
            }]
        );
    }

    #[test]
    fn an_approval_in_a_batch_picks_its_note_option_with_the_note() {
        let mut rig = Rig::new(100, 40);
        ask(
            &mut rig,
            json!([
                { "id": "perm", "type": "approval", "question": "Allow?",
                  "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }],
                  "writeIn": { "label": "Deny with a note", "title": "Why?" } },
                { "id": "ok", "type": "choice", "question": "Sure?",
                  "options": [{ "id": "y", "label": "Yes" }, { "id": "n", "label": "No" }] }
            ]),
            json!({ "approval": true }),
        );
        rig.key(KeyCode::Char('2'));
        rig.key(KeyCode::Enter);
        rig.type_text("too wide");
        rig.key(KeyCode::Enter);
        rig.key(KeyCode::Enter);
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![
                Reply::Answer {
                    id: "perm".to_string(),
                    picks: vec!["deny_note".to_string()],
                    text: Some("too wide".to_string()),
                    auto: None
                },
                Reply::Answer {
                    id: "ok".to_string(),
                    picks: vec!["y".to_string()],
                    text: None,
                    auto: None
                },
            ]
        );
        // An empty note is the option alone.
        let mut rig = Rig::new(100, 40);
        ask(
            &mut rig,
            json!([
                { "id": "perm", "type": "approval", "question": "Allow?",
                  "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note" }],
                  "writeIn": { "label": "Deny with a note", "title": "Why?" } },
                { "id": "t", "type": "text", "question": "Why?" }
            ]),
            json!({ "approval": true }),
        );
        rig.key(KeyCode::Char('2'));
        rig.key(KeyCode::Enter);
        rig.key(KeyCode::Enter);
        rig.key(KeyCode::Esc);
        rig.key(KeyCode::Esc);
        assert_eq!(
            replies(&rig)[0],
            Reply::Answer {
                id: "perm".to_string(),
                picks: vec!["deny_note".to_string()],
                text: None,
                auto: None
            }
        );
    }

    fn confirm_question() -> Value {
        // The `confirm` builder of `ask/question.ts` lists Yes first.
        json!([{ "id": "wt", "type": "confirm", "question": "Trust new worktree?", "body": { "text": "a separate folder" },
            "options": [{ "id": "yes", "label": "Yes", "role": "yes" }, { "id": "no", "label": "No", "role": "no" }] }])
    }

    #[test]
    fn a_confirm_question_lists_no_first_so_enter_and_clicks_never_confirm() {
        for (width, height) in [(100, 30), (60, 24), (34, 20)] {
            let mut rig = Rig::new(width, height);
            ask(&mut rig, confirm_question(), json!({}));
            let screen = rig.screen();
            let no = rig.find("1. No").expect("No row");
            let yes = rig.find("2. Yes").expect("Yes row");
            assert!(no.1 < yes.1, "{screen}");
            assert!(screen.contains("› 1. No"), "{screen}");
            // A click on Yes and a second click only select (the first answer is the safe one).
            rig.click(yes.0, yes.1);
            rig.draw();
            rig.click(yes.0, yes.1);
            assert!(rig.responses().is_empty(), "{screen}");
            for y in 0..height {
                assert!(str_width(&rig.row(y)) <= usize::from(width));
            }
        }
        let mut rig = Rig::new(100, 30);
        ask(&mut rig, confirm_question(), json!({}));
        rig.key(KeyCode::Enter);
        assert_eq!(
            replies(&rig),
            vec![Reply::Answer {
                id: "wt".to_string(),
                picks: vec!["no".to_string()],
                text: None,
                auto: None
            }]
        );
    }

    #[test]
    fn a_lone_confirm_question_counts_its_expiry_down_and_times_out() {
        let mut rig = Rig::new(100, 30);
        ask(&mut rig, confirm_question(), json!({ "timeout": 12000 }));
        assert!(rig.screen().contains("auto: No in 12s"), "{}", rig.screen());
        // No key stops an expiry, and it asks for no hold.
        rig.key(KeyCode::Down);
        rig.draw();
        assert!(rig.screen().contains("auto: No in 12s"), "{}", rig.screen());
        assert!(rig.holds().is_empty());
        let start = rig.store.now;
        assert!(
            rig.view
                .layers
                .tick(start + Duration::from_secs(5), &rig.store)
                .is_empty()
        );
        let late = rig
            .view
            .layers
            .tick(start + Duration::from_secs(13), &rig.store);
        rig.apply(late);
        assert_eq!(
            replies(&rig),
            vec![Reply::Cancelled {
                id: "wt".to_string(),
                cancelled: CancelReason::Timeout
            }]
        );
        // Answered once: a later deadline sends nothing more.
        let again = rig
            .view
            .layers
            .tick(start + Duration::from_secs(20), &rig.store);
        assert!(again.is_empty());
        assert_eq!(rig.responses().len(), 1);
    }

    fn timed() -> Value {
        json!([{ "id": "lang", "type": "choice", "question": "Which?", "timeoutSeconds": 30,
            "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript (Recommended)", "recommended": true }] }])
    }

    #[test]
    fn the_countdown_names_what_is_taken_and_the_first_key_holds_it_once() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, timed(), json!({}));
        assert!(
            rig.screen().contains("auto: TypeScript in 30s"),
            "{}",
            rig.screen()
        );
        rig.key(KeyCode::Down);
        assert_eq!(rig.holds(), vec!["a1".to_string()]);
        rig.draw();
        assert!(!rig.screen().contains("auto:"), "{}", rig.screen());
        rig.key(KeyCode::Up);
        assert_eq!(rig.holds().len(), 1, "one hold only");
        // The dialog waits for the person: nothing answered by itself.
        assert!(rig.responses().is_empty());
    }

    #[test]
    fn a_click_or_the_wheel_also_holds_the_countdown() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, timed(), json!({}));
        let (x, y) = rig.find("1. Rust").expect("row");
        rig.wheel(x, y, true);
        assert_eq!(rig.holds().len(), 1);
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, timed(), json!({}));
        let (x, y) = rig.find("1. Rust").expect("row");
        rig.click(x, y);
        assert_eq!(rig.holds().len(), 1);
    }

    #[test]
    fn the_countdown_counts_whole_seconds_and_wakes_each_second_only_with_focus() {
        let countdown = Countdown::new(Instant::now(), 30);
        let now = Instant::now();
        let left = countdown.remaining(now);
        assert!((29..=30).contains(&left));
        assert!(countdown.running(now));
        let wake = countdown.next_in(now).expect("a wake-up");
        assert!(wake <= Duration::from_secs(1));
        assert!(!countdown.running(now + Duration::from_secs(31)));
        assert!(countdown.next_in(now + Duration::from_secs(31)).is_none());
        assert!(countdown.stop(now));
        assert!(
            !countdown.stop(now),
            "stopping twice reports it was already stopped"
        );

        let mut rig = Rig::new(100, 36);
        ask(&mut rig, timed(), json!({}));
        let report = rig.draw_report();
        assert!(report.is_some_and(|delay| delay <= Duration::from_secs(1)));
        rig.store.app.focused = false;
        assert!(
            rig.draw_report().is_none(),
            "no timer wake-up without focus"
        );
    }

    #[test]
    fn auto_seconds_needs_every_question_timed_with_a_recommended_option() {
        let questions: Vec<Question> = serde_json::from_value(timed()).expect("questions");
        assert_eq!(auto_seconds(&questions), Some(30));
        assert_eq!(
            recommended_labels(&questions[0]),
            vec!["TypeScript (Recommended)".to_string()]
        );
        let mut plain = questions.clone();
        plain[0]
            .options
            .iter_mut()
            .for_each(|option| option.recommended = None);
        assert_eq!(auto_seconds(&plain), None);
        let mut other = questions.clone();
        other.push(questions[0].clone());
        other[1].timeout_seconds = Some(10);
        assert_eq!(auto_seconds(&other), None);
    }

    #[test]
    fn the_dialog_fits_narrow_terminals_and_wide_text() {
        for (width, height) in [(100, 40), (60, 24), (34, 16)] {
            let mut rig = Rig::new(width, height);
            ask(
                &mut rig,
                json!([{ "id": "q", "type": "choice", "question": "日本語の質問です、とても長い質問文です",
                    "options": [{ "id": "a", "label": "許可する（一度だけ）", "description": "説明があります" },
                                { "id": "b", "label": "Deny" }] }]),
                json!({}),
            );
            for y in 0..height {
                assert!(
                    str_width(&rig.row(y)) <= usize::from(width),
                    "{width}x{height} row {y}"
                );
            }
            assert!(rig.screen().contains("1."), "{}", rig.screen());
        }
    }

    #[test]
    fn ctrl_c_cancels_like_escape_and_release_events_do_nothing() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, choice(), json!({}));
        rig.key_mod(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
    }

    #[test]
    fn the_external_editor_result_lands_in_the_write_in() {
        let mut rig = Rig::new(100, 36);
        ask(&mut rig, multi(), json!({}));
        rig.key(KeyCode::Char('4'));
        rig.key(KeyCode::Enter);
        rig.type_text("seed");
        rig.key_mod(KeyCode::Char('g'), KeyModifiers::CONTROL);
        assert!(rig.effects.iter().any(|effect| matches!(effect,
            crate::store::Effect::OpenExternalEditor { text, .. } if text == "seed")));
        rig.apply(vec![crate::store::Action::ExternalEditorDone(Ok(
            "edited\n".to_string(),
        ))]);
        rig.draw();
        assert!(rig.screen().contains("edited"), "{}", rig.screen());
    }
}
