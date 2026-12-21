//! Markdown to cell layout: headings, emphasis, lists, quotes and alerts, code fences (highlighted), tables (line-based
//! water-fill, not the `Table` widget), rules and links, ported from `packages/tui/src/components/markdown/*.ts`.
//!
//! The source is sanitized (`text/sanitize.rs`), tabs become three spaces, `pulldown-cmark`
//! parses it (`ast.rs`), and each block renders to rows of styled spans that know their link columns (`inline.rs`).
//! Links become `Target::Link` regions in cell coordinates; the transcript writes OSC 8 for them when the host says the
//! terminal supports it, and without OSC 8 a link whose text differs from its target reads `text (href)`.
//! Mermaid fences draw as Unicode diagrams (`mermaid/`) when they parse and fit the width, else as code; LaTeX fences
//! draw as code. `stream.rs` is the streaming split and cache;
//! `highlight.rs` is syntect.

mod ast;
pub mod highlight;
mod inline;
pub mod linkify;
pub mod stream;
mod table;

use crate::ui::design::Stress as _;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use self::ast::{AlertKind, Block, BlockNode, Item, List};
use self::inline::{Row, flatten, wrap};
use crate::text::{WrapOptions, line_width, str_width};
use crate::theme::{Theme, Token, glyphs};
use crate::ui::cells::{CellLayout, CellRegion};
use crate::ui::component::Ctx;
use crate::ui::interact::{HoverStyle, Target};
use crate::ui::mermaid;

use crate::text::sanitize_terminal_text;

/// How a Markdown source is rendered beyond width and base style.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Options {
    /// Keep the source list markers (`1.`, `2)`, `*`) and task boxes (`[x]`): user messages.
    pub preserve_markers: bool,
    /// Keep backslash escapes as written: user messages.
    pub preserve_escapes: bool,
    /// Resolve relative references against this directory instead of the session's.
    pub cwd: Option<String>,
    /// Code-block indent instead of the host setting `markdown.codeBlockIndent`.
    pub code_indent: Option<String>,
    /// Draw `mermaid` fences as code: a streaming reply and thinking text show raw source until the reply is final.
    pub plain_diagrams: bool,
}

/// What the block renderers read.
pub(crate) struct Cx<'a> {
    pub theme: &'a Theme,
    pub theme_rev: u64,
    pub cwd: &'a str,
    pub home: Option<&'a str>,
    pub hyperlinks: bool,
    pub code_indent: &'a str,
    pub preserve_markers: bool,
    /// Draw `mermaid` fences as diagrams (the host setting is on and the text is final).
    pub diagrams: bool,
}

/// Renders `source` at `width` with `base` as the paragraph style and `indent` cells on the left.
pub fn render(source: &str, ctx: &Ctx<'_>, width: u16, base: Style, indent: u16) -> CellLayout {
    render_with(source, ctx, width, base, indent, &Options::default())
}

/// `render` with explicit options.
pub fn render_with(
    source: &str,
    ctx: &Ctx<'_>,
    width: u16,
    base: Style,
    indent: u16,
    options: &Options,
) -> CellLayout {
    let cx = context(ctx, options);
    let content = width.saturating_sub(indent).max(1);
    let rows = render_rows(&cx, source, content, base, options);
    to_layout(rows, indent)
}

/// The renderer context for one `render` call.
pub(crate) fn context<'a>(ctx: &'a Ctx<'_>, options: &'a Options) -> Cx<'a> {
    let session = &ctx.store.session;
    Cx {
        theme: ctx.theme,
        theme_rev: ctx.store.app.theme_rev,
        cwd: options.cwd.as_deref().unwrap_or_else(|| session.cwd()),
        home: session.meta.home.as_deref(),
        hyperlinks: session.meta.terminal.hyperlinks,
        code_indent: options
            .code_indent
            .as_deref()
            .unwrap_or(&session.meta.settings.code_block_indent),
        preserve_markers: options.preserve_markers,
        diagrams: !options.plain_diagrams && session.meta.settings.mermaid_rendering != "off",
    }
}

