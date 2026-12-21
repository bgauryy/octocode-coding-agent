//! Streaming Markdown: commit the source up to the last newline, render the committed part, hold an open table in the
//! tail, and show the partial last line as plain text. `StreamCache` keeps the rows of the stable prefix (everything up
//! to the last blank line that ends a plain paragraph, heading or closed fence) so a delta renders only what follows it.

#[cfg(test)]
use std::sync::Arc;

use ratatui::style::Style;

#[cfg(test)]
use super::inline::Row;
use super::{Options, append_rows, context, render_rows};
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
#[cfg(test)]
pub fn stable_boundary(source: &str) -> usize {
    let mut scan = Scan::default();
    scan.advance(source);
    scan.boundary(source)
}

/// The `stable_boundary` scan of a source's complete lines, resumed where it stopped as the source grows.
#[derive(Debug, Clone)]
struct Scan {
    /// Bytes of complete lines scanned.
    scanned: usize,
    /// The fence a scanned line opened and none closed yet.
    fence: Option<(char, usize)>,
    boundary: usize,
    /// The block being scanned holds only simple lines.
    simple: bool,
    /// The block being scanned has a non-blank line.
    content: bool,
    /// A line that may open an HTML block was seen: nothing after it is stable.
    stopped: bool,
    /// A scanned line may define a link reference.
    references: bool,
}

impl Default for Scan {
    fn default() -> Self {
        Self {
            scanned: 0,
            fence: None,
            boundary: 0,
            simple: true,
            content: false,
            stopped: false,
            references: false,
        }
    }
}

/// Whether a line starting with `<` is self-contained on one line (`<tag>...</tag>`, `<tag/>`, or `<!-- ... -->`),
/// so it cannot open a multi-line HTML block spanning blank lines.
fn is_single_line_closed_html(body: &str) -> bool {
    let trimmed = body.trim();
    if trimmed.starts_with("<!--") {
        return trimmed.len() >= 7 && trimmed.ends_with("-->");
    }
    let Some(rest) = trimmed.strip_prefix('<') else {
        return false;
    };
    let tag_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    if tag_len == 0 || !rest.as_bytes()[0].is_ascii_alphabetic() {
        return false;
    }
    let tag = &rest[..tag_len];
    let after_tag = &rest[tag_len..];
    if !matches!(
        after_tag.as_bytes().first(),
        Some(b'>' | b'/' | b' ' | b'\t')
    ) {
        return false;
    }
    if trimmed.ends_with("/>") {
        return true;
    }
    let Some(open_end) = after_tag.find('>') else {
        return false;
    };
    let after_open = &after_tag[open_end + 1..];
    let Some(close_rest) = after_open.strip_suffix('>') else {
        return false;
    };
    let Some(close_start) = close_rest.rfind("</") else {
        return false;
    };
    close_rest[close_start + 2..].eq_ignore_ascii_case(tag)
}

impl Scan {
    /// Scans the complete lines of `source` after the ones already scanned (`source` extends what was scanned).
    fn advance(&mut self, source: &str) {
        let Some(rest) = source.get(self.scanned..) else {
            return;
        };
        for line in rest.split_inclusive('\n') {
            if !line.ends_with('\n') {
                break;
            }
            self.scanned += line.len();
            let body = line.trim_end_matches('\n');
            if let Some(open) = self.fence {
                if closes_fence(body, open) {
                    self.fence = None;
                }
                continue;
            }
            if let Some(opener) = fence_marker(body) {
                if !self.stopped {
                    if !body.starts_with(opener.0) {
                        self.simple = false;
                    }
                    self.content = true;
                }
                self.fence = Some(opener);
                continue;
            }
            self.references |= may_define_reference(body);
            if !self.stopped {
                self.line(body);
            }
        }
    }

    fn line(&mut self, body: &str) {
        if body.trim_start().starts_with('<') {
            if is_single_line_closed_html(body) {
                self.content = true;
                return;
            }
            self.stopped = true;
            return;
        }
        if body.trim().is_empty() {
            if self.content && self.simple {
                self.boundary = self.scanned;
            }
            self.content = false;
            self.simple = true;
        } else {
            self.content = true;
            self.simple &= simple_line(body);
        }
    }

