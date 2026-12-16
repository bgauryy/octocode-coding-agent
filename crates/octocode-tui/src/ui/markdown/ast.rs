//! Markdown source to a small block tree (the shape `marked` hands the Node renderer): `pulldown-cmark` events with
//! the extensions the Node parser has (tables, tasks, strict `~~` strikethrough, GitHub alerts) and none it lacks
//! (single `~` is plain text, no math, no footnotes). Each block records whether a blank source line follows it, which
//! is the `space` token the Node renderer keys its spacing on.

use std::ops::Range;

use pulldown_cmark::{Alignment, BlockQuoteKind, CodeBlockKind, Event, Options, Parser, Tag};

/// A GitHub alert kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlertKind {
    Note,
    Tip,
    Important,
    Warning,
    Caution,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Inline {
    /// Text that may hold bare URLs and file references.
    Text(String),
    /// Text drawn as written (escapes, literal tildes, raw inline HTML).
    Plain(String),
    Code(String),
    Strong(Vec<Self>),
    Em(Vec<Self>),
    Del(Vec<Self>),
    Link {
        href: String,
        children: Vec<Self>,
    },
    /// An image: its alt text is drawn.
    Image(Vec<Self>),
    /// A line break (hard or soft: the Node renderer breaks the row on both).
    Break,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BlockNode {
    pub block: Block,
    /// Source range of the block.
    pub range: Range<usize>,
    /// A blank source line follows the block (a `space` token).
    pub blank_after: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Heading {
        level: u8,
        inline: Vec<Inline>,
    },
    Paragraph(Vec<Inline>),
    Code {
        lang: Option<String>,
        text: String,
    },
    List(List),
    Table(Table),
    Quote {
        alert: Option<AlertKind>,
        children: Vec<BlockNode>,
    },
    Rule,
    Html(String),
    /// A display-math block (`$$ … $$`, `\[ … \]`), drawn as its source: LaTeX is not laid out.
    Latex(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct List {
    pub ordered: bool,
    pub start: u64,
    pub loose: bool,
    pub items: Vec<Item>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    /// The source marker (`-`, `*`, `+`, `3.`, `3)`), without its trailing space.
    pub marker: Option<String>,
    pub task: Option<bool>,
    pub children: Vec<BlockNode>,
    /// Two or more blank lines separate this item from the next: `marked` keeps one of them inside the item, so the
    /// Node renderer draws an extra blank row before the loose-list gap.
    pub spaced: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    pub header: Vec<Vec<Inline>>,
    pub rows: Vec<Vec<Vec<Inline>>>,
    pub align: Vec<Alignment>,
    /// The table's source, for the narrow-width fallback.
    pub raw: String,
}

type Events<'a> = Vec<(Event<'a>, Range<usize>)>;

struct Builder<'a> {
    events: Events<'a>,
    pos: usize,
    src: &'a str,
    preserve_escapes: bool,
    /// The inline walk stops at this event (a paragraph split before a display-math line).
    stop: Option<usize>,
    /// Quotes and list items around the current block.
    nesting: usize,
}

/// One source line of a paragraph: the index of its first event and its source range.
struct SourceLine {
    first: usize,
    start: usize,
    end: usize,
}

fn parser_options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_SUBSCRIPT
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_GFM
}

/// Parses `src` into top-level blocks. `preserve_escapes` keeps backslash escapes as written.
pub fn parse(src: &str, preserve_escapes: bool) -> Vec<BlockNode> {
    let events: Events<'_> = Parser::new_ext(src, parser_options())
        .into_offset_iter()
        .collect();
    let mut builder = Builder {
        events,
        pos: 0,
        src,
        preserve_escapes,
        stop: None,
        nesting: 0,
    };
    let mut nodes = builder.blocks();
    mark_blank_after(src, &mut nodes, true);
    nodes
}

fn newlines_between(src: &str, from: usize, to: usize) -> usize {
    let mut start = from.min(src.len());
    while start > 0 && src.as_bytes()[start - 1] == b'\n' {
        start -= 1;
    }
    let end = to.min(src.len()).max(start);
    src[start..end]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count()
}

fn mark_blank_after(src: &str, nodes: &mut [BlockNode], top: bool) {
    for index in 0..nodes.len() {
        let end = nodes[index].range.end;
        let blank = match nodes.get(index + 1) {
            Some(next) => newlines_between(src, end, next.range.start) >= 2,
            None => top && newlines_between(src, end, src.len()) >= 2,
        };
        nodes[index].blank_after = blank;
    }
}

impl<'a> Builder<'a> {
    fn peek(&self) -> Option<&(Event<'a>, Range<usize>)> {
        self.events.get(self.pos)
    }

    fn skip_end(&mut self) {
        if matches!(self.peek(), Some((Event::End(_), _))) {
            self.pos += 1;
        }
    }

    /// The task box of the item just started: it comes first in a tight item and inside the first paragraph of a
    /// loose one. The event is replaced by empty text so the inline walk does not see it.
    fn take_task_marker(&mut self) -> Option<bool> {
        let at = match self.events.get(self.pos) {
            Some((Event::TaskListMarker(_), _)) => self.pos,
            Some((Event::Start(Tag::Paragraph), _))
                if matches!(
                    self.events.get(self.pos + 1),
                    Some((Event::TaskListMarker(_), _))
                ) =>
            {
                self.pos + 1
            }
            _ => return None,
        };
        let Some((Event::TaskListMarker(checked), range)) = self.events.get(at).cloned() else {
            return None;
        };
        self.events[at] = (Event::Text(pulldown_cmark::CowStr::Borrowed("")), range);
        Some(checked)
    }

