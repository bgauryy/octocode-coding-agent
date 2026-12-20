//! Inline content: rows that carry link spans, inline trees flattened to styled pieces, and word wrapping that keeps
//! each link's column range on every row it wraps onto.

use crate::ui::design::Stress as _;
use std::sync::Arc;

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use super::Cx;
use super::ast::Inline;
use super::linkify::{self, Segment};
use crate::text::wrap::wrap_line_with_breaks;
use crate::text::{RowBreak, WrapOptions, line_width};
use crate::theme::Token;

/// A link's columns on one row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkSpan {
    pub col: u16,
    pub width: u16,
    pub url: Arc<str>,
}

/// The `[copy]` button of a code fence's header row: its columns and the raw code a click copies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopySpan {
    pub col: u16,
    pub width: u16,
    pub code: Arc<str>,
}

/// One drawn row: styled spans plus the links on it and whether it is a soft-wrap continuation.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Row {
    pub spans: Vec<Span<'static>>,
    pub links: Vec<LinkSpan>,
    pub row_break: RowBreak,
    /// A code fence's header row: its `[copy]` button. The row is chrome, not text, when copying a selection.
    pub copy: Option<CopySpan>,
    /// Whether this row is non-content chrome (e.g., a narrow code fence header without `[copy]`) omitted when copying.
    pub opaque: bool,
}

impl Row {
    pub fn plain(text: impl Into<String>, style: Style) -> Self {
        Self {
            spans: vec![Span::styled(text.into(), style)],
            links: Vec::new(),
            row_break: RowBreak::Hard,
            copy: None,
            opaque: false,
        }
    }

    pub fn is_blank(&self) -> bool {
        self.spans.iter().all(|span| span.content.is_empty())
    }

    pub fn width(&self) -> usize {
        line_width(&Line::from(self.spans.clone()))
    }

    /// The row after `prefix` (links shift right by the prefix width).
    pub fn prefixed(mut self, prefix: &[Span<'static>]) -> Self {
        let shift = u16::try_from(line_width(&Line::from(prefix.to_vec()))).unwrap_or(u16::MAX);
        let mut spans = prefix.to_vec();
        spans.append(&mut self.spans);
        self.spans = spans;
        for link in &mut self.links {
            link.col = link.col.saturating_add(shift);
        }
        self
    }

    /// Patches `style` over every span.
    pub fn over(mut self, style: Style) -> Self {
        for span in &mut self.spans {
            span.style = span.style.patch(style);
        }
        self
    }
}

/// A styled run of one inline source.
#[derive(Debug, Clone)]
pub struct Piece {
    pub text: String,
    pub style: Style,
    pub link: Option<usize>,
}

/// Flattened inline content: pieces plus the distinct link targets they refer to.
#[derive(Debug, Clone, Default)]
pub struct Flat {
    pub pieces: Vec<Piece>,
    pub links: Vec<Arc<str>>,
}

impl Flat {
    pub fn text(&self) -> String {
        self.pieces
            .iter()
            .map(|piece| piece.text.as_str())
            .collect()
    }

    fn link_target(&mut self, url: Option<String>) -> Option<usize> {
        let destination = linkify::safe_destination(&url?)?;
        let index = self
            .links
            .iter()
            .position(|existing| existing.as_ref() == destination)
            .unwrap_or_else(|| {
                self.links.push(Arc::from(destination.as_str()));
                self.links.len() - 1
            });
        Some(index)
    }

