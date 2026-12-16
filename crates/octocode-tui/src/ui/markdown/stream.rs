//! Streaming Markdown: commit the source up to the last newline, render the committed part, hold an open table in the
//! tail, and show the partial last line as plain text. `StreamCache` keeps the rows of the stable prefix (everything up
//! to the last blank line that ends a plain paragraph, heading or closed fence) so a delta renders only what follows it.

use ratatui::style::Style;

use super::inline::Row;
use super::{Options, context, render_rows, to_layout};
use crate::ui::cells::CellLayout;
use crate::ui::component::Ctx;

/// The source split for streaming.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamSplit<'a> {
    /// Complete lines: rendered as Markdown.
    pub committed: &'a str,
    /// The partial last line, and an open table held back: shown as plain text.
    pub tail: &'a str,
}

/// A fence opener or closer: `(marker char, run length)` of a line that starts (up to 3 spaces) with 3+ of one marker.
fn fence_marker(line: &str) -> Option<(char, usize)> {
    let stripped = line.trim_start_matches(' ');
    if line.len() - stripped.len() > 3 {
        return None;
    }
    let marker = stripped
        .chars()
        .next()
        .filter(|ch| matches!(ch, '`' | '~'))?;
    let run = stripped.chars().take_while(|ch| *ch == marker).count();
    (run >= 3).then_some((marker, run))
}

fn closes_fence(body: &str, open: (char, usize)) -> bool {
    fence_marker(body).is_some_and(|(marker, len)| {
        marker == open.0 && len >= open.1 && body.trim().chars().all(|ch| ch == marker)
    })
}

/// The opening line of the code fence still open at the end of `skipped`, the lines a clipped source dropped.
pub fn open_fence(skipped: &str) -> Option<&str> {
    let mut fence: Option<((char, usize), &str)> = None;
    for line in skipped.lines() {
        match fence {
            Some((open, _)) if closes_fence(line, open) => fence = None,
            Some(_) => {}
            None => fence = fence_marker(line).map(|open| (open, line)),
        }
    }
    fence.map(|(_, line)| line)
}

/// Whether `tail` inside an open code fence `open_line` is a closing-fence prefix (up to 3 spaces, then 1+ of the
/// fence's marker character and optional trailing spaces, e.g. `` ` ``, `` `` ``, `` ``` ``). Holding it back keeps
/// raw closing backticks from flashing for a frame and shrinking the cell height when `\n` closes the fence.
pub fn is_fence_closer_prefix(tail: &str, open_line: &str) -> bool {
    let Some((marker, _)) = fence_marker(open_line) else {
        return false;
    };
    let stripped = tail.trim_start_matches(' ');
    if tail.len() - stripped.len() > 3 || stripped.is_empty() {
        return false;
    }
    let ticks = stripped.chars().take_while(|ch| *ch == marker).count();
    ticks > 0 && stripped.chars().skip(ticks).all(|ch| ch == ' ')
}

/// Whether `tail` outside an open fence is an opening code fence line (` ``` ` or ` ```rust ` before its `\n`).
pub fn is_fence_opener_line(tail: &str) -> bool {
    fence_marker(tail).is_some()
}

/// Whether `committed` (outside an open fence) ends with a self-closing block (`Heading`, closed `Code`, `Rule`,
/// `Table`) without a trailing blank line, so a non-empty `tail` starts a new sibling block after one blank row.
pub fn ends_with_closed_spaced_block(committed: &str) -> bool {
    if committed.is_empty() || committed.ends_with("\n\n") || open_fence(committed).is_some() {
        return false;
    }
    let slice = match committed.rfind("\n\n") {
        Some(idx) => committed.get(idx + 2..).unwrap_or(committed),
        None => committed,
    };
    let nodes = super::ast::parse(slice, false);
    nodes.last().is_some_and(|last| {
        !last.blank_after
            && matches!(
                last.block,
                super::ast::Block::Heading { .. }
                    | super::ast::Block::Code { .. }
                    | super::ast::Block::Rule
                    | super::ast::Block::Table(_)
            )
    })
}

/// Whether a line (after stripping any blockquote `>` prefixes) looks like a GFM table row or delimiter row
/// (either leading `|` or unescaped internal `|` with at least two cells, e.g. `a | b` or `--- | ---`).
fn looks_like_table_line(body: &str) -> bool {
    let mut s = body.trim_start();
    while let Some(rest) = s.strip_prefix('>') {
        s = rest.trim_start();
    }
    if s.is_empty() {
        return false;
    }
    if s.starts_with('|') {
        return true;
    }
    // Pipe-less GFM table row: contains an unescaped `|` separating non-empty content.
    let mut escaped = false;
    for ch in s.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '|' {
            return true;
        }
    }
    false
}