    /// Blocks until the enclosing `End` (left unconsumed) or the end of the events.
    fn blocks(&mut self) -> Vec<BlockNode> {
        let mut out = Vec::new();
        while let Some((event, range)) = self.peek().cloned() {
            match event {
                Event::End(_) => break,
                Event::Rule => {
                    self.pos += 1;
                    out.push(node(Block::Rule, range));
                }
                Event::Start(Tag::Paragraph) => {
                    self.pos += 1;
                    let end_index = self.matching_end(self.pos);
                    out.extend(self.paragraph(range, end_index));
                    self.skip_end();
                }
                Event::Start(tag) if !is_inline_tag(&tag) => out.extend(self.block_for(tag, range)),
                _ => {
                    // Inline content with no paragraph around it (a tight list item).
                    let end_index = self.inline_run_end(self.pos);
                    let end = end_index
                        .checked_sub(1)
                        .and_then(|last| self.events.get(last))
                        .map_or(range.start, |(_, last)| last.end);
                    out.extend(self.paragraph(range.start..end, end_index));
                }
            }
        }
        out
    }

    /// The index of the `End` that closes the element whose content starts at `from`.
    fn matching_end(&self, from: usize) -> usize {
        let mut depth = 0usize;
        for (index, (event, _)) in self.events.iter().enumerate().skip(from) {
            match event {
                Event::Start(_) => depth += 1,
                Event::End(_) if depth == 0 => return index,
                Event::End(_) => depth -= 1,
                _ => {}
            }
        }
        self.events.len()
    }

    /// The index just past inline content starting at `from` with no paragraph around it: the enclosing `End`, a
    /// block start or a rule.
    fn inline_run_end(&self, from: usize) -> usize {
        let mut depth = 0usize;
        for (index, (event, _)) in self.events.iter().enumerate().skip(from) {
            match event {
                Event::Start(tag) if is_inline_tag(tag) => depth += 1,
                Event::Start(_) | Event::Rule if depth == 0 => return index,
                Event::End(_) if depth == 0 => return index,
                Event::End(_) => depth -= 1,
                _ => {}
            }
        }
        self.events.len()
    }

    /// The source lines of the paragraph events `from..to`, split at line breaks outside inline markup.
    fn source_lines(&self, from: usize, to: usize) -> Vec<SourceLine> {
        // A line that opens with an escape (`\[`) starts at its backslash, which no event covers.
        let with_escape = |start: usize| {
            if start > 0 && self.src.as_bytes().get(start - 1) == Some(&b'\\') {
                start - 1
            } else {
                start
            }
        };
        let mut lines = Vec::new();
        let mut depth = 0usize;
        let mut first = from;
        let mut start = with_escape(self.events.get(from).map_or(0, |(_, range)| range.start));
        let mut end = start;
        for index in from..to {
            let (event, range) = &self.events[index];
            match event {
                Event::Start(_) => depth += 1,
                Event::End(_) => depth = depth.saturating_sub(1),
                Event::SoftBreak | Event::HardBreak if depth == 0 => {
                    let newline = range.end.saturating_sub(1);
                    let line_end = if self.src.as_bytes().get(newline) == Some(&b'\n') {
                        newline
                    } else {
                        range.start
                    };
                    lines.push(SourceLine {
                        first,
                        start,
                        end: line_end.max(start),
                    });
                    first = index + 1;
                    // At the top level a line keeps its own indent; in a container that indent holds the
                    // container's prefix, so the line starts at its first event.
                    let next = self
                        .events
                        .get(first)
                        .map_or(range.end, |(_, next)| next.start);
                    start = if self.nesting == 0 {
                        range.end.min(next)
                    } else {
                        with_escape(next).max(range.end)
                    };
                    continue;
                }
                _ => {}
            }
            end = end.max(range.end);
        }
        if first < to {
            lines.push(SourceLine {
                first,
                start,
                end: end.max(start),
            });
        }
        lines
    }

    /// The paragraph whose inline events run from the current event to `end_index` (left there), split where a line
    /// opens a display-math block as the Node lexer splits it (`latexBlock`).
    fn paragraph(&mut self, range: Range<usize>, end_index: usize) -> Vec<BlockNode> {
        let lines = self.source_lines(self.pos, end_index);
        let mut nodes = Vec::new();
        let mut from = 0usize;
        let mut line = 0usize;
        while line < lines.len() {
            let Some((last, raw)) = self.display_math(&lines, line) else {
                line += 1;
                continue;
            };
            if line > from {
                nodes.push(self.paragraph_part(&lines, from, line, end_index));
            }
            nodes.push(node(Block::Latex(raw), lines[line].start..lines[last].end));
            line = last + 1;
            from = line;
        }
        if nodes.is_empty() {
            let inline = self.inlines();
            nodes.push(node(Block::Paragraph(inline), range));
        } else if from < lines.len() {
            nodes.push(self.paragraph_part(&lines, from, lines.len(), end_index));
        }
        self.pos = end_index;
        nodes
    }

