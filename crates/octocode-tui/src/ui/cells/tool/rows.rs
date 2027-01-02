//! Rows under a tool card header: subjects, reason and arguments.

use super::*;
use crate::ui::design::Stress as _;

// ---------------------------------------------------------------------------------------------------------------
// Rows under the header
// ---------------------------------------------------------------------------------------------------------------

pub(super) fn one_line(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
}

/// The sub-lines: two spaces in; collapsed, more than four fold to three plus a count.
pub(super) fn subject_rows(
    display: &ToolDisplay,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    let subjects = &display.subjects;
    let folded = !open && subjects.len() > COLLAPSED_SUB_LINES + 1;
    let shown = if folded {
        COLLAPSED_SUB_LINES
    } else {
        subjects.len()
    };
    let mut rows: Vec<Line<'static>> = subjects[..shown]
        .iter()
        .map(|subject| {
            let text =
                crate::text::expand_tabs(&sanitize_terminal_text(subject), crate::text::TAB_STOP)
                    .into_owned();
            truncate_line(
                &Line::from(vec![Span::raw("  "), Span::raw(one_line(&text))]),
                width,
            )
        })
        .collect();
    if folded {
        let more = format!(
            "{} +{} more",
            glyphs::set().ellipsis,
            subjects.len() - COLLAPSED_SUB_LINES
        );
        let text = join_hint(&more, &tools_expand(ctx, "expand"));
        rows.push(truncate_line(
            &Line::from(vec![
                Span::raw("  "),
                Span::styled(text, ctx.theme.style(Token::Dim)),
            ]),
            width,
        ));
    }
    rows
}

/// The reason as its row draws it: `↳ reason`, sanitized, on one line.
pub(super) fn reason_text(reason: &str) -> Option<String> {
    let flat = sanitize_terminal_text(reason)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!flat.is_empty()).then(|| format!("{} {flat}", glyphs::set().reason))
}

/// Whether the reason at `width` hides some of its text while folded, so expanding shows more of it.
pub(super) fn reason_is_cut(reason: &str, width: usize) -> bool {
    let room = width.saturating_sub(2);
    reason_text(reason).is_some_and(|text| {
        str_width(&text) > room && short_tail(&Line::from(text), room).is_none()
    })
}

/// What a folded reason says of the `cut` columns it hides.
fn cut_note(cut: usize) -> String {
    format!("{} +{}", glyphs::set().ellipsis, plural(cut, "char"))
}

