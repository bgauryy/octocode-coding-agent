//! Notice cells: local notices, session activities (notices repeated from `ui.notify`, other activity kinds) and
//! application errors, plus messages of roles without their own cell. Also the row helpers every message cell shares
//! (output pad, expand hint, the long-response fold, hanging-indent wrapping, text sanitizing, full-width surfaces).
//!
//! `System ·` (not on `showStatus` lines), `✓`, `⚠`, `✗`, hanging indent, fold at 60 rows.
//! Source: `display.ts` `noticeLine`, `long-response.ts`, `octocode/shared/text.ts` `expandHint`, `tui/components/text.ts`
//! `hangingIndentOf`.

use std::collections::HashMap;

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{Activity, ApplicationError, Message, NoticeLevelWire};
use crate::store::transcript::{Notice, NoticeLevel};
use crate::store::{Cell, CellId};
use crate::text::{WrapOptions, line_width, str_width, truncate, wrap_line, wrap_plain};
use crate::theme::{Theme, Token, glyphs};
use crate::ui::cells::columns::{ColumnsOptions, column_rows};
use crate::ui::cells::roles::{gap_row, style_notice};
use crate::ui::cells::{CellLayout, CellRegion, PlacedBlock, expanded};
use crate::ui::component::Ctx;
use crate::ui::interact::{HoverStyle, Target};

/// `NOTICE_FOLD_THRESHOLD`.
pub const NOTICE_FOLD_ROWS: usize = 60;
/// `RESPONSE_FOLD_THRESHOLD`, `RESPONSE_HEAD_LINES`, `RESPONSE_TAIL_LINES`.
pub const RESPONSE_FOLD_ROWS: usize = 30;
pub const RESPONSE_HEAD_ROWS: usize = 12;
pub const RESPONSE_TAIL_ROWS: usize = 6;

/// The output pad (`view.outputPad`, `host.meta.settings.outputPad`): cells kept free on both sides of a row.
pub fn pad_of(ctx: &Ctx<'_>) -> u16 {
    ctx.store.session.meta.settings.output_pad
}

/// A run of `count` blank cells.
pub fn spaces(count: u16) -> Span<'static> {
    Span::raw(" ".repeat(usize::from(count)))
}

/// The `expandHint`: `(ctrl+o or click to expand)`, `(ctrl+o to expand)`, `(click to expand)`, or empty. The key is
/// the binding's `shortcutText` (every chord, joined by `/`); clicks count when the terminal reports the mouse
/// (`mouse_capture`).
pub fn expand_hint(ctx: &Ctx<'_>, verb: &str, command: &str) -> String {
    let key = ctx.store.keymap.shortcut_text(command);
    let bound = !key.is_empty() && key != "unbound";
    let click = ctx.store.app.mouse_capture;
    match (bound, click) {
        (true, true) => format!("({key} or click to {verb})"),
        (true, false) => format!("({key} to {verb})"),
        (false, true) => format!("(click to {verb})"),
        (false, false) => String::new(),
    }
}

/// The hint of a folded response or collapsed summary: the expand key of `app.tools.expand`.
pub fn tools_expand_hint(ctx: &Ctx<'_>) -> String {
    tools_expand(ctx, "expand")
}

/// The expand hint of `app.tools.expand` with `verb` (`expand` or `collapse`).
pub fn tools_expand(ctx: &Ctx<'_>, verb: &str) -> String {
    expand_hint(ctx, verb, cmd::TOOLS_EXPAND)
}

/// Text as the transcript draws it (`sanitizeTerminalText`): escape sequences, bidi formatting, invisible characters
/// and controls removed (`\n` and `\t` stay), CR and CRLF read as LF. One implementation for every cell.
pub use crate::text::sanitize::sanitized as sanitize;

/// A row with no content.
pub fn blank() -> Line<'static> {
    Line::default()
}