    /// Lines `from..to` of a paragraph as a paragraph node.
    fn paragraph_part(
        &mut self,
        lines: &[SourceLine],
        from: usize,
        to: usize,
        end_index: usize,
    ) -> BlockNode {
        self.pos = lines[from].first;
        self.stop = Some(
            lines
                .get(to)
                .map_or(end_index, |next| next.first.saturating_sub(1)),
        );
        let inline = self.inlines();
        self.stop = None;
        node(
            Block::Paragraph(inline),
            lines[from].start..lines[to - 1].end,
        )
    }

    /// A display-math block opening at `line`: the index of its last line and its
    /// source, trimmed. A closed block ends at the line of its closing `$$` or `\]`; an unclosed `\[`, or an unclosed
    /// `$$` whose text looks like math, runs to the end of the paragraph.
    fn display_math(&self, lines: &[SourceLine], line: usize) -> Option<(usize, String)> {
        let text_of = |index: usize| {
            self.src
                .get(lines[index].start..lines[index].end)
                .unwrap_or("")
        };
        let first = text_of(line);
        let lead = first.len() - first.trim_start_matches(' ').len();
        if lead > 3 {
            return None;
        }
        let closer = if first[lead..].starts_with("$$") {
            "$$"
        } else if first[lead..].starts_with("\\[") {
            "\\]"
        } else {
            return None;
        };
        let mut joined = String::new();
        let mut ends = Vec::new();
        for index in line..lines.len() {
            if index > line {
                joined.push('\n');
            }
            joined.push_str(text_of(index));
            ends.push(joined.len());
        }
        let skip_blanks = |mut at: usize| {
            while joined[at..].starts_with([' ', '\t']) {
                at += 1;
            }
            at
        };
        let mut content_start = skip_blanks(lead + 2);
        if joined[content_start..].starts_with('\n') {
            content_start += 1;
        }
        let mut search = content_start;
        while let Some(found) = joined.get(search..).and_then(|rest| rest.find(closer)) {
            let at = search + found;
            let after = skip_blanks(at + closer.len());
            if after == joined.len() || joined[after..].starts_with('\n') {
                if at == content_start {
                    break;
                }
                let last = ends
                    .iter()
                    .position(|end| *end >= after)
                    .unwrap_or(ends.len() - 1);
                return Some((line + last, joined[..after].trim().to_string()));
            }
            search = at + 1;
        }
        let pending = closer == "\\]"
            || (content_start < joined.len() && looks_like_pending_math(&joined[content_start..]));
        pending.then(|| (lines.len() - 1, joined.trim().to_string()))
    }

    /// The end of the inline run starting at the current event: the last source byte before its closing `End`, a
    /// block start or the stop event.
    fn run_end(&self) -> usize {
        let mut depth = 0usize;
        let mut end = self
            .events
            .get(self.pos)
            .map_or(0, |(_, range)| range.start);
        let mut index = self.pos;
        while let Some((event, range)) = self.events.get(index) {
            if self.stop == Some(index) {
                break;
            }
            match event {
                Event::Start(tag) if is_inline_tag(tag) => depth += 1,
                Event::Start(_) | Event::Rule => break,
                Event::End(_) if depth == 0 => break,
                Event::End(_) => depth -= 1,
                _ => {}
            }
            end = end.max(range.end);
            index += 1;
        }
        end
    }

    /// An inline math span that starts in the text event at `index` (its source start and end), as the Node latex
    /// tokenizer reads the run up to `limit`. An escaped `(` or `[` opens `\(` or `\[`; a `$` inside an autolink does not
    /// open math (the URL is read first).
    fn inline_math(&self, index: usize, escaped: bool, limit: usize) -> Option<(usize, usize)> {
        let (Event::Text(text), range) = self.events.get(index)? else {
            return None;
        };
        // The parser starts a text event at an escaped character and runs on with the text after it.
        if escaped && text.starts_with(['(', '[']) && range.start > 0 {
            let start = range.start - 1;
            if let Some(end) = math_end(self.src, start, limit) {
                return Some((start, end));
            }
        }
        let source = self.src.get(range.clone())?;
        if source != text.as_ref() || !source.contains('$') {
            return None;
        }
        let links = super::linkify::find_autolinks(source);
        source
            .match_indices('$')
            // An escaped `\$` is text.
            .filter(|(offset, _)| !(escaped && *offset == 0))
            .filter(|(offset, _)| !links.iter().any(|link| link.range.contains(offset)))
            .find_map(|(offset, _)| {
                let start = range.start + offset;
                math_end(self.src, start, limit).map(|end| (start, end))
            })
    }