    /// The stable boundary of `source`, scanned up to its partial last line: 0 when any line outside a code fence
    /// may define a reference.
    fn boundary(&self, source: &str) -> usize {
        let partial = source.get(self.scanned..).unwrap_or_default();
        if self.references || (self.fence.is_none() && may_define_reference(partial)) {
            0
        } else {
            self.boundary
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Key {
    width: u16,
    indent: u16,
    base: Style,
    options: Options,
    cwd: String,
    code_indent: String,
    hyperlinks: bool,
    theme_rev: u64,
    colors_rev: u64,
}

/// The stable prefix of a streaming source laid out, kept across deltas with the boundary scan that found it.
pub struct StreamCache {
    key: Option<Key>,
    /// The complete lines scanned so far: a later source must extend them for the cache to hold.
    scanned: String,
    scan: Scan,
    /// Bytes of the source the prefix layout covers.
    prefix_len: usize,
    /// Cached prefix rows shared via `Arc<[Row]>` (inspected by stream-cache tests).
    #[cfg(test)]
    prefix_rows: Arc<[Row]>,
    /// The stable prefix's rows, laid out.
    prefix: CellLayout,
}

// `#[cfg(test)] prefix_rows: Arc<[Row]>` has no `Default`, so non-test builds need the lint silenced.
#[allow(clippy::derivable_impls)]
impl Default for StreamCache {
    fn default() -> Self {
        Self {
            key: None,
            scanned: String::new(),
            scan: Scan::default(),
            prefix_len: 0,
            #[cfg(test)]
            prefix_rows: Arc::from([]),
            prefix: CellLayout::default(),
        }
    }
}

impl StreamCache {
    pub fn clear(&mut self) {
        self.key = None;
        self.forget_source();
    }

    fn forget_source(&mut self) {
        self.scanned.clear();
        self.scan = Scan::default();
        self.prefix_len = 0;
        #[cfg(test)]
        {
            self.prefix_rows = Arc::from([]);
        }
        self.prefix = CellLayout::default();
    }

    #[cfg(test)]
    pub(crate) fn prefix_len(&self) -> usize {
        self.prefix_len
    }

    #[cfg(test)]
    pub(crate) fn prefix_rows(&self) -> &Arc<[Row]> {
        &self.prefix_rows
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
        indent,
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
    if !source.starts_with(cache.scanned.as_str()) {
        cache.forget_source();
    }
    cache.scan.advance(source);
    cache
        .scanned
        .push_str(&source[cache.scanned.len()..cache.scan.scanned]);
    let boundary = cache.scan.boundary(source);
    if boundary < cache.prefix_len {
        cache.prefix_len = 0;
        #[cfg(test)]
        {
            cache.prefix_rows = Arc::from([]);
        }
        cache.prefix = CellLayout::default();
    }
    if boundary > cache.prefix_len {
        let segment = &source[cache.prefix_len..boundary];
        let rows = render_rows(&cx, segment, content, base, options);
        #[cfg(test)]
        {
            let mut combined = Vec::with_capacity(cache.prefix_rows.len() + rows.len());
            combined.extend(cache.prefix_rows.iter().cloned());
            combined.extend(rows.iter().cloned());
            cache.prefix_rows = Arc::from(combined);
        }
        append_rows(&mut cache.prefix, rows, indent);
        cache.prefix_len = boundary;
    }
    let mut layout = cache.prefix.clone();
    let tail = render_rows(&cx, &source[cache.prefix_len..], content, base, options);
    append_rows(&mut layout, tail, indent);
    layout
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

    #[test]
    fn a_resumed_scan_finds_the_boundary_a_fresh_one_does() {
        let full = "intro para\n\n```\ncode\n\nmore\n```\n\n# head\n\n<div>\n\nafter\n\nsee [x]\n\n[x]: https://x.dev\nend";
        let mut scan = Scan::default();
        for end in (0..=full.len()).filter(|&end| full.is_char_boundary(end)) {
            let source = &full[..end];
            scan.advance(source);
            assert_eq!(scan.boundary(source), stable_boundary(source), "at {end}");
        }
    }

    #[test]
    fn fence_reference_like_lines_do_not_defeat_stream_cache_and_single_line_html_advances() {
        let source = "intro para\n\n```rust\nlet x = arr[0]: val;\n[0]: val\n```\n\n<span>closed</span>\n\ntail";
        assert_eq!(
            stable_boundary(source),
            "intro para\n\n```rust\nlet x = arr[0]: val;\n[0]: val\n```\n\n<span>closed</span>\n\n"
                .len()
        );
        // Partial `[0]: val` inside an open fence does not reset boundary to 0.
        let streaming = "intro para\n\n```rust\n[0]: val";
        assert_eq!(stable_boundary(streaming), "intro para\n\n".len());
        // Verify StreamCache hits on the prefix and stores Arc<[Row]>.
        let store = crate::store::Store::default();
        let theme = crate::theme::Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let mut cache = StreamCache::default();
        let _ = render_cached(
            &mut cache,
            streaming,
            &ctx,
            80,
            Style::default(),
            0,
            &Options::default(),
        );
        assert_eq!(cache.prefix_len(), "intro para\n\n".len());
        let rows_before = Arc::clone(cache.prefix_rows());
        assert!(!rows_before.is_empty());
        let _ = render_cached(
            &mut cache,
            "intro para\n\n```rust\n[0]: val\nmore code",
            &ctx,
            80,
            Style::default(),
            0,
            &Options::default(),
        );
        assert!(Arc::ptr_eq(&rows_before, cache.prefix_rows()));
    }
}