/// The two rows of a reason whose tail is no wider than the note that would stand for it: the text takes that row.
fn short_tail(line: &Line<'static>, room: usize) -> Option<Vec<Line<'static>>> {
    let cut = line_width(line).saturating_sub(room);
    if room == 0 || cut == 0 || cut > str_width(&cut_note(cut)) {
        return None;
    }
    let room = u16::try_from(room).unwrap_or(u16::MAX);
    let rows = wrap_line(line, room, &WrapOptions::default());
    (rows.len() == 2).then_some(rows)
}

/// The secondary tier of a reason line: the `↳` mark keeps the `toolReason` hue as a quiet pointer, the words read in
/// italic `muted`, below the card's title and above its dim hints.
fn reason_line(text: String, detail: Option<String>, ctx: &Ctx<'_>) -> Line<'static> {
    let theme = ctx.theme;
    let italic = crate::ui::design::Emphasis::Italic;
    let mark = glyphs::set().reason;
    let mut spans = match text.strip_prefix(mark) {
        Some(rest) => vec![
            Span::styled(mark.to_string(), theme.style(Token::ToolReason)),
            Span::styled(
                rest.to_string(),
                theme.style(Token::Muted).emphasize(italic),
            ),
        ],
        None => vec![Span::styled(
            text,
            theme.style(Token::Muted).emphasize(italic),
        )],
    };
    spans.extend(
        detail.map(|detail| Span::styled(detail, theme.style(Token::Dim).emphasize(italic))),
    );
    Line::from(spans)
}

/// The reason row: `↳ reason` (see [`reason_line`]); wrapped open, else one line with a count of what was cut, or two
/// lines when the rest fits the row of that count.
pub(super) fn reason_rows(
    reason: &str,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    let Some(text) = reason_text(reason) else {
        return Vec::new();
    };
    let line = reason_line(text, None, ctx);
    if !open && let Some(rows) = short_tail(&line, width.saturating_sub(2)) {
        let indent = Span::raw("  ");
        return rows.into_iter().map(|row| prefixed(&indent, row)).collect();
    }
    reason_lines(vec![line], 0, ctx, open, width)
}

/// The block the host puts first in a call's preface for a call with several queries (`reasonListBlock`): a `list`
/// whose plain text leads with `↳ `. Each item is one line of the reason row, its reasoning in `detail`.
pub(super) fn reason_list(display: &ToolDisplay) -> Option<&ListBlock> {
    display.preface.iter().find_map(|block| match block {
        DisplayBlock::List(list) if list.text.starts_with(HOST_REASON_LIST_MARK) => Some(list),
        _ => None,
    })
}

const HOST_QUERY_SEP: &str = " \u{b7} ";

/// Whether the item is a numbered query line (`2 · goal`).
pub(super) fn is_query_item(item: &ListItem) -> bool {
    let digits = item.text.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && item.text[digits..].starts_with(HOST_QUERY_SEP)
}

/// Query lines shown before the rest fold into `+K more queries` (`MAX_QUERY_LINES`).
pub(super) const MAX_QUERY_LINES: usize = 3;

/// `reasonRow` of a call with per-query reasons: `↳ 1 · goal · reasoning` per query, the first three collapsed and a
/// count of the rest; every line wrapped open, led by an agent's whole goal (an item toned `muted` is shown open only).
pub(super) fn query_reason_rows(
    list: &ListBlock,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    let mut queries = 0usize;
    let mut hidden = 0usize;
    let mut lines = Vec::new();
    for item in &list.items {
        if !open && item.tone == Some(Tone::Muted) {
            continue;
        }
        if is_query_item(item) {
            queries += 1;
            if !open && queries > MAX_QUERY_LINES {
                hidden += 1;
                continue;
            }
        }
        let (lead, detail) = reason_item_parts(item);
        lines.push(reason_line(lead, detail, ctx));
    }
    reason_lines(lines, hidden, ctx, open, width)
}

/// One reason-list item as its line draws it: `↳ 1 · goal`, then ` · reasoning` when it has any. Each part is one
/// sanitized line.
pub(super) fn reason_item_parts(item: &ListItem) -> (String, Option<String>) {
    let flat = |text: &str| {
        sanitize_terminal_text(text)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let lead = format!("{} {}", glyphs::set().reason, flat(&item.text));
    let detail = item
        .detail
        .as_deref()
        .map(flat)
        .filter(|detail| !detail.is_empty())
        .map(|detail| format!("{}{detail}", glyphs::set().sep));
    (lead, detail)
}

/// The rows of a reason block: two cells in, each line cut to the row collapsed or wrapped open, then a muted note of
/// what was left out (`… +2 more queries`, else `… +40 chars`) and the expand hint.
pub(super) fn reason_lines(
    lines: Vec<Line<'static>>,
    hidden: usize,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    if width <= 2 || lines.is_empty() {
        return Vec::new();
    }
    let room = width - 2;
    let room_u16 = u16::try_from(room).unwrap_or(u16::MAX);
    let indent = Span::raw("  ");
    if open {
        return lines
            .iter()
            .flat_map(|line| wrap_line(line, room_u16, &WrapOptions::default()))
            .map(|row| prefixed(&indent, row))
            .collect();
    }
    let cut: usize = lines
        .iter()
        .map(|line| line_width(line).saturating_sub(room))
        .sum();
    let mut rows: Vec<Line<'static>> = lines
        .iter()
        .map(|line| prefixed(&indent, truncate_line(line, room)))
        .collect();
    if hidden > 0 || cut > 0 {
        let note = if hidden > 0 {
            format!(
                "{ell} +{hidden} more quer{}",
                if hidden == 1 { "y" } else { "ies" },
                ell = crate::theme::glyphs::set().ellipsis
            )
        } else {
            cut_note(cut)
        };
        // One row at most: the hint goes first when it does not fit beside the note, then the note itself is cut
        // (it ends in an ellipsis). A wrapped hint would take rows to save a few columns.
        let hint = tools_expand(ctx, "expand");
        let muted = ctx.theme.style(Token::Muted);
        let mut spans = Vec::new();
        if !hint.is_empty() && str_width(&note) + 1 + str_width(&hint) <= room {
            spans.push(Span::styled(note, muted));
            spans.push(Span::raw(" "));
            spans.push(Span::styled(hint, ctx.theme.style(Token::Dim)));
        } else {
            spans.push(Span::styled(truncate(&note, room).into_owned(), muted));
        }
        rows.push(prefixed(&indent, Line::from(spans)));
    }
    rows
}

pub(super) fn prefixed(indent: &Span<'static>, row: Line<'static>) -> Line<'static> {
    let mut spans = vec![indent.clone()];
    spans.extend(row.spans);
    Line::from(spans)
}

/// A JSON text as syntax-coloured spans (keys, strings, numbers, keywords, punctuation).
pub(super) fn json_spans(text: &str, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    let theme = ctx.theme;
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut spans: Vec<Span<'static>> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    let flush = |spans: &mut Vec<Span<'static>>, lines: &mut Vec<Line<'static>>| {
        lines.push(Line::from(std::mem::take(spans)));
    };
    while index < chars.len() {
        let c = chars[index];
        if c == '\n' {
            flush(&mut spans, &mut lines);
            index += 1;
        } else if c == '"' {
            let mut end = index + 1;
            while end < chars.len() && chars[end] != '"' {
                end += if chars[end] == '\\' { 2 } else { 1 };
            }
            let end = (end + 1).min(chars.len());
            let literal: String = chars[index..end].iter().collect();
            let is_key = chars[end..].iter().find(|c| !c.is_whitespace()) == Some(&':');
            let token = if is_key {
                Token::SyntaxVariable
            } else {
                Token::SyntaxString
            };
            spans.push(Span::styled(literal, theme.style(token)));
            index = end;
        } else if c.is_ascii_digit() || c == '-' {
            let end = chars[index..]
                .iter()
                .position(|c| !(c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E')))
                .map_or(chars.len(), |at| index + at);
            spans.push(Span::styled(
                chars[index..end].iter().collect::<String>(),
                theme.style(Token::SyntaxNumber),
            ));
            index = end;
        } else if c.is_ascii_alphabetic() {
            let end = chars[index..]
                .iter()
                .position(|c| !c.is_ascii_alphabetic())
                .map_or(chars.len(), |at| index + at);
            spans.push(Span::styled(
                chars[index..end].iter().collect::<String>(),
                theme.style(Token::SyntaxKeyword),
            ));
            index = end;
        } else if matches!(c, '{' | '}' | '[' | ']' | ',' | ':') {
            spans.push(Span::styled(
                c.to_string(),
                theme.style(Token::SyntaxPunctuation),
            ));
            index += 1;
        } else if c.is_whitespace() && c != '\n' {
            let end = chars[index..]
                .iter()
                .position(|ch| !ch.is_whitespace() || *ch == '\n')
                .map_or(chars.len(), |at| index + at);
            spans.push(Span::raw(chars[index..end].iter().collect::<String>()));
            index = end;
        } else {
            spans.push(Span::raw(c.to_string()));
            index += 1;
        }
    }
    flush(&mut spans, &mut lines);
    lines
}

/// The call's arguments, one `key: value` entry each with continuation lines two in, values capped at 4096 characters
/// (a call with no display, expanded). Rows wrap two columns in, as Node's `Text(detail, 2, 0)` draws them.
pub(super) fn args_rows(args: &Value, ctx: &Ctx<'_>, width: usize) -> Vec<Line<'static>> {
    let Value::Object(map) = args else {
        return Vec::new();
    };
    let theme = ctx.theme;
    let pad = Span::raw("  ");
    let options = WrapOptions::with(vec![pad.clone()], vec![pad.clone()]);
    let room = u16::try_from(width.saturating_sub(2))
        .unwrap_or(u16::MAX)
        .max(1);
    let mut rows = Vec::new();
    for (name, value) in map {
        let key = vec![
            Span::styled(
                sanitize_terminal_text(name),
                theme.style(Token::SyntaxVariable),
            ),
            Span::styled(":", theme.style(Token::SyntaxPunctuation)),
            Span::raw(" "),
        ];
        let body: Vec<Line<'static>> = match value {
            Value::String(text) => {
                let cut = clip_text(
                    &crate::text::expand_tabs(text, crate::text::TAB_STOP).replace('\r', ""),
                    EXPANDED_VALUE_CHARS,
                );
                sanitize_terminal_text(&cut)
                    .split('\n')
                    .map(|line| {
                        Line::from(Span::styled(
                            line.to_string(),
                            theme.style(Token::SyntaxString),
                        ))
                    })
                    .collect()
            }
            other => {
                let text =
                    serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string());
                json_spans(
                    &sanitize_terminal_text(&clip_text(
                        &crate::text::expand_tabs(&text, crate::text::TAB_STOP),
                        EXPANDED_VALUE_CHARS,
                    )),
                    ctx,
                )
            }
        };
        for (index, row) in body.into_iter().enumerate() {
            let mut spans = if index == 0 {
                key.clone()
            } else {
                vec![pad.clone()]
            };
            spans.extend(row.spans);
            rows.extend(
                wrap_line(&Line::from(spans), room, &options)
                    .into_iter()
                    .map(|row| truncate_line(&row, width)),
            );
        }
    }
    rows
}