    /// Takes the events of a math span `start..end` that begins in the text event at `index`: returns its source (line
    /// prefixes of a quote or list left out) and moves past it, leaving the rest of a text event the span ends inside.
    /// `None`, with nothing taken, when the span would cut through markup around it or through an atomic event.
    fn take_math(&mut self, index: usize, start: usize, end: usize) -> Option<String> {
        let src: &'a str = self.src;
        let mut depth = 0usize;
        let mut last = index;
        let mut gaps: Vec<(usize, usize)> = Vec::new();
        let mut at = index;
        while let Some((event, range)) = self.events.get(at) {
            // An `End` sits where its element ends: one ending exactly at `end` closes inside the span.
            let outside = if matches!(event, Event::End(_)) {
                range.end > end
            } else {
                range.start >= end
            };
            // The span never runs past its run (`limit`), so an `End` at depth 0 is the run's own end.
            if (at > index && outside) || (matches!(event, Event::End(_)) && depth == 0) {
                break;
            }
            match event {
                Event::Start(tag) if is_inline_tag(tag) => depth += 1,
                Event::Start(_) | Event::Rule => return None,
                Event::End(_) => depth -= 1,
                Event::Text(_) => {}
                Event::SoftBreak | Event::HardBreak => {
                    let next = self
                        .events
                        .get(at + 1)
                        .map_or(range.end, |(_, next)| next.start);
                    if next > range.end && next <= end {
                        gaps.push((range.end, next));
                    }
                }
                _ if range.end > end => return None,
                _ => {}
            }
            last = at;
            at += 1;
        }
        if depth != 0 {
            return None;
        }
        let mut raw = String::new();
        let mut cursor = start;
        for (gap_start, gap_end) in gaps {
            raw.push_str(src.get(cursor..gap_start)?);
            cursor = gap_end;
        }
        raw.push_str(src.get(cursor..end)?);
        let (event, range) = self.events[last].clone();
        if matches!(event, Event::Text(_)) && range.end > end {
            let rest = src.get(end..range.end)?;
            self.events[last] = (
                Event::Text(pulldown_cmark::CowStr::Borrowed(rest)),
                end..range.end,
            );
            self.pos = last;
        } else {
            self.pos = last + 1;
        }
        Some(raw)
    }

