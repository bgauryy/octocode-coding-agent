//! Summary cells: compaction (`[compaction] 120k tokens → 8k-token summary`), branch summary, skill invocations,
//! custom (feature) messages in their `[label]` box and the injected-context rows. Collapsible summaries show a
//! head and open on a click or Ctrl+O; custom messages fold like long responses.
//!
//! Source: `message-head.ts`, `collapsible-message.ts`,
//! `summary-message.ts`, `compaction-summary-message.ts`, `skill-invocation-message.ts`, `custom-message.ts`,
//! `octocode/ui/context-row.ts`, `interactive-mode/chat-messages.ts` (spacers).

use ratatui::text::{Line, Span};
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

use crate::protocol::{ContentBlock, Message, Tone, Tool, ToolData, ToolDisplay, ToolStatus};
use crate::store::Cell;
use crate::text::{
    WrapOptions, format_tokens, plural, str_width, truncate_line, wrap_line, wrap_plain,
};
use crate::theme::{SurfaceFill, Token, glyphs};
use crate::ui::cells::notice::{
    RESPONSE_FOLD_ROWS, blank, fill_row, fold, sanitize, spaces, tools_expand_hint, with_pad,
};
use crate::ui::cells::{CellLayout, CellRegion, expanded, tool};
use crate::ui::component::Ctx;
use crate::ui::interact::Target;
use crate::ui::markdown;

/// `PREVIEW`: characters of a collapsed context row.
const CONTEXT_PREVIEW: usize = 100;

/// `shortPath`: relative to the working directory when inside it, else `~`-relative to home.
pub fn short_path(path: &str, cwd: &str, home: Option<&str>) -> String {
    let inside = |root: &str| -> Option<String> {
        let root = root.trim_end_matches('/');
        if root.is_empty() {
            return None;
        }
        path.strip_prefix(root)
            .and_then(|rest| rest.strip_prefix('/'))
            .filter(|rest| !rest.is_empty())
            .map(str::to_string)
    };
    if let Some(local) = inside(cwd) {
        return local;
    }
    if let Some(home) = home {
        if path == home.trim_end_matches('/') {
            return "~".to_string();
        }
        if let Some(rest) = inside(home) {
            return format!("~/{rest}");
        }
    }
    path.to_string()
}

/// `clipText`: at most `max` characters, ending in `…` when cut, never splitting a grapheme cluster.
pub fn clip_chars(text: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mark = glyphs::set().ellipsis;
    let room = max.saturating_sub(mark.chars().count());
    let mut kept = String::new();
    let mut used = 0usize;
    for grapheme in text.graphemes(true) {
        let count = grapheme.chars().count();
        if used + count > room {
            break;
        }
        kept.push_str(grapheme);
        used += count;
    }
    kept.push_str(mark);
    kept
}

fn label_span(label: &str, ctx: &Ctx<'_>) -> Span<'static> {
    Span::styled(
        format!("{} [{label}]", glyphs::set().bullet),
        ctx.theme.bold(Token::CustomMessageLabel),
    )
}

/// `MessageHead`: `head · detail (hint)` on one row when it fits; else the hint on a row of its own; else the head
/// wrapped, the detail clipped (or wrapped) and the hint row.
pub fn message_head(
    head: Vec<Span<'static>>,
    hint: &str,
    detail: Option<Vec<Span<'static>>>,
    clip_detail: bool,
    ctx: &Ctx<'_>,
    width: u16,
) -> Vec<Line<'static>> {
    let dim = ctx.theme.style(Token::Dim);
    let limit = usize::from(width).max(1);
    let hint_rows: Vec<Line<'static>> = if hint.is_empty() {
        Vec::new()
    } else {
        wrap_line(
            &Line::from(Span::styled(hint.to_string(), dim)),
            width.max(1),
            &WrapOptions::default(),
        )
    };
    let mut with_detail = head.clone();
    if let Some(detail) = &detail {
        with_detail.push(Span::styled(glyphs::set().sep, dim));
        with_detail.extend(detail.clone());
    }
    let measure = |spans: &[Span<'static>]| -> usize {
        spans.iter().map(|span| str_width(&span.content)).sum()
    };
    if !hint.is_empty() && measure(&with_detail) + 1 + str_width(hint) <= limit {
        with_detail.push(Span::styled(format!(" {hint}"), dim));
        return vec![Line::from(with_detail)];
    }
    if measure(&with_detail) <= limit {
        let mut rows = vec![Line::from(with_detail)];
        rows.extend(hint_rows);
        return rows;
    }
    let mut rows = wrap_line(&Line::from(head), width.max(1), &WrapOptions::default());
    if let Some(detail) = detail {
        let line = Line::from(detail);
        if clip_detail {
            rows.push(truncate_line(&line, limit));
        } else {
            rows.extend(wrap_line(&line, width.max(1), &WrapOptions::default()));
        }
    }
    rows.extend(hint_rows);
    rows
}

/// Draws `inner` rows in the custom message box (`Box(outputPad, 0, surfaceFill("custom"))`): the output pad on both
/// sides and the custom surface (`customMessageBg`, blended when `terminal.surfaceFills` is on) across the whole row. With `toggle` a click anywhere in the box flips the
/// cell (`CollapsibleMessageComponent`'s `MouseRegion`).
fn boxed(inner: CellLayout, cell: &Cell, ctx: &Ctx<'_>, toggle: bool, width: u16) -> CellLayout {
    let pad = crate::ui::design::output_pad(ctx, width);
    let surface = ctx.theme.surface_fill(
        SurfaceFill::Custom,
        ctx.store.session.meta.settings.surface_fills,
    );
    let rows = inner.lines.len();
    let mut layout = CellLayout {
        lines: inner
            .lines
            .into_iter()
            .map(|mut line| {
                if pad > 0 {
                    line.spans.insert(0, spaces(pad));
                }
                fill_row(line, width).style(surface)
            })
            .collect(),
        blocks: inner.blocks,
        ..CellLayout::default()
    };
    if toggle {
        for row in 0..rows {
            layout.push_region(CellRegion::row(row, Target::ToggleCell(cell.id.clone())));
        }
    }
    layout
        .regions
        .extend(inner.regions.into_iter().map(|mut region| {
            region.col += pad;
            region
        }));
    layout
}