/// The byte offset where an open table at the end of `committed` begins, when one is still growing.
fn open_table_start(committed: &str) -> Option<usize> {
    let mut fence: Option<(char, usize)> = None;
    let mut table_start: Option<usize> = None;
    let mut offset = 0usize;
    for line in committed.split_inclusive('\n') {
        let body = line.trim_end_matches('\n');
        if let Some(open) = fence {
            if closes_fence(body, open) {
                fence = None;
            }
        } else if let Some(opener) = fence_marker(body) {
            fence = Some(opener);
            table_start = None;
        } else if looks_like_table_line(body) {
            table_start.get_or_insert(offset);
        } else {
            table_start = None;
        }
        offset += line.len();
    }
    if fence.is_some() { None } else { table_start }
}

/// Splits `source` at its last newline; a table that ends the committed text stays in the tail until a non-table line
/// follows it.
pub fn split(source: &str) -> StreamSplit<'_> {
    let (committed, tail) = match source.rfind('\n') {
        Some(index) => (&source[..=index], &source[index + 1..]),
        None => ("", source),
    };
    match open_table_start(committed) {
        Some(start) => StreamSplit {
            committed: &source[..start],
            tail: &source[start..],
        },
        None => StreamSplit { committed, tail },
    }
}

/// A line that can only belong to a plain top-level paragraph, heading or fence line.
fn simple_line(line: &str) -> bool {
    let Some(first) = line.chars().next() else {
        return true;
    };
    if first.is_whitespace() || line.contains('|') {
        return false;
    }
    if matches!(
        first,
        '-' | '*' | '+' | '>' | '<' | '[' | '=' | ':' | '_' | '!' | '\\'
    ) {
        return false;
    }
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    !(digits > 0 && matches!(line.as_bytes().get(digits), Some(b'.' | b')')))
}

/// A line that may be a link reference definition (`[id]: url`, also inside a quote or list item).
fn may_define_reference(line: &str) -> bool {
    let rest = line.trim_start_matches(|ch: char| ch == '>' || ch.is_whitespace());
    rest.starts_with('[') && rest.contains("]:")
}

/// The byte offset just past the last blank line that ends a stable block (a plain paragraph, heading or closed
/// fence), or 0. A source that may define a link reference has no stable prefix (a definition resolves links before
/// it), and nothing after a line that may open an HTML block is stable (a comment or `<pre>` spans blank lines).
pub fn stable_boundary(source: &str) -> usize {
    if source.lines().any(may_define_reference) {
        return 0;
    }
    let mut fence: Option<(char, usize)> = None;
    let mut boundary = 0usize;
    let mut simple = true;
    let mut content = false;
    let mut offset = 0usize;
    for line in source.split_inclusive('\n') {
        if !line.ends_with('\n') {
            break;
        }
        offset += line.len();
        let body = line.trim_end_matches('\n');
        if let Some(open) = fence {
            if closes_fence(body, open) {
                fence = None;
            }
            continue;
        }
        if let Some(opener) = fence_marker(body) {
            if !body.starts_with(opener.0) {
                simple = false;
            }
            fence = Some(opener);
            content = true;
            continue;
        }
        if body.trim_start().starts_with('<') {
            break;
        }
        if body.trim().is_empty() {
            if content && simple {
                boundary = offset;
            }
            content = false;
            simple = true;
        } else {
            content = true;
            simple &= simple_line(body);
        }
    }
    boundary
}

#[derive(Debug, Clone, PartialEq)]
struct Key {
    width: u16,
    base: Style,
    options: Options,
    cwd: String,
    code_indent: String,
    hyperlinks: bool,
    theme_rev: u64,
    colors_rev: u64,
}

/// Rows of the stable prefix of a streaming source, kept across deltas.
#[derive(Default)]
pub struct StreamCache {
    key: Option<Key>,
    prefix: String,
    rows: Vec<Row>,
}

impl StreamCache {
    pub fn clear(&mut self) {
        self.key = None;
        self.prefix.clear();
        self.rows.clear();
    }
}