    fn block_for(&mut self, tag: Tag<'a>, range: Range<usize>) -> Option<BlockNode> {
        self.pos += 1;
        match tag {
            Tag::Heading { level, .. } => {
                let inline = self.inlines();
                self.skip_end();
                Some(node(
                    Block::Heading {
                        level: level as u8,
                        inline,
                    },
                    range,
                ))
            }
            Tag::BlockQuote(kind) => {
                self.nesting += 1;
                let mut children = self.blocks();
                self.nesting -= 1;
                mark_blank_after(self.src, &mut children, false);
                self.skip_end();
                let alert = match kind {
                    Some(BlockQuoteKind::Note) => Some(AlertKind::Note),
                    Some(BlockQuoteKind::Tip) => Some(AlertKind::Tip),
                    Some(BlockQuoteKind::Important) => Some(AlertKind::Important),
                    Some(BlockQuoteKind::Warning) => Some(AlertKind::Warning),
                    Some(BlockQuoteKind::Caution) => Some(AlertKind::Caution),
                    None => take_inline_alert(self.src, &mut children),
                };
                Some(node(Block::Quote { alert, children }, range))
            }
            Tag::CodeBlock(kind) => {
                let mut text = String::new();
                while let Some((event, _)) = self.peek().cloned() {
                    match event {
                        Event::Text(chunk) => {
                            text.push_str(&chunk);
                            self.pos += 1;
                        }
                        Event::End(_) => break,
                        _ => self.pos += 1,
                    }
                }
                self.skip_end();
                let fenced = matches!(kind, CodeBlockKind::Fenced(_));
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => {
                        let info = info.trim();
                        (!info.is_empty()).then(|| info.to_string())
                    }
                    CodeBlockKind::Indented => None,
                };
                if text.ends_with('\n') {
                    text.pop();
                }
                if fenced && range.end >= self.src.len() {
                    trim_partial_closing_fence(&mut text, &self.src[range.clone()]);
                }
                Some(node(Block::Code { lang, text }, range))
            }
            Tag::List(start) => Some(self.list(start, range)),
            Tag::Table(align) => Some(self.table(align, range)),
            Tag::HtmlBlock => {
                let mut raw = String::new();
                while let Some((event, _)) = self.peek().cloned() {
                    match event {
                        Event::Html(chunk) | Event::Text(chunk) => {
                            raw.push_str(&chunk);
                            self.pos += 1;
                        }
                        Event::End(_) => break,
                        _ => self.pos += 1,
                    }
                }
                self.skip_end();
                Some(node(Block::Html(raw.trim().to_string()), range))
            }
            _ => {
                // An element the Node parser has no token for: keep its content.
                let mut children = self.blocks();
                self.skip_end();
                children.pop().map(|mut last| {
                    last.range = range;
                    last
                })
            }
        }
    }

    fn list(&mut self, start: Option<u64>, range: Range<usize>) -> BlockNode {
        let mut items: Vec<Item> = Vec::new();
        let mut ranges = Vec::new();
        // pulldown-cmark wraps item text in paragraphs only in a loose list.
        let mut paragraphs = false;
        while let Some((event, item_range)) = self.peek().cloned() {
            match event {
                Event::Start(Tag::Item) => {
                    self.pos += 1;
                    let task = self.take_task_marker();
                    let body_start = self.pos;
                    self.nesting += 1;
                    let mut children = self.blocks();
                    self.nesting -= 1;
                    paragraphs |= has_direct_paragraph(&self.events[body_start..self.pos]);
                    mark_blank_after(self.src, &mut children, false);
                    self.skip_end();
                    items.push(Item {
                        marker: source_marker(&self.src[item_range.clone()]),
                        task,
                        children,
                        spaced: false,
                    });
                    ranges.push(item_range);
                }
                Event::End(_) => break,
                _ => self.pos += 1,
            }
        }
        self.skip_end();
        let gaps = item_gaps(self.src, &ranges);
        for (item, gap) in items.iter_mut().zip(&gaps) {
            item.spaced = *gap >= 3;
        }
        let loose = paragraphs || gaps.iter().any(|gap| *gap >= 2);
        node(
            Block::List(List {
                ordered: start.is_some(),
                start: start.unwrap_or(1),
                loose,
                items,
            }),
            range,
        )
    }

    fn table(&mut self, align: Vec<Alignment>, range: Range<usize>) -> BlockNode {
        let mut header = Vec::new();
        let mut rows: Vec<Vec<Vec<Inline>>> = Vec::new();
        while let Some((event, _)) = self.peek().cloned() {
            match event {
                Event::Start(Tag::TableHead) => {
                    self.pos += 1;
                    header = self.cells();
                    self.skip_end();
                }
                Event::Start(Tag::TableRow) => {
                    self.pos += 1;
                    rows.push(self.cells());
                    self.skip_end();
                }
                Event::End(_) => break,
                _ => self.pos += 1,
            }
        }
        self.skip_end();
        let raw = self.src[range.clone()].trim_end().to_string();
        node(
            Block::Table(Table {
                header,
                rows,
                align,
                raw,
            }),
            range,
        )
    }

    fn cells(&mut self) -> Vec<Vec<Inline>> {
        let mut cells = Vec::new();
        while let Some((event, _)) = self.peek().cloned() {
            match event {
                Event::Start(Tag::TableCell) => {
                    self.pos += 1;
                    cells.push(self.inlines());
                    self.skip_end();
                }
                Event::End(_) => break,
                _ => self.pos += 1,
            }
        }
        cells
    }

    /// Inline content until an `End`, a block-level start or the stop event (all left unconsumed). Math spans keep
    /// their source (`Plain`), as the Node lexer reads them before any Markdown inside.
    fn inlines(&mut self) -> Vec<Inline> {
        let limit = self.run_end();
        let mut out: Vec<Inline> = Vec::new();
        while let Some((event, range)) = self.peek().cloned() {
            if self.stop == Some(self.pos) {
                break;
            }
            match event {
                Event::End(_) | Event::Rule => break,
                Event::Start(tag) if !is_inline_tag(&tag) => break,
                Event::Start(tag) => {
                    self.pos += 1;
                    let children = self.inlines();
                    self.skip_end();
                    match tag {
                        Tag::Emphasis => out.push(Inline::Em(children)),
                        Tag::Strong => out.push(Inline::Strong(children)),
                        Tag::Strikethrough => out.push(Inline::Del(children)),
                        Tag::Link { dest_url, .. } => out.push(Inline::Link {
                            href: dest_url.to_string(),
                            children,
                        }),
                        Tag::Image { .. } => out.push(Inline::Image(children)),
                        Tag::Subscript => {
                            push_plain(&mut out, "~");
                            out.extend(children);
                            push_plain(&mut out, "~");
                        }
                        _ => out.extend(children),
                    }
                }
                Event::Text(text) => {
                    let index = self.pos;
                    self.pos += 1;
                    // An escape's text starts just after its backslash, which the parser leaves out of the range: the
                    // backslash is no part of the previous text (an element's start covers its whole source).
                    let escaped = range.start > 0
                        && self.src.as_bytes().get(range.start - 1) == Some(&b'\\')
                        && index
                            .checked_sub(1)
                            .and_then(|prev| self.events.get(prev))
                            .is_some_and(|(prev_event, prev)| {
                                matches!(prev_event, Event::Start(_)) || prev.end < range.start
                            });
                    if let Some((start, end)) = self.inline_math(index, escaped, limit)
                        && let Some(raw) = self.take_math(index, start, end)
                    {
                        if let Some(before) = self
                            .src
                            .get(range.start..start)
                            .filter(|text| !text.is_empty())
                        {
                            push_text(&mut out, before);
                        }
                        push_plain(&mut out, &raw);
                        continue;
                    }
                    if escaped && self.preserve_escapes {
                        push_plain(&mut out, "\\");
                    }
                    let source = self.src.get(range.clone()).unwrap_or("");
                    push_text(&mut out, entity_text(source, &text));
                }
                Event::Code(code) => {
                    self.pos += 1;
                    out.push(Inline::Code(code.to_string()));
                }
                Event::InlineHtml(html) | Event::Html(html) => {
                    self.pos += 1;
                    push_plain(&mut out, &html);
                }
                Event::SoftBreak | Event::HardBreak => {
                    self.pos += 1;
                    out.push(Inline::Break);
                }
                _ => self.pos += 1,
            }
        }
        out
    }
}

fn node(block: Block, range: Range<usize>) -> BlockNode {
    BlockNode {
        block,
        range,
        blank_after: false,
    }
}

fn is_inline_tag(tag: &Tag<'_>) -> bool {
    matches!(
        tag,
        Tag::Emphasis
            | Tag::Strong
            | Tag::Strikethrough
            | Tag::Link { .. }
            | Tag::Image { .. }
            | Tag::Subscript
            | Tag::Superscript
    )
}

fn push_text(out: &mut Vec<Inline>, text: &str) {
    if let Some(Inline::Text(last)) = out.last_mut() {
        last.push_str(text);
    } else {
        out.push(Inline::Text(text.to_string()));
    }
}