/// Sanitizes, expands tabs, parses and renders `source` to rows at `width`.
pub(crate) fn render_rows(
    cx: &Cx<'_>,
    source: &str,
    width: u16,
    base: Style,
    options: &Options,
) -> Vec<Row> {
    let clean = sanitize_terminal_text(source);
    if clean.trim().is_empty() {
        return Vec::new();
    }
    let text = crate::text::expand_tabs(&clean, crate::text::TAB_STOP);
    let nodes = ast::parse(&text, options.preserve_escapes);
    blocks(cx, &nodes, width, base, true, true)
}

pub(crate) fn to_layout(rows: Vec<Row>, indent: u16) -> CellLayout {
    let mut layout = CellLayout::default();
    append_rows(&mut layout, rows, indent);
    layout
}

/// Appends `rows` below what `layout` already holds, `indent` cells in, with their links and copy buttons.
pub(crate) fn append_rows(layout: &mut CellLayout, rows: Vec<Row>, indent: u16) {
    let pad = (indent > 0).then(|| Span::raw(" ".repeat(usize::from(indent))));
    let first = layout.lines.len();
    for (index, row) in rows.into_iter().enumerate() {
        let index = first + index;
        for link in &row.links {
            layout.push_region(CellRegion {
                row: index,
                col: link.col.saturating_add(indent),
                width: link.width,
                target: Target::Link {
                    url: link.url.to_string(),
                },
                hover: HoverStyle::Underline,
                tooltip: None,
            });
        }
        let mut spans = Vec::with_capacity(row.spans.len() + 1);
        spans.extend(pad.clone());
        spans.extend(row.spans);
        if let Some(copy) = &row.copy {
            layout.push_region(CellRegion {
                row: index,
                col: copy.col.saturating_add(indent),
                width: copy.width,
                target: Target::CopyCode(std::sync::Arc::clone(&copy.code)),
                hover: HoverStyle::Underline,
                tooltip: None,
            });
            layout.opaque_rows.push(index);
        } else if row.opaque {
            layout.opaque_rows.push(index);
        }
        layout.lines.push(Line::from(spans));
        layout.breaks.push(row.row_break);
    }
}

fn emits_blank(block: &Block) -> bool {
    !matches!(block, Block::List(_) | Block::Html(_))
}

/// Renders sibling blocks with the Node spacing: one blank row where a blank source line follows a block, and after
/// every block that adds its own spacing (not before a list that follows a paragraph) when `auto_blank`.
fn blocks(
    cx: &Cx<'_>,
    nodes: &[BlockNode],
    width: u16,
    base: Style,
    auto_blank: bool,
    trailing: bool,
) -> Vec<Row> {
    let mut rows = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        rows.extend(block(cx, &node.block, width, base));
        let blank = match nodes.get(index + 1) {
            Some(next) => {
                node.blank_after
                    || (auto_blank
                        && emits_blank(&node.block)
                        && !(matches!(node.block, Block::Paragraph(_))
                            && matches!(next.block, Block::List(_))))
            }
            None => trailing && node.blank_after,
        };
        if blank {
            rows.push(Row::default());
        }
    }
    rows
}

fn block(cx: &Cx<'_>, block: &Block, width: u16, base: Style) -> Vec<Row> {
    let theme = cx.theme;
    match block {
        Block::Heading { level, inline } => {
            let style = match level {
                1 => theme
                    .bold(Token::MdHeading)
                    .emphasize(crate::ui::design::Emphasis::Underline),
                2 => theme.bold(Token::MdHeading),
                _ => base.emphasize(crate::ui::design::Emphasis::Strong),
            };
            wrap(&flatten(cx, inline, style), width)
        }
        Block::Paragraph(inline) => wrap(&flatten(cx, inline, base), width),
        Block::Code { lang, text } => code(cx, lang.as_deref(), text, width),
        Block::List(list) => list_rows(cx, list, 0, width, base),
        Block::Table(table) => table::render(cx, table, width, base),
        Block::Quote { alert, children } => quote(cx, *alert, children, width),
        Block::Rule => vec![Row::plain(
            crate::theme::glyphs::set()
                .rule
                .repeat(usize::from(width).min(80)),
            theme.style(Token::MdHr),
        )],
        Block::Html(raw) | Block::Latex(raw) => {
            crate::text::wrap::wrap_plain_with_breaks(raw, base, width, &WrapOptions::default())
                .into_iter()
                .map(|(line, row_break)| Row {
                    spans: line.spans,
                    links: Vec::new(),
                    row_break,
                    copy: None,
                    opaque: false,
                })
                .collect()
        }
    }
}