/// `count` blank rows, then `body`.
fn after_blanks(count: usize, body: CellLayout) -> CellLayout {
    let mut layout = CellLayout::from_lines(vec![blank(); count]);
    layout.append(body);
    layout
}

/// One `[label] title` summary: head (hint while collapsed), dim meta rows, and the summary and appendix when open.
struct Summary {
    label: String,
    title: String,
    meta: Vec<String>,
    body: String,
    appendix: Vec<String>,
}

/// A compaction or branch summary: the transcript's `Spacer(1)` and the collapsible's own `Spacer(1)` above the box.
fn summary_layout(summary: &Summary, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let theme = ctx.theme;
    let pad = crate::ui::design::output_pad(ctx, width);
    let inner_width = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let open = expanded(cell, ctx);
    let hint = if open {
        String::new()
    } else {
        tools_expand_hint(ctx)
    };
    let dim = theme.style(Token::Dim);
    let text_style = theme.style(Token::CustomMessageText);
    let head = vec![
        label_span(&summary.label, ctx),
        Span::raw(" "),
        Span::styled(sanitize(&summary.title), text_style),
    ];
    let mut inner = CellLayout::from_lines(message_head(head, &hint, None, true, ctx, inner_width));
    for line in &summary.meta {
        inner.lines.extend(wrap_plain(
            &sanitize(line),
            dim,
            inner_width,
            &WrapOptions::default(),
        ));
    }
    if open {
        if !summary.body.trim().is_empty() {
            inner.lines.push(blank());
            inner.append(markdown::render(
                &sanitize(&summary.body),
                ctx,
                inner_width,
                text_style,
                0,
            ));
        }
        if !summary.appendix.is_empty() {
            inner.lines.push(blank());
            for line in &summary.appendix {
                inner.lines.extend(wrap_plain(
                    &sanitize(line),
                    dim,
                    inner_width,
                    &WrapOptions::default(),
                ));
            }
        }
    }
    after_blanks(2, boxed(inner, cell, ctx, true, width))
}

/// `compactionText`: what the host's display text says, read back into title, records and kept messages.
fn compaction(message: &Message, ctx: &Ctx<'_>) -> Summary {
    let text = sanitize(message.text.trim());
    let details_tokens = message
        .details
        .as_ref()
        .and_then(|details| details.get("tokensBefore"))
        .and_then(Value::as_u64);
    let meta = &ctx.store.session.meta;
    let mut paragraphs: Vec<&str> = text.split("\n\n").collect();
    let mut title = None;
    if let Some(first) = paragraphs.first().copied()
        && let Some(line) = first
            .strip_prefix("**Compacted ")
            .and_then(|rest| rest.strip_suffix("**"))
    {
        let before = line
            .split(" tokens")
            .next()
            .and_then(|digits| digits.replace(',', "").parse::<u64>().ok());
        let summary = line
            .split_once("~")
            .and_then(|(_, rest)| rest.split_once("-token"))
            .map(|(size, _)| size.to_string());
        let before = details_tokens.or(before).unwrap_or(0);
        title = Some(match summary {
            Some(size) => format!(
                "{} tokens {} {size}-token summary",
                format_tokens(before),
                glyphs::set().arrow_right
            ),
            None => format!(
                "{} tokens {} summary",
                format_tokens(before),
                glyphs::set().arrow_right
            ),
        });
        paragraphs.remove(0);
    }
    let title = title.unwrap_or_else(|| match details_tokens {
        Some(before) => format!(
            "{} tokens {} summary",
            format_tokens(before),
            glyphs::set().arrow_right
        ),
        None => "summary".to_string(),
    });

    // The kept-user-messages section is last; the records list (archive, checkpoint, transcript) precedes it.
    let mut kept: Vec<String> = Vec::new();
    if let Some(last) = paragraphs.last().copied()
        && last.starts_with("Kept ")
        && last
            .lines()
            .next()
            .is_some_and(|line| line.contains("user message") && line.ends_with(':'))
    {
        kept = last.lines().map(str::to_string).collect();
        paragraphs.pop();
    }
    let is_record = |line: &str| {
        ["- archive: ", "- checkpoint: ", "- transcript: "]
            .iter()
            .any(|prefix| line.starts_with(prefix))
    };
    let mut records: Vec<String> = Vec::new();
    if let Some(last) = paragraphs.last().copied()
        && !last.is_empty()
        && last.lines().all(is_record)
    {
        records = last
            .lines()
            .filter_map(|line| line.strip_prefix("- "))
            .map(|record| shorten_record(record, &meta.cwd, meta.home.as_deref()))
            .collect();
        paragraphs.pop();
    }
    let mut records = records.into_iter();
    let first_record: Vec<String> = records.next().into_iter().collect();
    let mut appendix: Vec<String> = records.collect();
    appendix.extend(kept);
    Summary {
        label: "compaction".to_string(),
        title,
        meta: first_record,
        body: paragraphs.join("\n\n"),
        appendix,
    }
}