fn push_plain(out: &mut Vec<Inline>, text: &str) {
    if let Some(Inline::Plain(last)) = out.last_mut() {
        last.push_str(text);
    } else {
        out.push(Inline::Plain(text.to_string()));
    }
}

/// The source marker of a list item: `-`, `+`, `*`, `12.` or `12)`.
fn source_marker(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start_matches(' ');
    let digits = trimmed.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 {
        let delimiter = trimmed.as_bytes().get(digits).copied();
        return matches!(delimiter, Some(b'.' | b')')).then(|| trimmed[..=digits].to_string());
    }
    trimmed
        .chars()
        .next()
        .filter(|ch| matches!(ch, '-' | '+' | '*'))
        .map(String::from)
}

/// `looksLikePendingDollarMath`: a LaTeX command or a math symbol.
fn looks_like_pending_math(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes
        .windows(2)
        .any(|pair| pair[0] == b'\\' && pair[1].is_ascii_alphabetic())
        || text
            .chars()
            .any(|ch| "_^=+*/<>()[]|-".contains(ch) || MATH_SYMBOLS.contains(&ch))
}

/// Math symbols that mark pending `$…$` text: ± ≤ ≥ ≠ ≈ ∈ → ⇒ ∞ ∫ ∑ √.
const MATH_SYMBOLS: [char; 12] = [
    '\u{b1}', '\u{2264}', '\u{2265}', '\u{2260}', '\u{2248}', '\u{2208}', '\u{2192}', '\u{21d2}',
    '\u{221e}', '\u{222b}', '\u{2211}', '\u{221a}',
];

/// `isEscaped`: an odd number of backslashes before `index`.
fn is_escaped(source: &str, index: usize) -> bool {
    source.as_bytes()[..index]
        .iter()
        .rev()
        .take_while(|byte| **byte == b'\\')
        .count()
        % 2
        == 1
}

/// `findClosingDelimiter`: the first unescaped `closing` at or after `from`.
fn find_closing(source: &str, closing: &str, from: usize) -> Option<usize> {
    let mut search = from;
    while let Some(found) = source.get(search..).and_then(|rest| rest.find(closing)) {
        let at = search + found;
        if !is_escaped(source, at) {
            return Some(at);
        }
        search = at + closing.len();
    }
    None
}