/// The first word of the info string (`ts title=x` gives `ts`).
fn language_label(info: &str) -> &str {
    info.trim()
        .split(|ch: char| ch.is_whitespace() || ch == '{' || ch == ',')
        .next()
        .unwrap_or("")
}

/// Whether the info string's first whitespace-separated word is `mermaid` (case-insensitive).
fn is_mermaid(info: Option<&str>) -> bool {
    info.and_then(|info| info.split_whitespace().next())
        .is_some_and(|word| word.eq_ignore_ascii_case("mermaid"))
}

/// Diagrams kept by `diagram`, most recent last (preserved for B605's art-cache tests).
#[cfg(test)]
const DIAGRAM_CACHE: usize = 32;

#[cfg(test)]
struct Diagram {
    hash: u64,
    ascii: bool,
    source: String,
    art: Option<std::rc::Rc<mermaid::Art>>,
}

#[cfg(test)]
thread_local! {
    static DIAGRAMS: std::cell::RefCell<std::collections::VecDeque<Diagram>> =
        const { std::cell::RefCell::new(std::collections::VecDeque::new()) };
}

#[cfg(test)]
fn diagram(source: &str) -> Option<std::rc::Rc<mermaid::Art>> {
    let hash = mermaid_hash(source);
    let ascii = glyphs::set().is_ascii();
    DIAGRAMS.with(|cell| {
        let mut kept = cell.borrow_mut();
        let found = kept
            .iter()
            .position(|entry| entry.hash == hash && entry.ascii == ascii && entry.source == source);
        if let Some(at) = found {
            let entry = kept.remove(at)?;
            let art = entry.art.clone();
            kept.push_back(entry);
            return art;
        }
        let art = mermaid::render(source).map(std::rc::Rc::new);
        if kept.len() == DIAGRAM_CACHE {
            kept.pop_front();
        }
        kept.push_back(Diagram {
            hash,
            ascii,
            source: source.to_string(),
            art: art.clone(),
        });
        art
    })
}

thread_local! {
    static MERMAID_CACHE: std::cell::RefCell<crate::ui::rich::BlockCache> =
        std::cell::RefCell::new(crate::ui::rich::BlockCache::default());
}

fn mermaid_hash(source: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    source.hash(&mut hasher);
    hasher.finish()
}

fn warning_row(cx: &Cx<'_>, warnings: &[String]) -> Row {
    let more = warnings.len().saturating_sub(1);
    let suffix = if more > 0 {
        format!(" (+{more} more)")
    } else {
        String::new()
    };
    Row::plain(
        format!("Mermaid diagram not rendered: {}{suffix}", warnings[0]),
        cx.theme.style(Token::Warning),
    )
}