/// `archive: segment 3 · /home/x/.octocode/archive` with its folder as `shortPath`.
const HOST_RECORD_SEPARATOR: &str = " · ";

fn shorten_record(record: &str, cwd: &str, home: Option<&str>) -> String {
    if let Some((head, path)) = record.split_once(HOST_RECORD_SEPARATOR) {
        return format!("{head}{}{}", glyphs::set().sep, short_path(path, cwd, home));
    }
    match record.split_once(": ") {
        Some((kind, path)) => format!("{kind}: {}", short_path(path, cwd, home)),
        None => record.to_string(),
    }
}

/// A skill block (`/skill:name args`): `<skill name=".." location="..">\n..\n</skill>` then the arguments after a blank
/// line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillBlock {
    pub name: String,
    pub location: String,
    pub content: String,
    pub user_message: Option<String>,
}

/// `parseSkillBlock`.
pub fn parse_skill_block(text: &str) -> Option<SkillBlock> {
    let rest = text.strip_prefix("<skill name=\"")?;
    let (name, rest) = rest.split_once('"')?;
    let rest = rest.strip_prefix(" location=\"")?;
    let (location, rest) = rest.split_once('"')?;
    let rest = rest.strip_prefix(">\n")?;
    if name.is_empty() || location.is_empty() || name.contains('\n') || location.contains('\n') {
        return None;
    }
    let (content, tail) = rest.split_once("\n</skill>")?;
    let user_message = match tail {
        "" => None,
        tail => {
            let message = tail.strip_prefix("\n\n")?.trim();
            (!message.is_empty()).then(|| message.to_string())
        }
    };
    Some(SkillBlock {
        name: name.to_string(),
        location: location.to_string(),
        content: content.to_string(),
        user_message,
    })
}

/// `skillInstructions`: the block without the model-facing `References are relative to ...` line.
pub fn skill_instructions(content: &str) -> String {
    let body = match content.strip_prefix("References are relative to ") {
        Some(rest) => match rest.split_once("\n\n") {
            Some((line, after)) if !line.contains('\n') && line.ends_with('.') => after,
            _ => content,
        },
        None => content,
    };
    body.trim().to_string()
}

/// The skill row (`SkillInvocationMessageComponent`): its `Spacer(1)`, then `[skill] name · N lines`, the path, the
/// instructions when open. The user row adds the transcript's spacer above it when it is not the first row.
pub fn skill_layout(cell: &Cell, block: &SkillBlock, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let theme = ctx.theme;
    let pad = crate::ui::design::output_pad(ctx, width);
    let inner_width = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let open = expanded(cell, ctx);
    let instructions = skill_instructions(&block.content);
    let lines = instructions.split('\n').count();
    let dim = theme.style(Token::Dim);
    let meta = &ctx.store.session.meta;
    let head = vec![
        Span::styled(
            "[skill] ".to_string(),
            theme.bold(Token::CustomMessageLabel),
        ),
        Span::styled(sanitize(&block.name), theme.style(Token::CustomMessageText)),
        Span::styled(
            format!("{}{}", glyphs::set().sep, plural(lines, "line")),
            dim,
        ),
    ];
    let path = Span::styled(
        sanitize(&short_path(
            &block.location,
            &meta.cwd,
            meta.home.as_deref(),
        )),
        dim,
    );
    let hint = if open {
        String::new()
    } else {
        tools_expand_hint(ctx)
    };
    let mut inner = CellLayout::from_lines(message_head(
        head,
        &hint,
        Some(vec![path]),
        !open,
        ctx,
        inner_width,
    ));
    if open {
        inner.lines.push(blank());
        inner.append(markdown::render(
            &sanitize(&instructions),
            ctx,
            inner_width,
            theme.style(Token::CustomMessageText),
            0,
        ));
    }
    after_blanks(1, boxed(inner, cell, ctx, true, width))
}