/// Pads `line` with blank cells to `width`, so its line style (a surface colour) covers the whole row as the Node
/// `Box`/`Markdown` padding does. The transcript draws rows with `set_line`, which styles only the cells spans cover.
pub fn fill_row(mut line: Line<'static>, width: u16) -> Line<'static> {
    let used = line_width(&line);
    let width = usize::from(width);
    if used < width {
        line.spans.push(Span::raw(" ".repeat(width - used)));
    }
    line
}

/// The indent a wrapped row of `line` keeps (`hangingIndentOf`): its leading spaces, else the width of a leading
/// glyph marker (not an ASCII word character) and its space when text follows.
pub fn hanging_indent(line: &str) -> String {
    let spaces = line.chars().take_while(|ch| *ch == ' ').count();
    if spaces > 0 {
        return " ".repeat(spaces);
    }
    let mut chars = line.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    // `[^\s\w]`: JavaScript's `\w` is ASCII, so a CJK or accented first letter is a marker there too.
    if first.is_whitespace() || first.is_ascii_alphanumeric() || first == '_' {
        return String::new();
    }
    let mut marker = first.to_string();
    let mut rest = chars.peekable();
    if let Some(selector) = rest.next_if(|ch| *ch == '\u{fe0e}' || *ch == '\u{fe0f}') {
        marker.push(selector);
    }
    if rest.next() == Some(' ') && rest.next().is_some_and(|ch| !ch.is_whitespace()) {
        return " ".repeat(str_width(&marker) + 1);
    }
    String::new()
}

/// Shortens embedded 36-char UUIDs (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) or truncated UUIDs
/// (`xxxxxxxx-xxxx-xxxx-...` / `…`) to `#xxxxxxxx` (keeping a single `#` if already preceded by `#`).
pub(super) fn shorten_uuids(text: &str) -> String {
    let bytes = text.as_bytes();
    let is_hex = |b: u8| b.is_ascii_hexdigit();
    let is_hex_run = |start: usize, len: usize| {
        start + len <= bytes.len() && bytes[start..start + len].iter().all(|&b| is_hex(b))
    };
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let preceded_by_hex = i > 0 && is_hex(bytes[i - 1]);
        if !preceded_by_hex
            && i + 19 <= bytes.len()
            && is_hex_run(i, 8)
            && bytes[i + 8] == b'-'
            && is_hex_run(i + 9, 4)
            && bytes[i + 13] == b'-'
            && is_hex_run(i + 14, 4)
            && bytes[i + 18] == b'-'
        {
            // Full 36-char UUID: 8-4-4-4-12
            let full_end = if i + 36 <= bytes.len()
                && is_hex_run(i + 19, 4)
                && bytes[i + 23] == b'-'
                && is_hex_run(i + 24, 12)
                && (i + 36 == bytes.len() || !is_hex(bytes[i + 36]))
            {
                Some(i + 36)
            } else {
                // Truncated UUID: 8-4-4-... / 8-4-4-… / 8-4-4-4-... / 8-4-4-4-…
                let after =
                    if is_hex_run(i + 19, 4) && i + 24 <= bytes.len() && bytes[i + 23] == b'-' {
                        i + 24
                    } else {
                        i + 19
                    };
                if text[after..].starts_with("...") {
                    Some(after + 3)
                } else if text[after..].starts_with('\u{2026}') {
                    Some(after + '\u{2026}'.len_utf8())
                } else {
                    None
                }
            };
            if let Some(end) = full_end {
                if !out.ends_with('#') {
                    out.push('#');
                }
                out.push_str(&text[i..i + 8]);
                i = end;
                continue;
            }
        }
        let Some(ch) = text[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Wraps one source line to `width` cells with its hanging indent (`wrapWithHangingIndent`): no hang when the indent
/// takes half the row or more.
pub fn wrap_hanging(line: Line<'static>, plain: &str, width: u16) -> Vec<Line<'static>> {
    let indent = hanging_indent(plain);
    let options = if indent.is_empty() || indent.len() * 2 >= usize::from(width) {
        WrapOptions::default()
    } else {
        WrapOptions::with(Vec::new(), vec![Span::raw(indent)])
    };
    wrap_line(&line, width.max(1), &options)
}

/// Puts `pad` blank cells in front of each row.
pub fn with_pad(rows: Vec<Line<'static>>, pad: u16) -> Vec<Line<'static>> {
    if pad == 0 {
        return rows;
    }
    rows.into_iter()
        .map(|mut row| {
            row.spans.insert(0, spaces(pad));
            row
        })
        .collect()
}

fn toggle_region(row: usize, id: &CellId) -> CellRegion {
    CellRegion::row(row, Target::ToggleCell(id.clone()))
}

/// `LongResponse` over `layout` (the response's own rows; the spacer above it stays outside). With more than
/// `threshold` rows it is foldable: unless `open` it shows 12 head rows, the muted `… N lines hidden (hint)` label (pad
/// 1, wrapped) and 6 tail rows, and a left click on any row toggles it, folded or open (`handleMouse` toggles a folded
/// response; the open one's `MouseRegion` toggles too). Links keep their regions and win over the toggle. Blocks and
/// regions of hidden rows go with them. A short layout is returned unchanged and does not toggle.
pub fn fold(
    layout: CellLayout,
    id: &CellId,
    ctx: &Ctx<'_>,
    open: bool,
    threshold: usize,
    width: u16,
) -> CellLayout {
    let total = layout.lines.len();
    if total <= threshold.max(RESPONSE_HEAD_ROWS + RESPONSE_TAIL_ROWS) {
        return layout;
    }
    if open {
        let mut regions: Vec<CellRegion> = (0..total).map(|row| toggle_region(row, id)).collect();
        regions.extend(layout.regions);
        return CellLayout { regions, ..layout };
    }
    let hidden = total - RESPONSE_HEAD_ROWS - RESPONSE_TAIL_ROWS;
    let tail_start = total - RESPONSE_TAIL_ROWS;
    let hint = tools_expand_hint(ctx);
    let mut label = format!("… {hidden} lines hidden");
    if !hint.is_empty() {
        label.push(' ');
        label.push_str(&hint);
    }
    // `new Text(muted(label), 1, 0)`: one cell of padding on both sides.
    let label_rows = wrap_plain(
        &label,
        ctx.theme.style(Token::Muted),
        width.saturating_sub(1).max(2),
        &WrapOptions::indent(Span::raw(" ")),
    );
    let label_count = label_rows.len();

    let mut lines: Vec<Line<'static>> =
        Vec::with_capacity(RESPONSE_HEAD_ROWS + label_count + RESPONSE_TAIL_ROWS);
    lines.extend(layout.lines[..RESPONSE_HEAD_ROWS].iter().cloned());
    lines.extend(label_rows);
    lines.extend(layout.lines[tail_start..].iter().cloned());

    // Source row -> folded row.
    let remap = |row: usize| -> Option<usize> {
        if row < RESPONSE_HEAD_ROWS {
            Some(row)
        } else if row >= tail_start {
            Some(row - tail_start + RESPONSE_HEAD_ROWS + label_count)
        } else {
            None
        }
    };
    let mut regions: Vec<CellRegion> = (0..lines.len())
        .map(|row| {
            let label_row = (RESPONSE_HEAD_ROWS..RESPONSE_HEAD_ROWS + label_count).contains(&row);
            CellRegion {
                hover: if label_row {
                    HoverStyle::Bg(Token::SelectedBg)
                } else {
                    HoverStyle::None
                },
                ..toggle_region(row, id)
            }
        })
        .collect();
    regions.extend(
        layout
            .regions
            .into_iter()
            .filter_map(|region| remap(region.row).map(|row| CellRegion { row, ..region })),
    );
    let blocks = layout
        .blocks
        .into_iter()
        .filter_map(|block| {
            let fits = block.row + usize::from(block.height) <= RESPONSE_HEAD_ROWS
                || block.row >= tail_start;
            if !fits {
                return None;
            }
            remap(block.row).map(|row| PlacedBlock { row, ..block })
        })
        .collect();
    CellLayout {
        lines,
        blocks,
        regions,
        animated: None,
    }
}

/// The mark and style of a notice level, one mark each (`NOTICE_STYLE` in `interactive-mode/display.ts`): `System ·`,
/// `✓`, `⚠`, `✗`, from the active mark set (ASCII in an ASCII locale).
fn mark(level: NoticeLevel, theme: &Theme) -> (String, Style) {
    let set = glyphs::set();
    match level {
        NoticeLevel::Info => ("System ·".to_string(), theme.style(Token::Accent)),
        NoticeLevel::Success => (set.done.to_string(), theme.style(Token::Success)),
        NoticeLevel::Warning => (set.warning.to_string(), theme.style(Token::Warning)),
        NoticeLevel::Error => (set.failed.to_string(), theme.style(Token::Error)),
    }
}

/// The rows of a notice (`noticeLine` without the fold): the label in the level colour then the text in `text`;
/// an error paints the whole row in its colour. Wrapped rows keep the indent of the line they continue.
///
/// An info notice is what a command said (`showStatus`): its parts are painted by their role (`styleNotice`) and its
/// `label  value` rows are cut to the width as columns, never wrapped. A warning, success or error stays one colour and
/// wraps whole, as `noticeLine` draws it.
pub fn notice_rows(
    level: NoticeLevel,
    text: &str,
    labelled: bool,
    ctx: &Ctx<'_>,
    width: u16,
) -> Vec<Line<'static>> {
    let theme = ctx.theme;
    let pad = pad_of(ctx);
    let (label, label_style) = mark(level, theme);
    let error = level == NoticeLevel::Error;
    let text_style = if error {
        label_style
    } else {
        theme.style(Token::Text)
    };
    let inner = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let status = level == NoticeLevel::Info;
    let text = sanitize(text).replace('\t', "   ");
    // A warning, success or error text may bring its own mark; the label is the one mark.
    let text = if status {
        text
    } else {
        text.trim_start_matches(['⚠', '✗', '✓'])
            .trim_start()
            .to_string()
    };
    let text = if status {
        cut_label_rows(&text, usize::from(inner))
    } else {
        text
    };
    let painted = if status {
        style_notice(&text, theme)
    } else {
        Vec::new()
    };
    let mut rows = Vec::new();
    for (index, source) in text.split('\n').enumerate() {
        let body = match painted.get(index) {
            Some(line) => line.spans.clone(),
            None => vec![Span::styled(source.to_string(), text_style)],
        };
        if index == 0 && labelled {
            let mut spans = vec![
                Span::styled(label.clone(), label_style),
                Span::styled(" ", text_style),
            ];
            spans.extend(body);
            let indent_width = str_width(&label) + 1;
            let min_body = if indent_width > 2 {
                20
            } else {
                indent_width + 1
            };
            let options = if usize::from(inner).saturating_sub(indent_width) >= min_body
                && indent_width * 2 < usize::from(inner)
            {
                WrapOptions::with(Vec::new(), vec![Span::raw(" ".repeat(indent_width))])
            } else {
                WrapOptions::default()
            };
            rows.extend(wrap_line(&Line::from(spans), inner.max(1), &options));
        } else {
            rows.extend(wrap_hanging(Line::from(body), source, inner));
        }
    }
    with_pad(rows, pad)
}

/// The `label  value` rows under a title are laid out in columns, not wrapped: a row wider than `width` has its widest
/// column cut with an ellipsis, down to `CUT_FLOOR` (`theme/columns.ts`).
fn cut_label_rows(text: &str, width: usize) -> String {
    text.split('\n')
        .enumerate()
        .map(|(index, line)| {
            let Some((indent, label, gap)) = (index > 0).then(|| gap_row(line)).flatten() else {
                return line.to_string();
            };
            let value = &line[indent + label + gap..];
            let options = ColumnsOptions {
                width: Some(width),
                gap,
                indent: line[..indent].to_string(),
                ..ColumnsOptions::default()
            };
            let row = vec![line[indent..indent + label].to_string(), value.to_string()];
            column_rows(&[row], &options)
                .into_iter()
                .next()
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `Spacer(1)` then the notice as a `LongResponse` folding above 60 rows.
fn line_layout(
    id: &CellId,
    level: NoticeLevel,
    text: &str,
    labelled: bool,
    ctx: &Ctx<'_>,
    width: u16,
    open: bool,
) -> CellLayout {
    // A text that ends in a newline would draw an empty row after the message.
    let text = text.trim_end();
    if text.trim().is_empty() {
        return CellLayout::default();
    }
    let body = CellLayout::from_lines(notice_rows(level, text, labelled, ctx, width));
    let mut layout = CellLayout::from_lines(vec![blank()]);
    layout.append(fold(body, id, ctx, open, NOTICE_FOLD_ROWS, width));
    layout
}

/// A local notice (command outcome, disconnect). A notice with a link (`statusLink`) ends with its label; when the store
/// kept a validated URL, the label's cells are a link region (OSC 8 over them, a click asks the host to open it).
pub fn notice_layout(cell: &Cell, notice: &Notice, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let mut layout = line_layout(
        &cell.id,
        notice.level,
        &notice.text,
        !notice.status,
        ctx,
        width,
        expanded(cell, ctx),
    );
    if let Some((label, Some(url))) = ctx.store.transcript.notice_links.get(&cell.id) {
        link_label(&mut layout, label, url);
    }
    layout
}

/// Marks the notice's trailing `label` as a link. A label on the last row gets exactly its cells; one the wrap split
/// across rows links the whole last row.
fn link_label(layout: &mut CellLayout, label: &str, url: &str) {
    let label = sanitize(label);
    let Some(row) = layout.lines.len().checked_sub(1) else {
        return;
    };
    let text: String = layout.lines[row]
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect();
    let used = text.trim_end();
    let (col, cells) = if !label.is_empty() && used.ends_with(&label) {
        (str_width(used) - str_width(&label), str_width(&label))
    } else {
        let lead = used.len() - used.trim_start().len();
        (str_width(&used[..lead]), str_width(used.trim_start()))
    };
    if cells == 0 {
        return;
    }
    layout.push_region(CellRegion {
        row,
        col: u16::try_from(col).unwrap_or(u16::MAX),
        width: u16::try_from(cells).unwrap_or(u16::MAX),
        target: Target::Link {
            url: url.to_string(),
        },
        hover: HoverStyle::Underline,
        tooltip: None,
    });
}

/// The notice level an activity reads as: a notice repeated from `ui.notify` keeps its level; a failed outcome is
/// an error.
pub fn activity_level(activity: &Activity) -> NoticeLevel {
    match activity.notice_level() {
        Some(NoticeLevelWire::Error) => NoticeLevel::Error,
        Some(NoticeLevelWire::Warning) => NoticeLevel::Warning,
        Some(_) => NoticeLevel::Info,
        None if activity.outcome.as_deref() == Some("failed") => NoticeLevel::Error,
        None => NoticeLevel::Info,
    }
}

/// Extracts a short item label (e.g. `B538 claimed`) from a backlog-line activity for the collapsed summary.
fn short_backlog_item(activity: &Activity) -> String {
    if let Some(data) = &activity.data
        && let Some(item_ref) = data.get("ref").and_then(serde_json::Value::as_str)
        && let Some(change) = data.get("change").and_then(serde_json::Value::as_str)
    {
        return shorten_uuids(&format!("{item_ref} {change}"));
    }
    let clean = shorten_uuids(&activity.text);
    let trimmed = clean.trim();
    let body = trimmed
        .strip_prefix("Backlog ")
        .or_else(|| trimmed.strip_prefix("Backlog: "))
        .unwrap_or(trimmed);
    body.split(" \u{b7} ")
        .next()
        .unwrap_or(body)
        .split(" \u{2014} ")
        .next()
        .unwrap_or(body)
        .trim()
        .to_string()
}

/// Builds a one-row `Backlog (N updates) · <items>` summary that fits within `room` cells.
fn collapsed_backlog_summary(group: &[&Activity], room: usize) -> String {
    let mut order: Vec<String> = Vec::with_capacity(group.len());
    let mut counts: HashMap<String, usize> = HashMap::new();
    for activity in group {
        let item = short_backlog_item(activity);
        let count = counts.entry(item.clone()).or_insert(0);
        if *count == 0 {
            order.push(item);
        }
        *count += 1;
    }
    let items: Vec<String> = order
        .into_iter()
        .map(|item| {
            let count = counts[&item];
            if count >= 2 {
                format!("{item} \u{d7}{count}")
            } else {
                item
            }
        })
        .collect();
    let prefix = format!("Backlog ({} updates)", group.len());
    for shown in (2..=items.len()).rev() {
        let more = if shown < items.len() {
            format!(" \u{b7} +{} more", items.len() - shown)
        } else {
            String::new()
        };
        let text = format!("{prefix} \u{b7} {}{more}", items[..shown].join(" \u{b7} "));
        if str_width(&text) <= room {
            return text;
        }
    }
    let more = if items.len() > 1 {
        format!(" \u{b7} +{} more", items.len() - 1)
    } else {
        String::new()
    };
    let first = items.first().map_or("", String::as_str);
    truncate(&format!("{prefix} \u{b7} {first}{more}"), room).into_owned()
}

/// A session activity as a notice line; a job's summary (`octocode-turn`) as its `✻ Worked …` line.
pub fn activity_layout(cell: &Cell, activity: &Activity, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    if !activity.is_terminal_row() {
        return CellLayout::default();
    }
    if activity.kind == "octocode-wake"
        && let Some(wake) = super::wake::layout(cell, activity, ctx, width)
    {
        return wake;
    }
    if let Some(open_items) = turn_summary(activity) {
        return CellLayout::from_lines(vec![
            blank(),
            crate::ui::working::turn_line(ctx, &activity.text, open_items, usize::from(width)),
        ]);
    }
    if cell.is_backlog_line() {
        let group = ctx.store.transcript.backlog_group(&cell.id);
        if group.len() >= 2 {
            let level = activity_level(activity);
            let rows = if expanded(cell, ctx) {
                let full = group
                    .iter()
                    .map(|a| shorten_uuids(&a.text))
                    .collect::<Vec<_>>()
                    .join("\n");
                notice_rows(level, &full, true, ctx, width)
            } else {
                let pad = pad_of(ctx);
                let inner = width.saturating_sub(pad.saturating_mul(2)).max(1);
                let (label, _) = mark(level, ctx.theme);
                let room = usize::from(inner)
                    .saturating_sub(str_width(&label) + 1)
                    .max(1);
                let summary = collapsed_backlog_summary(&group, room);
                notice_rows(level, &summary, true, ctx, width)
            };
            let mut layout = CellLayout::from_lines(vec![blank()]);
            let first = layout.lines.len();
            for row in 0..rows.len() {
                layout.push_region(CellRegion::row(
                    first + row,
                    Target::ToggleCell(cell.id.clone()),
                ));
            }
            layout.lines.extend(rows);
            return layout;
        }
    }
    let repeats = ctx.store.transcript.repeat_count(&cell.id);
    let base_text = if cell.is_backlog_line() {
        shorten_uuids(&activity.text)
    } else {
        activity.text.clone()
    };
    let text = if repeats > 1 {
        let (first, rest) = base_text
            .split_once('\n')
            .map_or((base_text.as_str(), None), |(first, rest)| {
                (first, Some(rest))
            });
        match rest {
            Some(rest) => format!("{first} ×{repeats}\n{rest}"),
            None => format!("{first} ×{repeats}"),
        }
    } else {
        base_text
    };
    line_layout(
        &cell.id,
        activity_level(activity),
        &text,
        true,
        ctx,
        width,
        expanded(cell, ctx),
    )
}

/// Whether `activity` is a job's summary (`activity-data.ts`: `data.customType: "octocode-turn"`, its text the composed
/// `✻ Worked …` line); `Some(true)` while the job left items open (`data.open`).
fn turn_summary(activity: &Activity) -> Option<bool> {
    let data = activity.data.as_ref()?;
    if data.get("customType").and_then(serde_json::Value::as_str) != Some("octocode-turn") {
        return None;
    }
    data.get("ms")?;
    Some(
        data.get("open")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|open| open.iter().any(serde_json::Value::is_string)),
    )
}

/// `Content unavailable: <message>` as an error notice.
pub fn error_layout(
    cell: &Cell,
    error: &ApplicationError,
    ctx: &Ctx<'_>,
    width: u16,
) -> CellLayout {
    line_layout(
        &cell.id,
        NoticeLevel::Error,
        &format!("Content unavailable: {}", error.message),
        true,
        ctx,
        width,
        expanded(cell, ctx),
    )
}

/// Messages of roles without their own cell. `system` and `toolResult` never draw (`chat-messages.ts`); a role this
/// client does not know shows as a muted `[role] text` row.
pub fn message_layout(cell: &Cell, message: &Message, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    if matches!(message.role.as_str(), "system" | "toolResult") {
        return CellLayout::default();
    }
    let text = sanitize(message.text.trim());
    if text.is_empty() {
        return CellLayout::default();
    }
    let pad = pad_of(ctx);
    let rows = wrap_plain(
        &format!("[{}] {text}", sanitize(&message.role)),
        ctx.theme.style(Token::Muted),
        width.saturating_sub(pad.saturating_mul(2)).max(1),
        &WrapOptions::default(),
    );
    let body = CellLayout::from_lines(with_pad(rows, pad));
    let mut layout = CellLayout::from_lines(vec![blank()]);
    layout.append(fold(
        body,
        &cell.id,
        ctx,
        expanded(cell, ctx),
        RESPONSE_FOLD_ROWS,
        width,
    ));
    layout
}

#[cfg(test)]
pub(crate) mod testing {
    //! Shared helpers for the message cell tests.
    use std::time::Instant;

    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;
    use ratatui::text::Line;

    use crate::protocol::Message;
    use crate::store::transcript::SortKey;
    use crate::store::{Cell, CellBody, CellId, Store};
    use crate::theme::Theme;
    use crate::ui::cells::CellLayout;
    use crate::ui::component::Ctx;

    pub fn text_of(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    /// Row texts with the trailing surface padding removed.
    pub fn rows(layout: &CellLayout) -> Vec<String> {
        layout
            .lines
            .iter()
            .map(|line| text_of(line).trim_end().to_string())
            .collect()
    }

    pub fn message(id: &str, role: &str, text: &str) -> Message {
        let mut message: Message = serde_json::from_value(serde_json::json!({
            "id": id, "role": role, "text": text, "complete": true
        }))
        .expect("message json");
        message.text = text.to_string();
        message
    }

    pub fn cell(message: Message) -> Cell {
        Cell {
            id: CellId::Message(message.id.clone()),
            key: SortKey::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Message(Box::new(message)),
        }
    }

    pub fn with_ctx<R>(store: &Store, run: impl FnOnce(&Ctx<'_>) -> R) -> R {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 1_700_000_000_000.0);
        run(&ctx)
    }

    /// Draws `layout` the way the transcript does (`set_line` per row) into a `width`-wide buffer.
    pub fn draw(layout: &CellLayout, width: u16) -> Buffer {
        let height = u16::try_from(layout.lines.len()).unwrap_or(u16::MAX).max(1);
        let mut buf = Buffer::empty(Rect::new(0, 0, width, height));
        for (row, line) in layout.lines.iter().enumerate() {
            if let Ok(y) = u16::try_from(row) {
                buf.set_line(0, y, line, width);
            }
        }
        buf
    }

    /// The drawn text of buffer row `y`, trailing blanks removed.
    pub fn buffer_row(buf: &Buffer, y: u16) -> String {
        let width = buf.area.width;
        let mut out = String::new();
        for x in 0..width {
            out.push_str(buf[(x, y)].symbol());
        }
        out.trim_end().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;
    use crate::store::Store;
    use crate::store::transcript::{CellBody, Notice};

    fn notice_cell(level: NoticeLevel, text: &str) -> (Cell, Notice) {
        let notice = Notice {
            level,
            text: text.to_string(),
            status: false,
        };
        let cell = Cell {
            id: CellId::Local(1),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Notice(notice.clone()),
        };
        (cell, notice)
    }

    fn numbered(count: usize) -> String {
        (0..count)
            .map(|index| format!("line {index}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn marks_each_level() {
        let store = Store::new();
        for (level, mark) in [
            (NoticeLevel::Info, " System · hello"),
            (NoticeLevel::Success, " ✓ hello"),
            (NoticeLevel::Warning, " ⚠ hello"),
            (NoticeLevel::Error, " ✗ hello"),
        ] {
            let (cell, notice) = notice_cell(level, "hello");
            let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
            assert_eq!(rows(&layout), vec!["".to_string(), mark.to_string()]);
            let buf = draw(&layout, 40);
            assert_eq!(buffer_row(&buf, 1), mark);
        }
    }

    #[test]
    fn a_text_that_brings_its_own_mark_shows_one_mark() {
        let store = Store::new();
        for (level, text, mark) in [
            (NoticeLevel::Warning, "⚠ disk low", " ⚠ disk low"),
            (NoticeLevel::Error, "✗ failed", " ✗ failed"),
            (NoticeLevel::Success, "✓ saved", " ✓ saved"),
        ] {
            let (cell, notice) = notice_cell(level, text);
            let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
            assert_eq!(rows(&layout), vec!["".to_string(), mark.to_string()]);
        }
    }

    #[test]
    fn a_status_line_is_drawn_without_the_system_label() {
        let store = Store::new();
        let (cell, mut notice) = notice_cell(NoticeLevel::Info, "Model: x");
        notice.status = true;
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        assert_eq!(rows(&layout), vec!["".to_string(), " Model: x".to_string()]);
        notice.status = false;
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        assert_eq!(rows(&layout)[1], " System · Model: x");
    }

    #[test]
    fn error_paints_the_whole_row_and_others_split_label_from_text() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Error, "boom");
        let error = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        let styles: Vec<_> = error.lines[1]
            .spans
            .iter()
            .skip(1)
            .map(|span| span.style.fg)
            .collect();
        assert!(styles.windows(2).all(|pair| pair[0] == pair[1]));
        let (cell, notice) = notice_cell(NoticeLevel::Warning, "careful");
        let warning = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        let label = warning.lines[1]
            .spans
            .iter()
            .find(|s| s.content.contains('⚠'));
        let body = warning.lines[1]
            .spans
            .iter()
            .find(|s| s.content.contains("careful"));
        assert_ne!(label.map(|s| s.style.fg), body.map(|s| s.style.fg));
    }

    #[test]
    fn wrapped_rows_hang_under_the_marker_text() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Warning, "alpha beta gamma delta epsilon");
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 20));
        let rows = rows(&layout);
        assert!(rows.len() > 2, "{rows:?}");
        // `⚠` and its space: continuation rows start at pad (1) + 2.
        for row in &rows[2..] {
            assert!(row.starts_with("   "), "{row:?}");
            assert!(!row.starts_with("    "), "{row:?}");
        }
        for row in &rows {
            assert!(str_width(row) <= 20, "{row:?}");
        }
    }

    #[test]
    fn hanging_indent_follows_the_typescript_marker_rule() {
        assert_eq!(hanging_indent("    indented"), "    ");
        assert_eq!(hanging_indent("⚠ ▲ text"), "  ");
        assert_eq!(hanging_indent("System · text"), "");
        // JavaScript's `\w` is ASCII: a CJK first character is a marker.
        assert_eq!(hanging_indent("日 text"), "   ");
        assert_eq!(hanging_indent("• "), "");
        // No hang when the indent takes half the row: width 4 with a 2-cell indent wraps flush.
        let line = Line::from("⚠ aa bb cc");
        let flush = wrap_hanging(line.clone(), "⚠ aa bb cc", 4);
        assert!(
            flush
                .iter()
                .skip(1)
                .all(|row| !line_text(row).starts_with(' '))
        );
        let hung = wrap_hanging(line, "⚠ aa bb cc", 5);
        assert!(
            hung.iter()
                .skip(1)
                .all(|row| line_text(row).starts_with("  "))
        );
    }

    fn line_text(line: &Line<'_>) -> String {
        text_of(line)
    }

    #[test]
    fn indented_report_rows_keep_their_indent_when_wrapped() {
        let store = Store::new();
        let (cell, notice) = notice_cell(
            NoticeLevel::Info,
            "Usage\n    tokens used so far in this session by the model",
        );
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 30));
        let rows = rows(&layout);
        let continued: Vec<_> = rows.iter().skip(3).collect();
        assert!(!continued.is_empty(), "{rows:?}");
        for row in continued {
            assert!(row.starts_with("     "), "{row:?}");
        }
    }

    #[test]
    fn long_notices_fold_at_sixty_rows_and_open_on_toggle() {
        let store = Store::new();
        let (mut cell, notice) = notice_cell(NoticeLevel::Info, &numbered(80));
        let folded = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 80));
        let rows = rows(&folded);
        // The spacer stays above the fold: blank, 12 head rows, the label, 6 tail rows.
        assert_eq!(rows.len(), 1 + RESPONSE_HEAD_ROWS + 1 + RESPONSE_TAIL_ROWS);
        assert_eq!(rows[0], "");
        assert_eq!(rows[1], " System · line 0");
        assert_eq!(rows[12], " line 11");
        assert_eq!(rows[13], " … 62 lines hidden (ctrl+o or click to expand)");
        assert_eq!(rows[14], " line 74");
        // Every kept row of a folded notice toggles; the spacer does not.
        let toggles: Vec<usize> = folded
            .regions
            .iter()
            .filter(|region| matches!(region.target, Target::ToggleCell(_)))
            .map(|region| region.row)
            .collect();
        assert_eq!(toggles, (1..rows.len()).collect::<Vec<_>>());
        cell.toggled = true;
        let open = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 80));
        assert_eq!(open.lines.len(), 81);
        // The open notice still toggles (collapses) on a click.
        assert!(
            open.regions
                .iter()
                .any(|region| region.row == 40 && matches!(region.target, Target::ToggleCell(_)))
        );
    }

    #[test]
    fn sixty_rows_do_not_fold_and_sixty_one_do() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Info, &numbered(60));
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        assert_eq!(layout.lines.len(), 61);
        assert!(layout.regions.is_empty());
        let (cell, notice) = notice_cell(NoticeLevel::Info, &numbered(61));
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 40));
        assert!(
            rows(&layout)
                .iter()
                .any(|row| row.contains("43 lines hidden"))
        );
    }

    #[test]
    fn the_fold_label_wraps_inside_a_narrow_row() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Info, &numbered(80));
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 16));
        for row in rows(&layout) {
            assert!(str_width(&row) <= 16, "{row:?}");
        }
        let label_rows = rows(&layout)
            .iter()
            .filter(|row| {
                row.starts_with(" …") || row.contains("hidden") || row.contains("expand)")
            })
            .count();
        assert!(label_rows >= 2, "{:?}", rows(&layout));
    }

    #[test]
    fn wide_characters_stay_inside_the_width() {
        let store = Store::new();
        let (cell, notice) =
            notice_cell(NoticeLevel::Success, "完了しました 🎉 and more words here");
        for width in [12u16, 20, 40] {
            let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, width));
            for row in rows(&layout) {
                assert!(str_width(&row) <= usize::from(width), "{row:?} at {width}");
            }
        }
    }

    #[test]
    fn zero_and_tiny_widths_do_not_panic() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Warning, &numbered(70));
        for width in [0u16, 1, 2, 3] {
            let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, width));
            assert!(!layout.lines.is_empty());
        }
    }

    #[test]
    fn sanitize_drops_escape_sequences_bidi_and_controls() {
        assert_eq!(sanitize("a\u{1b}[31mred\u{1b}[0m b\u{7}c"), "ared bc");
        assert_eq!(
            sanitize("x\u{1b}]8;;http://e\u{7}link\u{1b}]8;;\u{7}"),
            "xlink"
        );
        assert_eq!(sanitize("one\r\ntwo\rthree"), "one\ntwo\nthree");
        // A bidi override cannot reorder the row.
        assert_eq!(sanitize("safe\u{202e}txt.exe"), "safetxt.exe");
        // An unterminated OSC ends at its line instead of swallowing the rest.
        assert_eq!(sanitize("a\u{1b}]0;title\nrest"), "a\nrest");
    }

    #[test]
    fn expand_hint_follows_keys_and_mouse() {
        let mut store = Store::new();
        assert_eq!(
            with_ctx(&store, tools_expand_hint),
            "(ctrl+o or click to expand)"
        );
        store.app.mouse_capture = false;
        assert_eq!(with_ctx(&store, tools_expand_hint), "(ctrl+o to expand)");
    }

    #[test]
    fn the_collapse_hint_prints_every_chord_formatted_like_the_expand_hint() {
        let mut store = Store::new();
        store.keymap = std::sync::Arc::new(crate::keymap::Keymap::for_host(
            Some("darwin"),
            &std::collections::BTreeMap::from([(
                "app.tools.expand".to_string(),
                vec!["ctrl+o".to_string(), "alt+e".to_string()],
            )]),
        ));
        store.app.mouse_capture = false;
        assert_eq!(
            with_ctx(&store, |ctx| tools_expand(ctx, "collapse")),
            "(ctrl+o/option+e to collapse)"
        );
    }

    #[test]
    fn activities_read_their_level() {
        let store = Store::new();
        let activity: Activity = serde_json::from_value(serde_json::json!({
            "id": "a1", "kind": "notice", "at": 1.0, "text": "disk low",
            "source": "session", "data": {"level": "warning"}
        }))
        .expect("activity json");
        let cell = Cell {
            id: CellId::Activity("a1".into()),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Activity(Box::new(activity.clone())),
        };
        let layout = with_ctx(&store, |ctx| activity_layout(&cell, &activity, ctx, 40));
        assert_eq!(rows(&layout)[1], " ⚠ disk low");
        let failed: Activity = serde_json::from_value(serde_json::json!({
            "id": "a2", "kind": "job", "at": 1.0, "text": "job failed",
            "source": "session", "outcome": "failed"
        }))
        .expect("activity json");
        assert_eq!(activity_level(&failed), NoticeLevel::Error);
    }

    #[test]
    fn a_live_notice_activity_repeating_a_drawn_notice_is_dropped() {
        use crate::protocol::decode_host_line;
        use crate::store::{Action, reduce};

        let frame = |value: serde_json::Value| match decode_host_line(&value.to_string()) {
            Ok(frame) => Action::Host(frame),
            Err(error) => panic!("fixture did not decode: {error}"),
        };
        let cursor = |sequence: u64| serde_json::json!({ "sessionId": "s1", "epoch": "e1", "sequence": sequence });
        let activity = |sequence: u64, id: &str, source: &str, text: &str| {
            frame(serde_json::json!({
                "type": "event", "protocolVersion": 1, "cursor": cursor(sequence), "at": 0,
                "event": { "type": "session.activity", "activity": {
                    "id": id, "kind": "notice", "at": 1, "text": text, "source": source,
                    "data": { "level": "warning" }
                } }
            }))
        };
        let mut store = Store::new();
        for action in [
            frame(serde_json::json!({
                "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
                "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [],
                    "receipts": [], "capabilities": [], "messages": [], "tools": [] }
            })),
            frame(serde_json::json!({ "type": "ui.request", "request": {
                "type": "extension_ui_request", "id": "n", "method": "notify",
                "message": "Disk low", "notifyType": "warning" } })),
            activity(1, "act-1", "live", "Disk low"),
            // Another text, or a saved activity, still draws.
            activity(2, "act-2", "live", "Other"),
            activity(3, "act-3", "session", "Disk low"),
        ] {
            reduce(&mut store, action);
        }
        let texts: Vec<String> = store
            .transcript
            .cells()
            .iter()
            .filter_map(|cell| match &cell.body {
                CellBody::Notice(notice) => Some(notice.text.clone()),
                CellBody::Activity(activity) => Some(activity.text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(texts, vec!["Disk low", "Other", "Disk low"]);
        assert!(
            store
                .transcript
                .get(&CellId::Activity("act-1".to_string()))
                .is_none()
        );
    }

    #[test]
    fn system_and_tool_result_messages_draw_nothing() {
        let store = Store::new();
        for role in ["system", "toolResult"] {
            let cell = cell(message("s1", role, "hidden text"));
            let layout = with_ctx(&store, |ctx| {
                message_layout(&cell, cell.message().expect("message"), ctx, 40)
            });
            assert!(layout.lines.is_empty(), "{role}");
        }
        let other = cell(message("s2", "future", "shown"));
        let layout = with_ctx(&store, |ctx| {
            message_layout(&other, other.message().expect("message"), ctx, 40)
        });
        assert_eq!(rows(&layout), vec!["", " [future] shown"]);
    }

    #[test]
    fn fill_row_pads_to_the_width_and_keeps_wider_rows() {
        let padded = fill_row(Line::from("ab"), 6);
        assert_eq!(text_of(&padded), "ab    ");
        let wide = fill_row(Line::from("日本語"), 4);
        assert_eq!(text_of(&wide), "日本語");
    }

    /// The foreground of the first span of row `row` whose text contains `needle`.
    fn fg_of(layout: &CellLayout, row: usize, needle: &str) -> Option<ratatui::style::Color> {
        layout.lines[row]
            .spans
            .iter()
            .find(|span| span.content.contains(needle))
            .and_then(|span| span.style.fg)
    }

    #[test]
    fn a_command_report_is_painted_by_role() {
        let store = Store::new();
        let text = "Model:\n  name  gpt-5\n  path  ~/code/app and #12\n  \u{26a0} stale cache\n\u{2192} run /model";
        let (cell, notice) = notice_cell(NoticeLevel::Info, text);
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 60));
        let theme = Theme::default();
        let fg = |token| theme.style(token).fg;
        // Row 0 is the spacer; row 1 carries the level mark then the title.
        assert_eq!(fg_of(&layout, 1, "Model:"), fg(Token::Accent));
        assert_eq!(fg_of(&layout, 2, "name"), fg(Token::Muted));
        assert_eq!(fg_of(&layout, 2, "gpt-5"), fg(Token::Dim));
        assert_eq!(fg_of(&layout, 3, "~/code/app"), fg(Token::Accent));
        assert_eq!(fg_of(&layout, 3, "#12"), fg(Token::Accent));
        assert_eq!(fg_of(&layout, 4, "stale cache"), fg(Token::Warning));
        assert_eq!(fg_of(&layout, 5, "run /model"), fg(Token::Muted));
    }

    #[test]
    fn an_error_notice_keeps_one_colour_for_its_whole_row() {
        let store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Error, "Usage: /x <name> in ~/code");
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 60));
        let error = Theme::default().style(Token::Error).fg;
        assert!(
            layout.lines[1]
                .spans
                .iter()
                .skip(1)
                .all(|span| span.style.fg == error)
        );
    }

    #[test]
    fn a_warning_keeps_its_text_colour_and_wraps_its_rows_whole() {
        // `noticeLine("warning", …)`: the mark carries the state, the text is `text`; nothing is cut.
        let store = Store::new();
        let long = "z".repeat(40);
        let text = format!("Usage: /x in ~/a\n  name  {long}");
        let (cell, notice) = notice_cell(NoticeLevel::Warning, &text);
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 30));
        let theme = Theme::default();
        let text_fg = theme.style(Token::Text).fg;
        assert_eq!(fg_of(&layout, 1, "Usage:"), text_fg);
        assert_eq!(fg_of(&layout, 1, "~/a"), text_fg);
        let drawn = rows(&layout);
        assert!(
            !drawn.iter().any(|row| row.contains('\u{2026}')),
            "{drawn:?}"
        );
        let shown: usize = drawn.iter().map(|row| row.matches('z').count()).sum();
        assert_eq!(shown, 40, "the value is wrapped, not cut: {drawn:?}");
    }

    #[test]
    fn a_too_wide_label_row_is_cut_to_the_width_and_never_wrapped() {
        let store = Store::new();
        let long = "x".repeat(80);
        let text = format!("Model:\n  name  {long}\n  id    short");
        let (cell, notice) = notice_cell(NoticeLevel::Info, &text);
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 30));
        let drawn = rows(&layout);
        // Spacer, `System · Model:`, then one row per source row.
        assert_eq!(drawn.len(), 4, "{drawn:?}");
        assert!(drawn[2].contains('…'), "{drawn:?}");
        assert!(drawn.iter().all(|row| str_width(row) <= 30), "{drawn:?}");
        assert_eq!(drawn[3], "   id    short");
    }

    #[test]
    fn a_notice_link_makes_its_trailing_label_a_link_region() {
        let mut store = Store::new();
        let (cell, notice) = notice_cell(NoticeLevel::Info, "Shared as gist");
        store.transcript.notice_links.insert(
            cell.id.clone(),
            (
                "gist".to_string(),
                Some("https://gist.github.com/x".to_string()),
            ),
        );
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 60));
        let link = layout
            .regions
            .iter()
            .find(|region| matches!(region.target, Target::Link { .. }));
        let Some(link) = link else {
            panic!("no link region: {:?}", layout.regions);
        };
        let row = &rows(&layout)[link.row];
        let shown: String = row.chars().skip(usize::from(link.col)).collect();
        assert_eq!(shown, "gist");
        assert_eq!(link.width, 4);
        assert_eq!(
            link.target,
            Target::Link {
                url: "https://gist.github.com/x".to_string()
            }
        );
        // Without a URL the label stays plain text.
        store
            .transcript
            .notice_links
            .insert(cell.id.clone(), ("gist".to_string(), None));
        let plain = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 60));
        assert!(
            !plain
                .regions
                .iter()
                .any(|region| matches!(region.target, Target::Link { .. }))
        );
    }

    #[test]
    fn system_notice_wraps_with_hanging_indent_aligned_under_body() {
        let store = Store::new();
        let (cell, notice) = notice_cell(
            NoticeLevel::Info,
            "first part of the message wraps onto the next row cleanly",
        );
        // Width 36: pad 1 on each side -> inner 34; `System · ` is 9 cells (9*2 = 18 < 34).
        let layout = with_ctx(&store, |ctx| notice_layout(&cell, &notice, ctx, 36));
        let drawn = rows(&layout);
        assert!(drawn.len() >= 3, "{drawn:?}");
        assert!(drawn[1].starts_with(" System \u{b7} "), "{drawn:?}");
        // Continuation row starts with 1 pad + 9 indent = 10 spaces.
        assert!(drawn[2].starts_with("          "), "{drawn:?}");
    }

    #[test]
    fn shorten_uuids_handles_full_and_truncated_uuids() {
        assert_eq!(
            shorten_uuids("peer 019d5f80-1234-5678-9abc-def012345678 joined"),
            "peer #019d5f80 joined"
        );
        assert_eq!(
            shorten_uuids("from 019d5f80-1234-5678-... and #019d5f80-1234-5678-9abc-def012345678"),
            "from #019d5f80 and #019d5f80"
        );
        assert_eq!(
            shorten_uuids("date 2026-12-06 stays"),
            "date 2026-12-06 stays"
        );
    }

    #[test]
    fn coalesced_backlog_lines_collapse_to_one_toggleable_row_and_expand_to_all_lines() {
        let mut store = Store::new();
        let make = |id: &str, text: &str| -> Activity {
            serde_json::from_value(serde_json::json!({
                "id": id,
                "kind": "custom",
                "at": 1.0,
                "source": "session",
                "text": text,
                "data": { "customType": "octocode-backlog-line" }
            }))
            .expect("backlog")
        };
        let b1 = make(
            "b1",
            "Backlog B538 claimed by 019d5f80-1234-5678-9abc-def012345678",
        );
        let b2 = make("b2", "Backlog B536 claimed");
        let b3 = make("b3", "Backlog B537 done");
        for (order, act) in [(1, b1.clone()), (2, b2), (3, b3)] {
            let key = store.transcript.key_for_order(Some(order));
            store.transcript.upsert(
                CellId::Activity(act.id.clone()),
                key,
                CellBody::Activity(Box::new(act)),
            );
        }
        let head = store
            .transcript
            .get(&CellId::Activity("b1".into()))
            .unwrap()
            .clone();
        let collapsed = with_ctx(&store, |ctx| activity_layout(&head, &b1, ctx, 100));
        let drawn = rows(&collapsed);
        assert_eq!(drawn.len(), 2, "{drawn:?}");
        assert!(drawn[1].contains("Backlog (3 updates)"), "{drawn:?}");
        assert!(drawn[1].contains("#019d5f80"), "{drawn:?}");
        assert!(!drawn[1].contains("def012345678"), "{drawn:?}");
        assert!(
            collapsed
                .regions
                .iter()
                .any(|r| r.row == 1 && r.target == Target::ToggleCell(head.id.clone()))
        );

        let mut open_head = head;
        open_head.toggled = true;
        let expanded_layout = with_ctx(&store, |ctx| activity_layout(&open_head, &b1, ctx, 100));
        let open_rows = rows(&expanded_layout);
        assert_eq!(open_rows.len(), 4, "{open_rows:?}");
        assert!(
            open_rows[1].contains("B538 claimed by #019d5f80"),
            "{open_rows:?}"
        );
        assert!(
            open_rows[2].contains("Backlog B536 claimed"),
            "{open_rows:?}"
        );
        assert!(open_rows[3].contains("Backlog B537 done"), "{open_rows:?}");
        assert!(
            expanded_layout
                .regions
                .iter()
                .any(|r| r.row == 3 && r.target == Target::ToggleCell(open_head.id.clone()))
        );
    }
}