    fn push(&mut self, text: &str, style: Style, link: Option<usize>) {
        if text.is_empty() {
            return;
        }
        if let Some(last) = self.pieces.last_mut()
            && last.style == style
            && last.link == link
        {
            last.text.push_str(text);
            return;
        }
        self.pieces.push(Piece {
            text: text.to_string(),
            style,
            link,
        });
    }
}

fn plain_text(inlines: &[Inline]) -> String {
    let mut out = String::new();
    for inline in inlines {
        match inline {
            Inline::Text(text) | Inline::Plain(text) | Inline::Code(text) => out.push_str(text),
            Inline::Strong(children)
            | Inline::Em(children)
            | Inline::Del(children)
            | Inline::Image(children)
            | Inline::Link { children, .. } => out.push_str(&plain_text(children)),
            Inline::Break => out.push('\n'),
        }
    }
    out
}

/// Flattens `inlines` over `base`.
pub fn flatten(cx: &Cx<'_>, inlines: &[Inline], base: Style) -> Flat {
    let mut flat = Flat::default();
    walk(cx, &mut flat, inlines, base, None);
    flat
}

fn walk(cx: &Cx<'_>, flat: &mut Flat, inlines: &[Inline], style: Style, link: Option<usize>) {
    let theme = cx.theme;
    for inline in inlines {
        match inline {
            Inline::Plain(text) => flat.push(text, style, link),
            Inline::Text(text) => {
                if link.is_some() {
                    flat.push(text, style, link);
                    continue;
                }
                for segment in linkify::segments(text) {
                    match segment {
                        Segment::Plain(range) => flat.push(&text[range], style, None),
                        Segment::Url { range, href } => {
                            let shown = &text[range];
                            let reference = linkify::markdown_reference_url(&href, cx.cwd, cx.home);
                            let resolved = reference.is_some();
                            let target = flat.link_target(reference);
                            let link_style = style
                                .patch(theme.style(Token::MdLink))
                                .emphasize(crate::ui::design::Emphasis::Underline);
                            flat.push(shown, link_style, target);
                            push_href_suffix(cx, flat, style, shown, &href, resolved);
                        }
                        Segment::File(reference) => {
                            let target = flat.link_target(linkify::file_reference_url(
                                &reference.path,
                                cx.cwd,
                                cx.home,
                                reference.line,
                                reference.column,
                            ));
                            flat.push(
                                &text[reference.range],
                                style.patch(theme.style(Token::MdLink)),
                                target,
                            );
                        }
                    }
                }
            }
            Inline::Code(code) => {
                let target = if link.is_none() {
                    flat.link_target(linkify::code_span_url(code, cx.cwd, cx.home))
                } else {
                    link
                };
                flat.push(
                    code,
                    style.patch(theme.style(Token::MdCode)),
                    target.or(link),
                );
            }
            Inline::Strong(children) => {
                walk(
                    cx,
                    flat,
                    children,
                    style.emphasize(crate::ui::design::Emphasis::Strong),
                    link,
                );
            }
            Inline::Em(children) => walk(
                cx,
                flat,
                children,
                style.emphasize(crate::ui::design::Emphasis::Italic),
                link,
            ),
            Inline::Del(children) => walk(
                cx,
                flat,
                children,
                style.emphasize(crate::ui::design::Emphasis::Strike),
                link,
            ),
            Inline::Image(children) => walk(cx, flat, children, style, link),
            Inline::Break => flat.push("\n", style, link),
            Inline::Link { href, children } => {
                let reference = linkify::markdown_reference_url(href, cx.cwd, cx.home);
                let resolved = reference.is_some();
                let target = flat.link_target(reference);
                let link_style = style
                    .patch(theme.style(Token::MdLink))
                    .emphasize(crate::ui::design::Emphasis::Underline);
                walk(cx, flat, children, link_style, target.or(link));
                push_href_suffix(cx, flat, style, &plain_text(children), href, resolved);
            }
        }
    }
}

/// ` (href)` after a link's text, as the Node renderer prints it: when the terminal shows no OSC 8 links or the target
/// resolves to no URL (`#anchor`), and the text is not the target itself (or the target without `mailto:`).
fn push_href_suffix(
    cx: &Cx<'_>,
    flat: &mut Flat,
    style: Style,
    text: &str,
    href: &str,
    resolved: bool,
) {
    if cx.hyperlinks && resolved {
        return;
    }
    let without_mailto = href.strip_prefix("mailto:").unwrap_or(href);
    if text != href && text != without_mailto {
        flat.push(
            &format!(" ({href})"),
            style.patch(cx.theme.style(Token::MdLinkUrl)),
            None,
        );
    }
}

/// The link of every source character, in order: the side table `wrap` reads rows against. The wrapper only
/// carries styled text, and it only ever drops whitespace at a break, so each wrapped character is found again
/// by walking the source forward.
fn char_links(flat: &Flat) -> Vec<(char, Option<usize>)> {
    flat.pieces
        .iter()
        .flat_map(|piece| piece.text.chars().map(|ch| (ch, piece.link)))
        .collect()
}

/// Wraps `flat` to `width` cells. Always returns at least one row.
pub fn wrap(flat: &Flat, width: u16) -> Vec<Row> {
    let spans: Vec<Span<'static>> = flat
        .pieces
        .iter()
        .map(|piece| Span::styled(piece.text.clone(), piece.style))
        .collect();
    let source = char_links(flat);
    let mut cursor = 0usize;
    wrap_line_with_breaks(&Line::from(spans), width.max(1), &WrapOptions::default())
        .into_iter()
        .map(|(line, brk)| {
            let mut row = decode(&line, &source, &mut cursor, &flat.links);
            row.row_break = brk;
            row
        })
        .collect()
}

/// A wrapped line as a `Row`: its spans, and a `LinkSpan` for each run of columns whose source characters share a
/// link. `cursor` is how far into `source` earlier rows read.
fn decode(
    line: &Line<'static>,
    source: &[(char, Option<usize>)],
    cursor: &mut usize,
    links: &[Arc<str>],
) -> Row {
    let mut row = Row::default();
    let mut col = 0u16;
    let mut open: Option<(usize, u16)> = None;
    let close = |row: &mut Row, open: &mut Option<(usize, u16)>, end: u16| {
        if let Some((index, start)) = open.take()
            && let Some(url) = links.get(index)
            && end > start
        {
            row.links.push(LinkSpan {
                col: start,
                width: end - start,
                url: url.clone(),
            });
        }
    };
    for span in &line.spans {
        for ch in span.content.chars() {
            let found = source[*cursor..].iter().position(|(c, _)| *c == ch);
            let link = found.and_then(|offset| {
                let at = *cursor + offset;
                *cursor = at + 1;
                source[at].1
            });
            debug_assert!(found.is_some(), "wrapped text left the source: {ch:?}");
            match (link, open) {
                (Some(new), Some((current, _))) if new == current => {}
                (Some(new), _) => {
                    close(&mut row, &mut open, col);
                    open = Some((new, col));
                }
                (None, _) => close(&mut row, &mut open, col),
            }
            let width = u16::try_from(crate::text::str_width(ch.encode_utf8(&mut [0; 4])))
                .unwrap_or(u16::MAX);
            col = col.saturating_add(width);
        }
        row.spans
            .push(Span::styled(span.content.to_string(), span.style));
    }
    close(&mut row, &mut open, col);
    row
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row_text(row: &Row) -> String {
        row.spans.iter().map(|span| span.content.as_ref()).collect()
    }

    fn flat_of(text: &str, link: Option<usize>) -> Flat {
        let mut flat = Flat::default();
        flat.links.push(Arc::from("https://x.dev/"));
        flat.pieces.push(Piece {
            text: text.to_string(),
            style: Style::default(),
            link,
        });
        flat
    }

    #[test]
    fn links_survive_wrapping_with_per_row_columns() {
        let mut flat = flat_of("see ", None);
        flat.pieces.push(Piece {
            text: "the linked words here".into(),
            style: Style::default().emphasize(crate::ui::design::Emphasis::Underline),
            link: Some(0),
        });
        let rows = wrap(&flat, 12);
        assert!(rows.len() >= 2);
        let first = &rows[0];
        assert_eq!(first.links.len(), 1);
        assert_eq!(first.links[0].col, 4);
        for row in &rows {
            for span in &row.spans {
                assert!(span.style.underline_color.is_none());
            }
            for link in &row.links {
                assert!(usize::from(link.col + link.width) <= row.width());
            }
        }
        let linked: String = rows
            .iter()
            .flat_map(|row| {
                row.links.iter().map(|link| {
                    let text = row_text(row);
                    text.chars()
                        .skip(usize::from(link.col))
                        .take(usize::from(link.width))
                        .collect::<String>()
                })
            })
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(linked, "the linked words here");
    }

    #[test]
    fn prefixing_shifts_links() {
        let flat = flat_of("abc", Some(0));
        let row = wrap(&flat, 10).remove(0).prefixed(&[Span::raw("  ")]);
        assert_eq!(row.links[0].col, 2);
        assert_eq!(row_text(&row), "  abc");
    }

    #[test]
    fn wide_characters_get_wide_link_columns() {
        let flat = flat_of("日本語", Some(0));
        let row = wrap(&flat, 20).remove(0);
        assert_eq!(row.links[0].width, 6);
    }
}