/// `^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$`: a shell variable name, maybe with one trailing symbol (`$HOME$PATH`).
fn is_shell_name(text: &str) -> bool {
    let mut chars = text.chars();
    if !chars
        .next()
        .is_some_and(|ch| ch.is_ascii_uppercase() || ch == '_')
    {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    let name = rest
        .iter()
        .take_while(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || **ch == '_')
        .count();
    match &rest[name..] {
        [] => true,
        [last] => !(last.is_ascii_alphanumeric() || *last == '_' || last.is_whitespace()),
        _ => false,
    }
}

/// The end of an inline math span starting at `start` in `src`, as `tokenizeInlineLatex` reads the run up to `limit`:
/// `$$…$$`, `\(…\)`, `\[…\]`, or `$…$` (not before a space, not a price or shell variable, no backtick inside). With no
/// closing delimiter, an opener that starts with a backslash, or a `$` before math-looking text, runs to `limit`.
fn math_end(src: &str, start: usize, limit: usize) -> Option<usize> {
    let source = src.get(start..limit)?;
    let (opening, closing) = if source.starts_with("$$") {
        ("$$", "$$")
    } else if source.starts_with("\\(") {
        ("\\(", "\\)")
    } else if source.starts_with("\\[") {
        ("\\[", "\\]")
    } else if source.starts_with('$') && !source[1..].starts_with(char::is_whitespace) {
        ("$", "$")
    } else {
        return None;
    };
    let Some(at) = find_closing(source, closing, opening.len()) else {
        let pending =
            opening.starts_with('\\') || looks_like_pending_math(&source[opening.len()..]);
        return pending.then_some(limit);
    };
    let content = &source[opening.len()..at];
    if opening == "$" {
        let after = &source[at + 1..];
        if content.ends_with(char::is_whitespace)
            || after.starts_with(|ch: char| ch.is_ascii_digit())
            || (is_shell_name(content)
                && after.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_'))
            || content.contains('`')
        {
            return None;
        }
    }
    if content.is_empty() || content.contains('\n') {
        return None;
    }
    Some(start + at + closing.len())
}

/// Whether the events of one item's body hold a paragraph as a direct child.
fn has_direct_paragraph(events: &[(Event<'_>, Range<usize>)]) -> bool {
    let mut depth = 0usize;
    for (event, _) in events {
        match event {
            Event::Start(Tag::Paragraph) if depth == 0 => return true,
            Event::Start(_) => depth += 1,
            Event::End(_) => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

/// The line breaks between each item's last text and the next item (0 for the last item): 2 is one blank line.
fn item_gaps(src: &str, ranges: &[Range<usize>]) -> Vec<usize> {
    ranges
        .iter()
        .enumerate()
        .map(|(index, range)| {
            let Some(next) = ranges.get(index + 1) else {
                return 0;
            };
            let raw = src.get(range.clone()).unwrap_or("").trim_end();
            let end = (range.start + raw.len()).min(next.start);
            src.get(end..next.start)
                .unwrap_or("")
                .bytes()
                .filter(|byte| *byte == b'\n')
                .count()
        })
        .collect()
}

/// The text `marked` shows for a text run whose source is `source`: a named entity (`&amp;`, `&nbsp;`) stays as
/// written, a numeric one is decoded except `&#38;`, which reads `&amp;`. Anything else is the parser's text.
fn entity_text<'t>(source: &'t str, text: &'t str) -> &'t str {
    let is_entity =
        source.len() > 2 && source.starts_with('&') && source.ends_with(';') && source != text;
    if !is_entity {
        return text;
    }
    if !source.starts_with("&#") {
        return source;
    }
    if text == "&" { "&amp;" } else { text }
}

/// A GitHub alert marker (`[!NOTE]`, any case) at the start of `text`: its kind and byte length.
fn alert_marker(text: &str) -> Option<(AlertKind, usize)> {
    let rest = text.strip_prefix("[!")?;
    let close = rest.find(']')?;
    let kind = match rest[..close].to_ascii_uppercase().as_str() {
        "NOTE" => AlertKind::Note,
        "TIP" => AlertKind::Tip,
        "IMPORTANT" => AlertKind::Important,
        "WARNING" => AlertKind::Warning,
        "CAUTION" => AlertKind::Caution,
        _ => return None,
    };
    Some((kind, close + 3))
}

/// An alert the parser did not mark (`> [!NOTE] text` on one line, as `parseAlert` reads it): removes the marker from
/// the quote's first paragraph and returns its kind.
fn take_inline_alert(src: &str, children: &mut Vec<BlockNode>) -> Option<AlertKind> {
    let first = children.first_mut()?;
    // An escaped `\[` is not a marker: the paragraph's source must start with the bracket itself.
    if !src.get(first.range.start..)?.starts_with('[') {
        return None;
    }
    let Block::Paragraph(inline) = &mut first.block else {
        return None;
    };
    let Some(Inline::Text(lead)) = inline.first() else {
        return None;
    };
    let (kind, len) = alert_marker(lead)?;
    let rest = lead[len..].trim_start_matches([' ', '\t']).to_string();
    if rest.is_empty() {
        inline.remove(0);
        if matches!(inline.first(), Some(Inline::Break)) {
            inline.remove(0);
        }
    } else {
        inline[0] = Inline::Text(rest);
    }
    if inline.is_empty() {
        children.remove(0);
    }
    Some(kind)
}

/// Removes a streamed closing fence that is still incomplete (`` `` `` after an open ```` ``` ````) so a code block does
/// not grow by a row and shrink again when the last backtick arrives. A fence inside a list item or a quote is read
/// without its container's indent and `>` markers, as the Node lexer sees it.
fn trim_partial_closing_fence(text: &mut String, raw: &str) {
    let opener = raw.trim_start_matches(' ');
    let Some(marker_char) = opener.chars().next().filter(|ch| matches!(ch, '`' | '~')) else {
        return;
    };
    let marker_len = opener.chars().take_while(|ch| *ch == marker_char).count();
    if marker_len < 3 {
        return;
    }
    let last = raw
        .rsplit('\n')
        .next()
        .unwrap_or("")
        .trim_start_matches([' ', '>']);
    if last.is_empty() || last.len() >= marker_len || !last.chars().all(|ch| ch == marker_char) {
        return;
    }
    if text.ends_with(last) {
        text.truncate(text.len() - last.len());
        if text.ends_with('\n') {
            text.pop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(nodes: &[BlockNode]) -> Vec<&'static str> {
        nodes
            .iter()
            .map(|node| match node.block {
                Block::Heading { .. } => "heading",
                Block::Paragraph(_) => "paragraph",
                Block::Code { .. } => "code",
                Block::List(_) => "list",
                Block::Table(_) => "table",
                Block::Quote { .. } => "quote",
                Block::Rule => "rule",
                Block::Html(_) => "html",
                Block::Latex(_) => "latex",
            })
            .collect()
    }

    #[test]
    fn parses_the_block_kinds() {
        let nodes = parse(
            "# T\n\ntext\n\n- a\n- b\n\n> q\n\n---\n\n```rs\nx\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n",
            false,
        );
        assert_eq!(
            kinds(&nodes),
            [
                "heading",
                "paragraph",
                "list",
                "quote",
                "rule",
                "code",
                "table"
            ]
        );
    }

    #[test]
    fn records_blank_lines_after_blocks() {
        let nodes = parse("# T\ntext\n\nmore", false);
        assert_eq!(kinds(&nodes), ["heading", "paragraph", "paragraph"]);
        assert!(!nodes[0].blank_after);
        assert!(nodes[1].blank_after);
        assert!(!nodes[2].blank_after);
        let trailing = parse("text\n\n", false);
        assert!(trailing[0].blank_after);
        let single = parse("text\n", false);
        assert!(!single[0].blank_after);
    }

    #[test]
    fn single_tilde_is_not_strikethrough() {
        let nodes = parse("a ~b~ and ~~c~~", false);
        let Block::Paragraph(inline) = &nodes[0].block else {
            panic!("paragraph")
        };
        assert!(inline.iter().any(|part| matches!(part, Inline::Del(_))));
        let text: String = inline
            .iter()
            .filter_map(|part| match part {
                Inline::Text(text) | Inline::Plain(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(text.contains("~b~"), "{text}");
    }

    #[test]
    fn escapes_follow_the_preserve_option() {
        let plain = |preserve| {
            let nodes = parse("a \\*b\\* c", preserve);
            let Block::Paragraph(inline) = &nodes[0].block else {
                panic!("paragraph")
            };
            inline
                .iter()
                .filter_map(|part| match part {
                    Inline::Text(text) | Inline::Plain(text) => Some(text.clone()),
                    _ => None,
                })
                .collect::<String>()
        };
        assert_eq!(plain(false), "a *b* c");
        assert_eq!(plain(true), "a \\*b\\* c");
    }

    #[test]
    fn lists_keep_start_markers_tasks_and_looseness() {
        let nodes = parse("3) a\n4) b\n", false);
        let Block::List(list) = &nodes[0].block else {
            panic!("list")
        };
        assert!(list.ordered);
        assert_eq!(list.start, 3);
        assert_eq!(list.items[0].marker.as_deref(), Some("3)"));
        assert!(!list.loose);
        let nodes = parse("- [x] done\n- [ ] todo\n\n- c\n", false);
        let Block::List(list) = &nodes[0].block else {
            panic!("list")
        };
        assert_eq!(list.items[0].task, Some(true));
        assert_eq!(list.items[1].task, Some(false));
        assert_eq!(list.items[2].task, None);
        assert!(list.loose);
    }

    #[test]
    fn alerts_are_recognised() {
        let nodes = parse("> [!WARNING]\n> careful\n", false);
        let Block::Quote { alert, children } = &nodes[0].block else {
            panic!("quote")
        };
        assert_eq!(*alert, Some(AlertKind::Warning));
        assert_eq!(children.len(), 1);
    }

    fn list_of(source: &str) -> List {
        let nodes = parse(source, false);
        let Block::List(list) = &nodes[0].block else {
            panic!("list in {source:?}")
        };
        list.clone()
    }

    #[test]
    fn blank_lines_inside_a_code_block_or_a_nested_list_leave_the_list_tight() {
        assert!(!list_of("- a\n  ```\n  x\n\n  y\n  ```\n- b").loose);
        assert!(!list_of("- a\n  - b\n\n  - c\n- d").loose);
        assert!(list_of("- a\n\n  b\n- c").loose);
        // Items holding no paragraph are loose when a blank line separates them.
        assert!(list_of("- ```\n  x\n  ```\n\n- ```\n  y\n  ```").loose);
    }

    #[test]
    fn two_blank_lines_between_items_mark_the_item_spaced() {
        let list = list_of("- a\n\n\n- b\n- c");
        assert!(list.loose);
        assert!(list.items[0].spaced);
        assert!(!list.items[1].spaced);
        assert!(!list_of("- a\n\n- b").items[0].spaced);
    }

    #[test]
    fn an_alert_marker_with_text_on_its_line_is_an_alert() {
        let nodes = parse("> [!note] inline text\n> more", false);
        let Block::Quote { alert, children } = &nodes[0].block else {
            panic!("quote")
        };
        assert_eq!(*alert, Some(AlertKind::Note));
        let Block::Paragraph(inline) = &children[0].block else {
            panic!("paragraph")
        };
        assert_eq!(inline[0], Inline::Text("inline text".into()));
        // An escaped bracket or an unknown kind is a plain quote.
        for source in ["> \\[!NOTE] x", "> [!NOPE] x"] {
            let nodes = parse(source, false);
            let Block::Quote { alert, .. } = &nodes[0].block else {
                panic!("quote")
            };
            assert_eq!(*alert, None, "{source:?}");
        }
    }

    fn paragraph_text(source: &str) -> String {
        let nodes = parse(source, false);
        let Block::Paragraph(inline) = &nodes[0].block else {
            panic!("paragraph")
        };
        inline
            .iter()
            .filter_map(|part| match part {
                Inline::Text(text) | Inline::Plain(text) => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn entities_read_as_marked_shows_them() {
        assert_eq!(
            paragraph_text("&amp; &lt;b&gt; &nbsp;x &#x41; &#38; a&b"),
            "&amp; &lt;b&gt; &nbsp;x A &amp; a&b"
        );
    }

    #[test]
    fn partial_fences_inside_lists_and_quotes_are_trimmed() {
        for source in ["- ```\n  x\n  ``", "> ```\n> x\n> ``"] {
            let nodes = parse(source, false);
            let code = match &nodes[0].block {
                Block::List(list) => list.items[0].children[0].block.clone(),
                Block::Quote { children, .. } => children[0].block.clone(),
                other => panic!("{other:?}"),
            };
            assert_eq!(
                code,
                Block::Code {
                    lang: None,
                    text: "x".into()
                },
                "{source:?}"
            );
        }
    }

    #[test]
    fn a_partial_closing_fence_is_trimmed() {
        let nodes = parse("```rs\nlet a = 1;\n``", false);
        let Block::Code { text, lang } = &nodes[0].block else {
            panic!("code")
        };
        assert_eq!(text, "let a = 1;");
        assert_eq!(lang.as_deref(), Some("rs"));
        let nodes = parse("```rs\nlet a = 1;\n```", false);
        let Block::Code { text, .. } = &nodes[0].block else {
            panic!("code")
        };
        assert_eq!(text, "let a = 1;");
    }
}