fn code(cx: &Cx<'_>, info: Option<&str>, text: &str, width: u16) -> Vec<Row> {
    if cx.diagrams && is_mermaid(info) {
        let key = (
            mermaid_hash(text),
            width,
            cx.theme_rev,
            glyphs::set().is_ascii(),
        );
        if let Some(cached) = MERMAID_CACHE.with(|cell| {
            cell.borrow_mut()
                .get_mermaid(key)
                .map(<[Line<'static>]>::to_vec)
        }) {
            return cached
                .into_iter()
                .map(|line| Row {
                    spans: line.spans,
                    links: Vec::new(),
                    ..Row::default()
                })
                .collect();
        }
        if let Some(art) = mermaid::with_max_width(usize::from(width), || mermaid::render(text)) {
            if art.width <= usize::from(width) && art.warnings.is_empty() {
                let rows = diagram_rows(cx, &art);
                let lines: Vec<Line<'static>> =
                    rows.iter().map(|r| Line::from(r.spans.clone())).collect();
                MERMAID_CACHE.with(|cell| cell.borrow_mut().insert_mermaid(key, lines));
                return rows;
            }
            let mut rows = Vec::new();
            if art.width > usize::from(width) {
                rows.push(Row::plain(
                    format!(
                        "(diagram wider than {width} cols {} showing source)",
                        glyphs::set().em_dash
                    ),
                    cx.theme.style(Token::Dim),
                ));
            }
            rows.extend(code_fence(cx, info, text, width));
            if !art.warnings.is_empty() {
                rows.push(warning_row(cx, &art.warnings));
            }
            return rows;
        }
    }
    code_fence(cx, info, text, width)
}

fn diagram_rows(cx: &Cx<'_>, art: &mermaid::Art) -> Vec<Row> {
    let theme = cx.theme;
    art.styled
        .iter()
        .map(|spans| Row {
            spans: spans
                .iter()
                .map(|span| {
                    let style = match span.cls {
                        mermaid::Cls::Border => theme.style(Token::BorderMuted),
                        mermaid::Cls::Text => theme.style(Token::Text),
                        mermaid::Cls::Edge => theme.style(Token::Accent),
                        mermaid::Cls::EdgeLabel => theme.style(Token::Muted),
                        mermaid::Cls::None => Style::default(),
                    };
                    Span::styled(span.text.clone(), style)
                })
                .collect(),
            links: Vec::new(),
            ..Row::default()
        })
        .collect()
}

fn code_fence(cx: &Cx<'_>, info: Option<&str>, text: &str, width: u16) -> Vec<Row> {
    let theme = cx.theme;
    let indent = Span::raw(cx.code_indent.to_string());
    let mut rows = Vec::new();
    let lang = info.map(language_label).filter(|lang| !lang.is_empty());
    // The header row: the language on the left (dim), `[copy]` right-aligned when the width allows.
    let button = "[copy]";
    let button_width = str_width(button);
    let label_width = str_width(cx.code_indent) + lang.map_or(0, str_width);
    let fits = usize::from(width) >= label_width + button_width + usize::from(lang.is_some());
    if lang.is_some() || fits {
        let mut spans = vec![indent.clone()];
        if let Some(lang) = lang {
            spans.push(Span::styled(lang.to_string(), theme.style(Token::Dim)));
        }
        let mut copy = None;
        if fits {
            let gap = usize::from(width) - label_width - button_width;
            // When a language label is present, a dim rule ties the label to `[copy]` instead of leaving
            // `[copy]` floating in empty space; unnamed fences keep a clean right-aligned `[copy]`.
            if lang.is_some() && gap >= 4 {
                let rule = crate::theme::glyphs::set().rule.repeat(gap - 2);
                spans.push(Span::raw(" "));
                spans.push(Span::styled(rule, theme.style(Token::Dim)));
                spans.push(Span::raw(" "));
            } else {
                spans.push(Span::raw(" ".repeat(gap)));
            }
            spans.push(Span::styled(button, theme.style(Token::Dim)));
            copy = Some(super::markdown::inline::CopySpan {
                col: u16::try_from(usize::from(width) - button_width).unwrap_or(u16::MAX),
                width: u16::try_from(button_width).unwrap_or(6),
                code: text.into(),
            });
        }
        rows.push(Row {
            spans,
            copy,
            opaque: true,
            ..Row::default()
        });
    }
    let code_width = usize::from(width)
        .saturating_sub(str_width(cx.code_indent))
        .max(1);
    let styled = highlight::highlight_lines(text, lang.unwrap_or(""), theme);
    let sources: Vec<&str> = text.split('\n').collect();
    for (index, line) in styled.into_iter().enumerate() {
        if line_width(&line) <= code_width {
            let mut spans = vec![indent.clone()];
            spans.extend(line.spans);
            rows.push(Row {
                spans,
                links: Vec::new(),
                ..Row::default()
            });
            continue;
        }
        let source = sources.get(index).copied().unwrap_or("");
        let leading = source.chars().take_while(|ch| *ch == ' ').count();
        let hang = leading.min(code_width / 2);
        let (body, prefix) = if hang == 0 {
            (line, vec![indent.clone()])
        } else {
            (
                drop_cells(&line, hang),
                vec![indent.clone(), Span::raw(" ".repeat(hang))],
            )
        };
        let inner = u16::try_from(code_width.saturating_sub(hang).max(1)).unwrap_or(u16::MAX);
        for (part, row_break) in
            crate::text::wrap::wrap_line_with_breaks(&body, inner, &WrapOptions::default())
        {
            let mut spans = prefix.clone();
            spans.extend(part.spans);
            rows.push(Row {
                spans,
                links: Vec::new(),
                row_break,
                copy: None,
                opaque: false,
            });
        }
    }
    rows
}

/// `line` without its first `count` cells (spaces).
fn drop_cells(line: &Line<'static>, count: usize) -> Line<'static> {
    let mut left = count;
    let mut spans = Vec::new();
    for span in &line.spans {
        if left == 0 {
            spans.push(span.clone());
            continue;
        }
        let width = str_width(&span.content);
        if width <= left {
            left -= width;
            continue;
        }
        let rest: String = span.content.chars().skip(left).collect();
        left = 0;
        spans.push(Span::styled(rest, span.style));
    }
    Line::from(spans)
}

fn alert_style(theme: &Theme, kind: AlertKind) -> Style {
    theme.style(match kind {
        AlertKind::Note => Token::Accent,
        AlertKind::Tip => Token::Success,
        AlertKind::Important => Token::MdHeading,
        AlertKind::Warning => Token::Warning,
        AlertKind::Caution => Token::Error,
    })
}

fn alert_label(kind: AlertKind) -> String {
    let set = crate::theme::glyphs::set();
    match kind {
        AlertKind::Note => format!("{} Note", set.alert_note),
        AlertKind::Tip => format!("{} Tip", set.alert_tip),
        AlertKind::Important => format!("{} Important", set.alert_important),
        AlertKind::Warning => format!("{} Warning", set.warning),
        AlertKind::Caution => format!("{} Caution", crate::theme::glyphs::set().alert_caution),
    }
}

fn quote(cx: &Cx<'_>, alert: Option<AlertKind>, children: &[BlockNode], width: u16) -> Vec<Row> {
    let theme = cx.theme;
    let content = width.saturating_sub(2).max(1);
    let (base, bar) = match alert {
        Some(kind) => (
            Style::default(),
            (
                format!("{} ", glyphs::set().bar_heavy),
                alert_style(theme, kind),
            ),
        ),
        None => (
            theme
                .style(Token::MdQuote)
                .emphasize(crate::ui::design::Emphasis::Italic),
            (
                format!("{} ", glyphs::set().border_v),
                theme.style(Token::MdQuoteBorder),
            ),
        ),
    };
    let mut rows = Vec::new();
    if let Some(kind) = alert {
        rows.push(Row::plain(
            alert_label(kind),
            alert_style(theme, kind).emphasize(crate::ui::design::Emphasis::Strong),
        ));
    }
    rows.extend(blocks(cx, children, content, base, true, false));
    while rows.last().is_some_and(Row::is_blank) {
        rows.pop();
    }
    let prefix = [Span::styled(bar.0, bar.1)];
    rows.into_iter().map(|row| row.prefixed(&prefix)).collect()
}

fn list_rows(cx: &Cx<'_>, list: &List, depth: usize, width: u16, base: Style) -> Vec<Row> {
    let theme = cx.theme;
    let indent = "    ".repeat(depth);
    let preserve = cx.preserve_markers;
    let mut rows = Vec::new();
    for (index, item) in list.items.iter().enumerate() {
        let marker = item_marker(list, item, index, preserve);
        let first: Vec<Span<'static>> = vec![
            Span::raw(indent.clone()),
            Span::styled(
                marker.clone(),
                theme.style(if !preserve && item.task == Some(true) {
                    Token::Success
                } else {
                    Token::MdListBullet
                }),
            ),
        ];
        let continuation: Vec<Span<'static>> = vec![Span::raw(
            " ".repeat(str_width(&indent) + str_width(&marker)),
        )];
        let item_width = usize::from(width)
            .saturating_sub(str_width(&indent) + str_width(&marker))
            .max(1);
        let item_width = u16::try_from(item_width).unwrap_or(u16::MAX);
        let done = item.task == Some(true) && !preserve;
        let mut any = false;
        for (child_index, child) in item.children.iter().enumerate() {
            if let Block::List(nested) = &child.block {
                rows.extend(list_rows(cx, nested, depth + 1, width, base));
                any = true;
                continue;
            }
            for row in block(cx, &child.block, item_width, base) {
                let row = if done && !row.is_blank() {
                    row.over(Style::default().emphasize(crate::ui::design::Emphasis::Strike))
                } else {
                    row
                };
                rows.push(row.prefixed(if any { &continuation } else { &first }));
                any = true;
            }
            if child.blank_after && child_index + 1 < item.children.len() {
                rows.push(Row::default().prefixed(if any { &continuation } else { &first }));
                any = true;
            }
        }
        if !any {
            rows.push(Row::default().prefixed(&first));
            any = true;
        }
        if item.spaced && index + 1 < list.items.len() {
            rows.push(Row::default().prefixed(if any { &continuation } else { &first }));
        }
        if list.loose && index + 1 < list.items.len() {
            rows.push(Row::default());
        }
    }
    rows
}