/// Renders `source` like `markdown::render_with`, reusing `cache` for the stable prefix. The result equals the uncached
/// render; the cache resets when the width, style, options or theme change, or the source stops extending the prefix.
pub fn render_cached(
    cache: &mut StreamCache,
    source: &str,
    ctx: &Ctx<'_>,
    width: u16,
    base: Style,
    indent: u16,
    options: &Options,
) -> CellLayout {
    let cx = context(ctx, options);
    let content = width.saturating_sub(indent).max(1);
    let key = Key {
        width: content,
        base,
        options: options.clone(),
        cwd: cx.cwd.to_string(),
        code_indent: cx.code_indent.to_string(),
        hyperlinks: cx.hyperlinks,
        theme_rev: ctx.store.app.theme_rev,
        colors_rev: ctx.store.app.colors_rev,
    };
    if cache.key.as_ref() != Some(&key) {
        cache.clear();
        cache.key = Some(key);
    }
    let boundary = stable_boundary(source);
    if boundary < cache.prefix.len() || !source.starts_with(&cache.prefix) {
        cache.prefix.clear();
        cache.rows.clear();
    }
    if boundary > cache.prefix.len() {
        let segment = &source[cache.prefix.len()..boundary];
        cache
            .rows
            .extend(render_rows(&cx, segment, content, base, options));
        cache.prefix.push_str(segment);
    }
    let mut rows = cache.rows.clone();
    rows.extend(render_rows(
        &cx,
        &source[cache.prefix.len()..],
        content,
        base,
        options,
    ));
    to_layout(rows, indent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fence_a_clipped_head_leaves_open_is_named() {
        assert_eq!(open_fence("intro\n```rust\nlet a = 1;\n"), Some("```rust"));
        assert_eq!(open_fence("```\ncode\n```\nprose\n"), None);
        assert_eq!(open_fence("~~~~\n```\nstill code\n"), Some("~~~~"));
        assert_eq!(open_fence(""), None);
    }

    #[test]
    fn commits_complete_lines_only() {
        assert_eq!(
            split("a\nb\npar"),
            StreamSplit {
                committed: "a\nb\n",
                tail: "par"
            }
        );
        assert_eq!(
            split("partial"),
            StreamSplit {
                committed: "",
                tail: "partial"
            }
        );
        assert_eq!(
            split("done\n"),
            StreamSplit {
                committed: "done\n",
                tail: ""
            }
        );
    }

    #[test]
    fn an_open_table_stays_in_the_tail() {
        let held = split("intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3");
        assert_eq!(held.committed, "intro\n\n");
        assert_eq!(held.tail, "| a | b |\n|---|---|\n| 1 | 2 |\n| 3");
        let done = split("| a |\n|---|\n| 1 |\nafter\n");
        assert_eq!(done.committed, "| a |\n|---|\n| 1 |\nafter\n");
    }

    #[test]
    fn pipes_inside_a_fence_are_not_a_table() {
        let held = split("```\n| a | b |\n");
        assert_eq!(held.committed, "```\n| a | b |\n");
        assert_eq!(held.tail, "");
    }

    #[test]
    fn boundary_is_the_last_blank_line_after_a_plain_block() {
        let text = "para one\n\n# head\n\npara tw";
        assert_eq!(stable_boundary(text), "para one\n\n# head\n\n".len());
        assert_eq!(stable_boundary("one line\nstill going"), 0);
        assert_eq!(stable_boundary("```\ncode\n\nmore\n"), 0);
        assert_eq!(
            stable_boundary("```\ncode\n```\n\nafter"),
            "```\ncode\n```\n\n".len()
        );
    }

    #[test]
    fn reference_definitions_and_html_blocks_stop_the_stable_prefix() {
        // A definition after the prefix would turn `[foo]` in the prefix into a link.
        assert_eq!(
            stable_boundary("see [foo] here\n\nmore\n\n[foo]: https://x.dev\n"),
            0
        );
        assert_eq!(stable_boundary("a\n\n> [foo]: https://x.dev\n\nb\n\n"), 0);
        // A comment spans blank lines: nothing after its first line is stable.
        let source = "intro\n\n<!--\n\ninside\n\n-->\n\nafter\n\n";
        assert_eq!(stable_boundary(source), "intro\n\n".len());
    }

    #[test]
    fn lists_quotes_and_tables_are_never_split() {
        assert_eq!(stable_boundary("- a\n\n- b\n\n"), 0);
        assert_eq!(stable_boundary("> q\n\ntext\n\n"), "> q\n\ntext\n\n".len());
        assert_eq!(stable_boundary("| a |\n|---|\n| 1 |\n\n"), 0);
        assert_eq!(stable_boundary("1. a\n\n   b\n\n"), 0);
    }
}