/// A custom message's text: its text blocks joined by `\n`, else `text`.
fn custom_body(message: &Message) -> String {
    let joined = match &message.content {
        Some(content) if !content.is_empty() => content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(text.text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => message.text.clone(),
    };
    sanitize(joined.trim())
}

/// `contextRow` through the message renderer path: `Spacer(1)`, then `· <label>: <preview>` in dim inside the output
/// pad, wrapped. Collapsed, the preview is the first line that is not blank, clipped to 100
/// characters; expanded (Ctrl+O), the whole text. The row folds like a long response; a short one does not toggle.
fn context_row(
    label: &str,
    body: &str,
    cell: &Cell,
    ctx: &Ctx<'_>,
    width: u16,
    one_row: bool,
) -> CellLayout {
    let pad = crate::ui::design::output_pad(ctx, width);
    let inner = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let dim = ctx.theme.style(Token::Dim);
    let open = expanded(cell, ctx);
    let shown = if open {
        body.to_string()
    } else {
        let preview = body
            .split('\n')
            .find(|line| !line.trim().is_empty())
            .unwrap_or("");
        // A notice keeps to one row (the preview ends in `…` where the row does); a context row wraps its preview.
        let room = usize::from(inner)
            .saturating_sub(str_width(&format!(
                "{} {label}: ",
                glyphs::set().sep.trim()
            )))
            .max(8);
        let limit = if one_row {
            CONTEXT_PREVIEW.min(room)
        } else {
            CONTEXT_PREVIEW
        };
        crate::text::truncate(
            &clip_chars(crate::text::expand_tabs(preview, 1).trim(), limit),
            limit,
        )
        .into_owned()
    };
    let rows = wrap_plain(
        &format!("{} {label}: {shown}", glyphs::set().sep.trim()),
        dim,
        inner,
        &WrapOptions::default(),
    );
    let body = CellLayout::from_lines(with_pad(rows, pad));
    after_blanks(
        1,
        fold(body, &cell.id, ctx, open, RESPONSE_FOLD_ROWS, width),
    )
}

/// `CustomMessageComponent` with a registered renderer: `Spacer(1)`, then each card the host described, drawn as a tool
/// card (state light, title, summary, outcome, blocks) at this width and folded like one. The cards share the message's
/// open state.
fn cards_layout(
    cards: &[ToolDisplay],
    cell: &Cell,
    message: &Message,
    ctx: &Ctx<'_>,
    width: u16,
) -> CellLayout {
    let mut body = CellLayout::default();
    for (index, card) in cards.iter().enumerate() {
        let failed = card
            .outcome
            .as_ref()
            .is_some_and(|outcome| outcome.tone == Some(Tone::Error));
        let tool = Tool {
            tool_call_id: format!("{}#card{index}", message.id),
            order: None,
            tool_name: message.custom_type.clone().unwrap_or_default(),
            hint: None,
            text: String::new(),
            status: if failed {
                ToolStatus::Failed
            } else {
                ToolStatus::Completed
            },
            data: ToolData {
                display: Some(card.clone()),
                ..ToolData::default()
            },
        };
        if index > 0 {
            body.lines.push(blank());
        }
        body.append(tool::layout(cell, &tool, ctx, width));
    }
    after_blanks(1, body)
}

/// A run of host notices as one dim row: `· 3 notices: monitor, team, job (ctrl+o to expand)`; expanded, each notice's
/// own row under it. The group opens and closes like any collapsible row.
fn notice_group_layout(names: &[String], cell: &Cell, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let pad = crate::ui::design::output_pad(ctx, width);
    let inner = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let dim = ctx.theme.style(Token::Dim);
    let cells = ctx.store.transcript.group_cells(&cell.id);
    let open = expanded(cell, ctx);
    let hint = if open {
        String::new()
    } else {
        format!(" {}", tools_expand_hint(ctx))
    };
    let head = format!(
        "{} {} notices: {}{hint}",
        glyphs::set().sep.trim(),
        cells.len(),
        names.join(", ")
    );
    let mut rows = wrap_plain(&head, dim, inner, &WrapOptions::default());
    if open {
        for member in &cells {
            let Some(message) = member.message() else {
                continue;
            };
            let label = message
                .label
                .clone()
                .unwrap_or_else(|| sanitize(message.custom_type.as_deref().unwrap_or("custom")));
            let body = custom_body(message).trim().to_string();
            rows.extend(wrap_plain(
                &format!("  {} {label}: {body}", glyphs::set().sep.trim()),
                dim,
                inner,
                &WrapOptions::default(),
            ));
        }
    }
    let mut layout = CellLayout::from_lines(with_pad(rows, pad));
    for row in 0..layout.lines.len() {
        layout
            .regions
            .push(CellRegion::row(row, Target::ToggleCell(cell.id.clone())));
    }
    after_blanks(1, layout)
}

/// `CustomMessageComponent` default path: `Spacer(1)`, then `[label] body` (one line) or the label row and a Markdown
/// block, in the custom box, folded like a long response.
fn custom_layout(cell: &Cell, message: &Message, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let theme = ctx.theme;
    let pad = crate::ui::design::output_pad(ctx, width);
    let inner_width = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let open = expanded(cell, ctx);
    if let Some(cards) = message.cards.as_ref().filter(|cards| !cards.is_empty()) {
        return cards_layout(cards, cell, message, ctx, width);
    }
    let group = ctx.store.transcript.notice_group(&cell.id);
    if !group.is_empty() {
        return notice_group_layout(&group, cell, ctx, width);
    }
    let body = custom_body(message).trim().to_string();
    // The host names the message and says whether it is context (`label`, `collapse`); the type is the fallback name.
    let label = message
        .label
        .clone()
        .unwrap_or_else(|| sanitize(message.custom_type.as_deref().unwrap_or("custom")));
    if let Some(collapse) = message.collapse.as_deref() {
        if body.is_empty() {
            return CellLayout::default();
        }
        return context_row(&label, &body, cell, ctx, width, collapse == "notice");
    }
    let text_style = theme.style(Token::CustomMessageText);
    let mut inner = CellLayout::default();
    if body.is_empty() {
        inner.lines.extend(wrap_line(
            &Line::from(label_span(&label, ctx)),
            inner_width,
            &WrapOptions::default(),
        ));
    } else if !body.contains('\n') {
        // `[label] <inline Markdown>` on one row: the body renders wide, its rows join with a space while preserving
        // inline link regions. If Markdown produced a rich block (e.g. a table/image), keep the multi-line layout so
        // the block is not dropped.
        let wide = u16::try_from(str_width(&body) * 2 + 16).unwrap_or(u16::MAX);
        let rendered = markdown::render(&body, ctx, wide, text_style, 0);
        if !rendered.blocks.is_empty() {
            inner.lines.push(Line::from(label_span(&label, ctx)));
            inner.append(markdown::render(&body, ctx, inner_width, text_style, 0));
        } else {
            let prefix_spans = vec![label_span(&label, ctx), Span::raw(" ")];
            let prefix_width: usize = prefix_spans
                .iter()
                .map(|s| str_width(s.content.as_ref()))
                .sum();
            let mut spans = prefix_spans;
            let mut first = true;
            let mut row_offsets: Vec<Option<usize>> = Vec::with_capacity(rendered.lines.len());
            let mut cursor_col = prefix_width;
            for row in rendered.lines {
                let mut row_spans = row.spans;
                while row_spans
                    .last()
                    .is_some_and(|span| span.content.trim_end().is_empty())
                {
                    row_spans.pop();
                }
                if row_spans.is_empty() {
                    row_offsets.push(None);
                    continue;
                }
                if !first {
                    spans.push(Span::raw(" "));
                    cursor_col += 1;
                }
                first = false;
                row_offsets.push(Some(cursor_col));
                for span in &row_spans {
                    cursor_col += str_width(span.content.as_ref());
                }
                spans.extend(row_spans);
            }
            let wrapped = crate::text::wrap::wrap_line_with_breaks(
                &Line::from(spans),
                inner_width,
                &WrapOptions::with(Vec::new(), vec![Span::raw("  ")]),
            );
            let mut row_widths: Vec<usize> = Vec::with_capacity(wrapped.len());
            for (line, brk) in wrapped {
                let w: usize = line
                    .spans
                    .iter()
                    .map(|s| str_width(s.content.as_ref()))
                    .sum();
                row_widths.push(w);
                inner.lines.push(line);
                inner.breaks.push(brk);
            }
            for region in rendered.regions {
                let Some(base) = row_offsets.get(region.row).copied().flatten() else {
                    continue;
                };
                let mut remaining_start = base + usize::from(region.col);
                let mut remaining_len = usize::from(region.width);
                for (r_idx, &rw) in row_widths.iter().enumerate() {
                    if remaining_len == 0 {
                        break;
                    }
                    if remaining_start >= rw {
                        remaining_start -= rw;
                        continue;
                    }
                    let take = remaining_len.min(rw - remaining_start);
                    if take > 0 {
                        inner.push_region(crate::ui::cells::CellRegion {
                            row: r_idx,
                            col: u16::try_from(remaining_start).unwrap_or(u16::MAX),
                            width: u16::try_from(take).unwrap_or(u16::MAX),
                            target: region.target.clone(),
                            hover: region.hover,
                            tooltip: region.tooltip.clone(),
                        });
                    }
                    remaining_len -= take;
                    remaining_start = 0;
                }
            }
        }
    } else {
        inner.lines.push(Line::from(label_span(&label, ctx)));
        inner.append(markdown::render(&body, ctx, inner_width, text_style, 0));
    }
    let boxed = boxed(inner, cell, ctx, false, width);
    after_blanks(
        1,
        fold(boxed, &cell.id, ctx, open, RESPONSE_FOLD_ROWS, width),
    )
}

pub fn layout(cell: &Cell, message: &Message, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    match message.role.as_str() {
        "compactionSummary" => summary_layout(&compaction(message, ctx), cell, ctx, width),
        "branchSummary" => summary_layout(
            &Summary {
                label: "branch".to_string(),
                title: "Summary of the branch you left".to_string(),
                meta: Vec::new(),
                body: message.text.trim().to_string(),
                appendix: Vec::new(),
            },
            cell,
            ctx,
            width,
        ),
        _ => custom_layout(cell, message, ctx, width),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::store::Store;
    use crate::ui::cells::notice::testing::*;

    fn message_cell(value: serde_json::Value) -> Cell {
        cell(serde_json::from_value(value).expect("message json"))
    }

    fn lay(cell: &Cell, store: &Store, width: u16) -> CellLayout {
        with_ctx(store, |ctx| {
            super::layout(cell, cell.message().expect("message"), ctx, width)
        })
    }

    fn compaction_cell() -> Cell {
        message_cell(json!({
            "id": "c1", "role": "compactionSummary", "complete": true,
            "text": "**Compacted 120,456 tokens into a ~8k-token summary**\n\nWe fixed the parser and added tests.\n\n- archive: segment 3 · /work/proj/.octocode/archive\n- transcript: /work/proj/.octocode/t.jsonl\n\nKept 2 user messages word for word:\n- first ask\n- second ask",
            "details": {"tokensBefore": 120456}
        }))
    }

    #[test]
    fn compaction_rows_never_overflow_narrow_widths() {
        let mut store = Store::new();
        store.session.meta.cwd = "/work/proj".to_string();
        for width in [12u16, 20, 40, 80, 120] {
            for toggled in [false, true] {
                let mut cell = compaction_cell();
                cell.toggled = toggled;
                for row in rows(&lay(&cell, &store, width)) {
                    assert!(
                        str_width(&row) <= usize::from(width),
                        "width {width} toggled {toggled}: {row:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn compaction_collapsed_shows_head_hint_and_first_record() {
        let mut store = Store::new();
        store.session.meta.cwd = "/work/proj".to_string();
        let cell = compaction_cell();
        let rows = rows(&lay(&cell, &store, 100));
        // Two spacers: the transcript's and the collapsible's.
        assert_eq!(rows[0], "");
        assert_eq!(rows[1], "");
        assert_eq!(
            rows[2],
            " • [compaction] 120k tokens → 8k-token summary (ctrl+o or click to expand)"
        );
        assert_eq!(rows[3], " archive: segment 3 · .octocode/archive");
        assert_eq!(rows.len(), 4, "{rows:?}");
    }

    #[test]
    fn compaction_expanded_shows_body_other_records_and_kept_messages() {
        let mut store = Store::new();
        store.session.meta.cwd = "/work/proj".to_string();
        let mut cell = compaction_cell();
        cell.toggled = true;
        let rows = rows(&lay(&cell, &store, 100));
        assert!(rows[2].ends_with("8k-token summary"), "{rows:?}");
        assert!(rows.iter().any(|row| row.contains("We fixed the parser")));
        assert!(
            rows.iter()
                .any(|row| row == " transcript: .octocode/t.jsonl"),
            "{rows:?}"
        );
        assert!(
            rows.iter()
                .any(|row| row.contains("Kept 2 user messages word for word:"))
        );
        assert!(rows.iter().any(|row| row.contains("- second ask")));
    }

    #[test]
    fn narrow_head_moves_the_hint_to_its_own_row() {
        let store = Store::new();
        let cell = compaction_cell();
        let rows = rows(&lay(&cell, &store, 52));
        assert!(
            rows.iter()
                .any(|row| row.trim() == "(ctrl+o or click to expand)"),
            "{rows:?}"
        );
        for row in &rows {
            assert!(str_width(row) <= 52, "{row:?}");
        }
    }

    #[test]
    fn click_anywhere_in_the_box_toggles() {
        let store = Store::new();
        let layout = lay(&compaction_cell(), &store, 100);
        let toggled: Vec<usize> = layout
            .regions
            .iter()
            .filter(|region| matches!(region.target, Target::ToggleCell(_)))
            .map(|region| region.row)
            .collect();
        assert_eq!(toggled, vec![2, 3]);
    }

    #[test]
    fn the_box_surface_covers_the_whole_row() {
        let store = Store::new();
        let layout = lay(&compaction_cell(), &store, 100);
        let buf = draw(&layout, 100);
        let surface = with_ctx(&store, |ctx| {
            ctx.theme.surface_fill(SurfaceFill::Custom, false).bg
        });
        assert!(surface.is_some());
        // The last cell of a box row carries the surface, not just the cells under the text.
        assert_eq!(buf[(99, 2)].bg, surface.unwrap_or_default());
        assert_eq!(buf[(99, 3)].bg, surface.unwrap_or_default());
        // The spacers above have no surface.
        assert_ne!(buf[(99, 0)].bg, surface.unwrap_or_default());
    }

    #[test]
    fn branch_summary_has_its_fixed_title() {
        let store = Store::new();
        let cell = message_cell(json!({
            "id": "b1", "role": "branchSummary", "complete": true, "text": "Tried approach A."
        }));
        let collapsed = rows(&lay(&cell, &store, 100));
        assert_eq!(collapsed[0], "");
        assert!(collapsed[2].starts_with(" • [branch] Summary of the branch you left"));
        let mut open = cell;
        open.toggled = true;
        let rows_open = rows(&lay(&open, &store, 100));
        assert!(
            rows_open
                .iter()
                .any(|row| row.contains("Tried approach A."))
        );
    }

    #[test]
    fn skill_blocks_parse_and_draw() {
        let text = "<skill name=\"deploy\" location=\"/work/proj/.skills/deploy/SKILL.md\">\nReferences are relative to /work/proj/.skills/deploy.\n\nStep one\nStep two\n</skill>\n\nship it";
        let block = parse_skill_block(text).expect("skill block");
        assert_eq!(block.name, "deploy");
        assert_eq!(block.user_message.as_deref(), Some("ship it"));
        assert_eq!(skill_instructions(&block.content), "Step one\nStep two");
        assert!(parse_skill_block("plain text").is_none());
        assert!(
            parse_skill_block("<skill name=\"x\" location=\"y\">\nbody\n</skill>\n\n")
                .map(|b| b.user_message)
                .is_some_and(|m| m.is_none())
        );

        let mut store = Store::new();
        store.session.meta.cwd = "/work/proj".to_string();
        let cell =
            message_cell(json!({"id": "u1", "role": "user", "complete": true, "text": text}));
        let layout = with_ctx(&store, |ctx| skill_layout(&cell, &block, ctx, 100));
        let rows = rows(&layout);
        assert!(rows[1].starts_with(" [skill] deploy · 2 lines"), "{rows:?}");
        assert!(rows[1].contains(".skills/deploy/SKILL.md"));
        assert!(rows[1].ends_with("(ctrl+o or click to expand)"));
        let mut open = cell;
        open.toggled = true;
        let rows_open = self::rows(&with_ctx(&store, |ctx| {
            skill_layout(&open, &block, ctx, 100)
        }));
        assert!(rows_open.iter().any(|row| row.contains("Step one")));
        assert!(
            rows_open
                .iter()
                .all(|row| !row.contains("References are relative"))
        );
    }

    /// A message the host sent with `cards`.
    fn card_message(name: &str) -> Cell {
        let text = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("fixtures/cards")
                .join(format!("message-{name}.json")),
        )
        .unwrap_or_else(|error| panic!("fixture {name}: {error}"));
        message_cell(serde_json::from_str(&text).expect("fixture json"))
    }

    fn drawn(name: &str, open: bool, width: u16) -> Vec<String> {
        let store = Store::new();
        let mut cell = card_message(name);
        cell.toggled = open;
        rows(&lay(&cell, &store, width))
    }

    #[test]
    fn a_bash_job_card_draws_status_reason_outcome_and_log_tail() {
        let closed = drawn("bash-job", false, 60);
        assert_eq!(closed[0], "");
        assert_eq!(
            closed[1],
            " \u{2717} Bash(bash-1: yarn build) \u{b7} background"
        );
        assert_eq!(closed[2], "   \u{21b3} Check the build after the refactor");
        assert!(closed[3].starts_with("   \u{23bf}  failed with exit code 1 after 1m01s"));
        let open = drawn("bash-job", true, 60);
        assert!(
            open.contains(&"      error TS2322: nope".to_string()),
            "{open:?}"
        );
        assert!(
            open.last()
                .is_some_and(|row| row.contains("log: ~/.octocode/sessions/abc/bash/bash-1.log"))
        );
    }

    #[test]
    fn a_task_and_a_timer_card_draw_their_header_and_outcome() {
        let task = drawn("task", true, 60);
        assert_eq!(
            task[1],
            " \u{25cf} web__fetch(task-1: fetch the docs) \u{b7} background"
        );
        assert_eq!(task[2], "   \u{23bf}  finished after 3s");
        assert_eq!(task[4], "      second line");
        let timer = drawn("timer", true, 60);
        assert_eq!(
            timer[1],
            " \u{25cf} \u{23f0} Notify(7: ci is green \u{b7} done)"
        );
        assert_eq!(timer[2], "   \u{23bf}  check the PR now");
        assert_eq!(timer[3], "      exit 0: all passed");
    }

    #[test]
    fn a_subagent_report_card_shows_the_prompt_only_when_open() {
        let closed = drawn("agent-report", false, 80);
        assert_eq!(
            closed[1],
            " \u{25cf} Agent(general-0001 \u{b7} fix login flow) \u{b7} background \u{b7} 3s"
        );
        assert!(!closed.join("\n").contains("Fix login"));
        let open = drawn("agent-report", true, 80).join("\n");
        assert!(
            open.contains("Fix login") && open.contains("All fixed."),
            "{open}"
        );
    }

    #[test]
    fn stop_hook_external_and_resume_cards_draw_their_text_blocks() {
        let stop = drawn("stop-hook", false, 60);
        assert_eq!(stop[1], " \u{25cf} \u{2691} Stop hook \u{b7} continuing");
        assert_eq!(stop[2], "   \u{23bf}  run the tests before you stop");
        let external = drawn("external", true, 60);
        assert_eq!(external[1], " \u{25cf} \u{2709} external(says it is cli)");
        assert_eq!(external[2], "   \u{23bf}  vscode \u{b7} pid 42");
        assert!(external.contains(&"      second line".to_string()));
        let closed = drawn("resume", false, 60);
        assert!(
            closed
                .iter()
                .any(|row| row.contains("ctrl+o") && row.contains("expand")),
            "{closed:?}"
        );
        assert!(!closed.iter().any(|row| row.contains("next: tests")));
        let resume = drawn("resume", true, 60);
        assert_eq!(closed[1], resume[1]);
        assert_eq!(
            resume[1],
            " \u{25cf} \u{21bb} [resume] Resuming the session"
        );
        assert_eq!(resume[3], "      next: tests");
    }

    #[test]
    fn a_mail_batch_draws_one_card_per_message_wrapped_to_the_width() {
        let wide = drawn("mail", true, 100);
        assert!(wide[1].starts_with(" \u{25cf} \u{2709} \u{25c8} ink(implementer) \u{2192} kraken \u{b7} #51 \u{b7} request"), "{wide:?}");
        assert!(
            wide.iter()
                .any(|row| row.starts_with(" \u{25cf} \u{2709} kelp \u{2192} kraken \u{b7} #52"))
        );
        assert_eq!(
            wide.iter().filter(|row| row.contains('\u{2709}')).count(),
            2
        );
        // At another width the same data lays out again; no row is wider than the screen.
        for width in [24u16, 40, 100] {
            for row in drawn("mail", true, width) {
                assert!(
                    unicode_width::UnicodeWidthStr::width(row.as_str()) <= usize::from(width),
                    "{width}: {row:?}"
                );
            }
        }
    }

    #[test]
    fn stop_feedback_is_plain_sanitized_and_folded_until_expanded() {
        let store = Store::new();
        let notes: String = (1..=12).map(|i| format!("note {i}\n")).collect();
        let text = format!("# not a heading\n\u{1b}]52;c;evil\u{7}two\nthree\n{notes}five");
        let mut cell = message_cell(json!({
            "id": "stop", "role": "custom", "customType": "octocode-hook-stop", "complete": true, "text": "Stop hook feedback",
            "cards": [{ "title": "\u{2691} Stop hook", "meta": ["continuing"],
                "blocks": [{ "type": "text", "text": text }] }]
        }));
        for expanded in [false, true] {
            cell.toggled = expanded;
            let body = rows(&lay(&cell, &store, 100)).join("\n");
            assert!(body.contains("\u{2691} Stop hook"), "{body}");
            assert!(
                body.contains("# not a heading") && body.contains("two"),
                "{body}"
            );
            assert!(
                !body.contains(['\u{1b}', '\u{7}']) && !body.contains("evil"),
                "{body}"
            );
            assert_eq!(body.contains("five"), expanded, "{body}");
            assert_eq!(
                body.contains("ctrl+o") && body.contains("expand"),
                !expanded,
                "{body}"
            );
            if !expanded {
                assert!(body.contains("+11 lines"), "{body}");
            }
        }
    }

    #[test]
    fn a_card_message_ignores_control_sequences_in_its_text() {
        let store = Store::new();
        let cell = message_cell(json!({
            "id": "m1", "role": "custom", "customType": "x", "complete": true, "text": "t",
            "cards": [{ "title": "T", "blocks": [{ "type": "text", "text": "a\u{1b}]0;pwn\u{7}b\u{1b}[2J" }] }]
        }));
        let mut open = cell.clone();
        open.toggled = true;
        let drawn = rows(&lay(&open, &store, 60)).join("\n");
        assert!(
            drawn.contains("ab") && !drawn.contains("pwn") && !drawn.contains('\u{1b}'),
            "{drawn}"
        );
    }

    #[test]
    fn a_custom_message_with_empty_cards_keeps_the_default_drawing() {
        let store = Store::new();
        let cell = message_cell(json!({
            "id": "m1", "role": "custom", "customType": "notes", "complete": true,
            "text": "plain", "cards": []
        }));
        assert_eq!(rows(&lay(&cell, &store, 60)), vec!["", " • [notes] plain"]);
    }

    #[test]
    fn custom_messages_draw_a_label_and_body() {
        let store = Store::new();
        let one = message_cell(json!({
            "id": "m1", "role": "custom", "customType": "octocode-timer-wake", "label": "timer wake", "complete": true,
            "text": "check **now**"
        }));
        let rows_one = rows(&lay(&one, &store, 60));
        assert_eq!(rows_one, vec!["", " • [timer wake] check now"]);
        let many = message_cell(json!({
            "id": "m2", "role": "custom", "customType": "notes", "complete": true,
            "text": "first\nsecond"
        }));
        let rows_many = rows(&lay(&many, &store, 60));
        assert_eq!(rows_many[1], " • [notes]");
        assert!(rows_many.iter().any(|row| row.contains("second")));
    }

    #[test]
    fn long_custom_messages_fold_at_thirty_box_rows() {
        let store = Store::new();
        let body = |count: usize| {
            (0..count)
                .map(|i| format!("row {i}"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        // The label row plus 29 body rows is 30 box rows: no fold.
        let thirty = message_cell(json!({
            "id": "m3", "role": "custom", "customType": "report", "complete": true, "text": body(29)
        }));
        let rows_thirty = rows(&lay(&thirty, &store, 60));
        assert_eq!(rows_thirty.len(), 31, "{rows_thirty:?}");
        let fifty = message_cell(json!({
            "id": "m4", "role": "custom", "customType": "report", "complete": true, "text": body(50)
        }));
        let rows_fifty = rows(&lay(&fifty, &store, 60));
        assert_eq!(rows_fifty[0], "");
        assert_eq!(rows_fifty[1], " • [report]");
        assert!(
            rows_fifty[13].contains("… 33 lines hidden"),
            "{rows_fifty:?}"
        );
    }

    #[test]
    fn context_rows_are_one_dim_line_after_a_spacer() {
        let store = Store::new();
        let cell = message_cell(json!({
            "id": "m4", "role": "custom", "customType": "backlog-digest", "label": "backlog", "collapse": "context", "complete": true,
            "text": "\nB12 is blocked\nB13 is ready"
        }));
        let layout = lay(&cell, &store, 60);
        assert_eq!(
            rows(&layout),
            vec![String::new(), " · backlog: B12 is blocked".to_string()]
        );
        // A short context row has no click target (the Node row does not fold).
        assert!(layout.regions.is_empty());
        let mut open = cell;
        open.toggled = true;
        let rows_open = rows(&lay(&open, &store, 60));
        assert!(
            rows_open.iter().any(|row| row.contains("B13 is ready")),
            "{rows_open:?}"
        );
    }

    #[test]
    fn context_previews_clip_at_a_hundred_characters_and_wrap() {
        let store = Store::new();
        let long = "x".repeat(150);
        let cell = message_cell(json!({
            "id": "m6", "role": "custom", "customType": "octocode-routing", "label": "routing", "collapse": "context", "complete": true,
            "text": long
        }));
        let rows = rows(&lay(&cell, &store, 60));
        // The spacer, then the clipped preview wrapped inside the pad: 99 characters and the ellipsis.
        assert_eq!(rows[0], "");
        assert!(rows[1].starts_with(" · routing:"), "{rows:?}");
        assert!(rows.len() > 2, "{rows:?}");
        let joined: String = rows.iter().map(|row| row.trim()).collect();
        assert_eq!(joined.matches('x').count(), 99, "{rows:?}");
        assert!(joined.ends_with("x…"), "{rows:?}");
        for row in &rows {
            assert!(str_width(row) <= 59, "{row:?}");
        }
        assert_eq!(clip_chars("abc", 3), "abc");
        assert_eq!(clip_chars("abcd", 3), "ab…");
        // A cluster that does not fit is dropped whole.
        assert_eq!(clip_chars("👩‍💻👩‍💻", 4), "👩‍💻…");
        assert_eq!(clip_chars("👩‍💻x", 3), "…");
    }

    #[test]
    fn wide_previews_clip_by_display_width() {
        let store = Store::new();
        let long = "界".repeat(150);
        let cell = message_cell(json!({
            "id": "m7", "role": "custom", "customType": "octocode-routing", "label": "routing", "collapse": "context", "complete": true,
            "text": long
        }));
        let rows = rows(&lay(&cell, &store, 60));
        let joined: String = rows.iter().map(|row| row.trim()).collect();
        // 100 columns of preview at most: 49 double-width characters and the ellipsis.
        assert!(joined.matches('界').count() <= 50, "{rows:?}");
        assert!(joined.ends_with('…'), "{rows:?}");
    }

    #[test]
    fn short_paths() {
        assert_eq!(
            short_path("/work/proj/a/b", "/work/proj", Some("/home/u")),
            "a/b"
        );
        assert_eq!(
            short_path("/home/u/x", "/work/proj", Some("/home/u")),
            "~/x"
        );
        assert_eq!(
            short_path("/etc/x", "/work/proj", Some("/home/u")),
            "/etc/x"
        );
    }

    #[test]
    fn rows_stay_inside_the_width_with_wide_text() {
        let store = Store::new();
        let cell = message_cell(json!({
            "id": "m5", "role": "custom", "customType": "メモ", "complete": true,
            "text": "日本語のメッセージ 🎉 with plenty of words to wrap around the edge of a narrow terminal"
        }));
        for width in [10u16, 24, 80] {
            for row in rows(&lay(&cell, &store, width)) {
                assert!(str_width(&row) <= usize::from(width), "{row:?} at {width}");
            }
        }
        for width in [0u16, 1, 2] {
            assert!(!lay(&compaction_cell(), &store, width).lines.is_empty());
        }
    }
}