/// The marker text of one item: bullet or number, then a task box.
fn item_marker(list: &List, item: &Item, index: usize, preserve: bool) -> String {
    let bullet = if list.ordered {
        match (&item.marker, preserve) {
            (Some(marker), true) => format!("{marker} "),
            _ => format!("{}. ", list.start + index as u64),
        }
    } else {
        match (&item.marker, preserve) {
            (Some(marker), true) => format!("{marker} "),
            _ => "- ".to_string(),
        }
    };
    let Some(checked) = item.task else {
        return bullet;
    };
    let task = if preserve {
        format!("[{}] ", if checked { "x" } else { " " })
    } else {
        format!("{} ", super::design::checkbox(checked))
    };
    if !preserve && !list.ordered {
        task
    } else {
        bullet + &task
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod v14_mermaid_tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use crate::ui::component::Ctx;
    use std::time::Instant;

    #[test]
    fn v14_wide_mermaid_allocates_zero_canvas_bytes_and_shows_dim_header() {
        let mut store = Store::new();
        store.session.meta.settings.mermaid_rendering = "ascii".into();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        // Build a wide horizontal flowchart (> 200 cols).
        let wide = "```mermaid\ngraph LR\n  A[VeryLongServiceNameOne] --> B[VeryLongServiceNameTwo] --> C[VeryLongServiceNameThree] --> D[VeryLongServiceNameFour] --> E[VeryLongServiceNameFive] --> F[VeryLongServiceNameSix]\n```";
        let layout = render(wide, &ctx, 80, Style::default(), 0);
        assert_eq!(
            mermaid::last_allocated_bytes(),
            0,
            "Mermaid diagram wider than max_width must allocate 0 Canvas bytes"
        );
        let first_text: String = layout.lines[0]
            .spans
            .iter()
            .map(|s| s.content.as_ref())
            .collect();
        assert!(
            first_text.contains("(diagram wider than 80 cols")
                && first_text.contains("showing source)"),
            "expected dim fallback header, got: {first_text:?}"
        );
    }
}
