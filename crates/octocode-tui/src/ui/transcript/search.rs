//! Transcript search: the query box, an incremental index over the cells' plain rows (a few cells and a few KiB per
//! frame), case-insensitive matches that may wrap across rows, next/previous with wrap-around, match highlight
//! ranges, and the three-row box with its buttons.
//!
//! The corpus of a cell joins its rows with single spaces, so a match found across a
//! wrap maps back to one segment per row. Rows a rich block draws are not
//! indexed; folded blocks are not searched, and the box says so when nothing matched (`No matches · collapsed
//! blocks not searched`).

use crate::ui::design::Stress as _;
use std::collections::HashMap;
use std::sync::Arc;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use crate::store::CellId;
use crate::text::width::grapheme_width;
use crate::text::{clip, str_width};
use crate::ui::cells::{self, RowText};

/// Cells indexed per frame (each may need a layout): a 5,000-cell session is searched in about a second at the
/// frame cap, near a 10 ms frame budget plus 8 ms slices between frames.
pub const CELLS_PER_FRAME: usize = 48;
/// Corpus bytes indexed per frame (at least one cell always is).
pub const BYTES_PER_FRAME: usize = 192 * 1024;
/// Corpora kept for the next query: by count and allocated text and span bytes, so a long session is indexed once per layout, not
/// once per keystroke.
const MAX_CORPORA: usize = 16_384;
const MAX_CORPUS_BYTES: usize = 32 * 1024 * 1024;
/// Maximum matches collected across the transcript for one search query.
pub const MAX_SEARCH_MATCHES: usize = 50_000;
/// Maximum estimated heap bytes held in `SearchState.results`.
pub const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
/// The box's title when it is wide enough.
const SCOPE: &str = " Loaded transcript ";
/// The empty-result text when collapsed blocks exist.
pub fn no_matches_folded() -> String {
    format!(
        "No matches{}collapsed blocks not searched",
        crate::theme::glyphs::set().sep
    )
}

/// What identifies the layout a corpus was made from.
pub type Fingerprint = (u64, u16, u64, bool, bool);

/// Everything a finished pass depended on beyond the query: the transcript's change stamp and the layout flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settled {
    pub generation: u64,
    pub stamp: (u64, usize),
    pub structure: (u64, usize),
    pub content_seq: u64,
    pub visible: usize,
    pub layout: (u16, u64, bool, bool),
}

/// One highlighted run: row `row` of the cell, columns `[start, end)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seg {
    pub row: usize,
    pub start: u16,
    pub end: u16,
}

/// One match: a segment per row it covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CellMatch {
    pub segs: Vec<Seg>,
}

#[derive(Debug, Clone, Copy)]
struct SpanRef {
    start: usize,
    end: usize,
    row: usize,
    col_start: u16,
    col_end: u16,
    /// ASCII word: text offsets map linearly onto columns.
    linear: bool,
}

/// The searchable text of one cell and where each piece of it is drawn.
#[derive(Debug, Clone, Default)]
pub struct Corpus {
    text: String,
    spans: Vec<SpanRef>,
    /// The cell shows a fold marker: hidden rows were not indexed.
    pub folded: bool,
}

impl Corpus {
    pub fn text_len(&self) -> usize {
        self.text.len()
    }

    fn retained_bytes(&self) -> usize {
        self.text.capacity() + self.spans.capacity() * size_of::<SpanRef>()
    }
}

/// Builds the corpus of a cell's rows: words joined by single spaces (a row break is a space), lower-cased, opaque
/// rows skipped.
pub fn build_corpus(rows: &RowText) -> Corpus {
    let mut corpus = Corpus::default();
    for (row, line) in rows.text.iter().enumerate() {
        if cells::is_fold_row(line) {
            corpus.folded = true;
        }
        if rows.opaque.get(row).copied().unwrap_or(false) {
            continue;
        }
        let mut pending_separator = !corpus.text.is_empty();
        if line.is_ascii() && !line.bytes().any(|byte| byte.is_ascii_control()) {
            let bytes = line.as_bytes();
            let mut index = 0;
            while index < bytes.len() {
                if bytes[index] == b' ' {
                    pending_separator = !corpus.text.is_empty();
                    index += 1;
                    continue;
                }
                let mut end = index + 1;
                while end < bytes.len() && bytes[end] != b' ' {
                    end += 1;
                }
                if pending_separator {
                    corpus.text.push(' ');
                    pending_separator = false;
                }
                let start = corpus.text.len();
                corpus.text.push_str(&line[index..end]);
                corpus.text[start..].make_ascii_lowercase();
                corpus.spans.push(SpanRef {
                    start,
                    end: corpus.text.len(),
                    row,
                    col_start: u16::try_from(index).unwrap_or(u16::MAX),
                    col_end: u16::try_from(end).unwrap_or(u16::MAX),
                    linear: true,
                });
                index = end;
            }
            continue;
        }
        let mut col = 0u16;
        for grapheme in line.graphemes(true) {
            let width = u16::try_from(grapheme_width(grapheme)).unwrap_or(0);
            if grapheme.chars().all(char::is_whitespace) {
                pending_separator = !corpus.text.is_empty();
                col = col.saturating_add(width);
                continue;
            }
            if pending_separator {
                corpus.text.push(' ');
                pending_separator = false;
            }
            let start = corpus.text.len();
            if grapheme.is_ascii() {
                corpus.text.push_str(grapheme);
                corpus.text[start..].make_ascii_lowercase();
            } else {
                corpus.text.push_str(&grapheme.to_lowercase());
            }
            corpus.spans.push(SpanRef {
                start,
                end: corpus.text.len(),
                row,
                col_start: col,
                col_end: col.saturating_add(width),
                linear: false,
            });
            col = col.saturating_add(width);
        }
    }
    // An expand hint the width wrapped over two rows still marks the fold.
    if !corpus.folded && corpus.text.contains(cells::FOLD_MARK) {
        corpus.folded = true;
    }
    corpus
}

/// A query as the corpus sees it: lower-cased, whitespace runs collapsed, trimmed.
pub fn normalize_query(query: &str) -> String {
    query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Every match of `query` (already normalized) in `corpus`, left to right, non-overlapping.
pub fn find(corpus: &Corpus, query: &str) -> Vec<CellMatch> {
    if query.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    for (from, found) in corpus.text.match_indices(query) {
        let to = from + found.len();
        let first = corpus.spans.partition_point(|span| span.end <= from);
        let mut segs: Vec<Seg> = Vec::with_capacity(1);
        for span in &corpus.spans[first..] {
            if span.start >= to {
                break;
            }
            let (start, end) = if span.linear {
                let lead = u16::try_from(from.saturating_sub(span.start)).unwrap_or(u16::MAX);
                let end = u16::try_from(to.saturating_sub(span.start)).unwrap_or(u16::MAX);
                (
                    span.col_start.saturating_add(lead),
                    span.col_start.saturating_add(end).min(span.col_end),
                )
            } else {
                (span.col_start, span.col_end)
            };
            match segs.last_mut() {
                Some(previous) if previous.row == span.row && start <= previous.end => {
                    previous.end = previous.end.max(end);
                }
                _ => segs.push(Seg {
                    row: span.row,
                    start,
                    end,
                }),
            }
        }
        if !segs.is_empty() {
            matches.push(CellMatch { segs });
        }
    }
    matches
}

/// How a pass chooses the selected match.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Select {
    /// A new query: the first match at or after the anchor row.
    Query,
    Next,
    Previous,
    /// Keep the selected match (the text changed under it).
    Retain,
}

/// Where the index stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    Idle,
    Pending,
    /// Percent indexed.
    Searching(u8),
    Done,
}

/// A match among the whole transcript's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchRef {
    /// Index among the visible cells.
    pub cell_idx: usize,
    pub id: CellId,
    /// Index among the cell's own matches.
    pub inner: usize,
}

#[derive(Debug)]
struct CellResult {
    fingerprint: Fingerprint,
    generation: u64,
    matches: Vec<CellMatch>,
    folded: bool,
    capped: bool,
}

fn cell_result_bytes(result: &CellResult) -> usize {
    size_of::<CellResult>()
        + result.matches.capacity() * size_of::<CellMatch>()
        + result
            .matches
            .iter()
            .map(|m| m.segs.capacity() * size_of::<Seg>())
            .sum::<usize>()
}

/// Where the buttons of the box are, in columns of the box.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ButtonSpans {
    pub previous: Option<(u16, u16)>,
    pub next: Option<(u16, u16)>,
}

/// The search state.
#[derive(Debug, Default)]
pub struct SearchState {
    pub open: bool,
    pub query: String,
    /// Byte index of the caret in `query`.
    pub cursor: usize,
    generation: u64,
    corpora: HashMap<CellId, (Fingerprint, Arc<Corpus>)>,
    corpus_bytes: usize,
    results: HashMap<CellId, CellResult>,
    result_bytes: usize,
    /// Every match of the loaded transcript, in order (valid when `progress` is `Done`).
    pub matches: Vec<MatchRef>,
    /// True when `matches` hit `MAX_SEARCH_MATCHES` or `results` hit `MAX_RESULT_BYTES`.
    pub matches_capped: bool,
    pub selected: Option<usize>,
    selected_key: Option<(CellId, usize, u16)>,
    pub mode: Option<Select>,
    /// The visible cell and row a new query starts from (set from the viewport top at the next draw).
    pub anchor: Option<(usize, usize)>,
    pub anchor_pending: bool,
    pub progress: Option<Progress>,
    /// Cells looked at while indexing, since the box opened (tests assert a finished search stops walking).
    pub walked: u64,
    /// What the transcript looked like when the last pass finished: a finished search stays finished until it changes.
    pub settled: Option<Settled>,
    /// The next position in an unfinished pass, and the content changes it has already seen.
    pub partial: Option<(Settled, usize)>,
    /// Some cell holds collapsed blocks.
    pub folded: bool,
    first_folded: Option<usize>,
    /// The `store.transcript.search_seq` last honoured.
    pub seen_seq: u64,
    dirty: bool,
}

impl SearchState {
    pub fn open(&mut self) {
        if !self.open {
            self.open = true;
            self.mode = Some(Select::Query);
            self.anchor_pending = true;
        }
    }

    /// Closes the box and forgets everything indexed.
    pub fn close(&mut self) {
        let seen = self.seen_seq;
        *self = Self::default();
        self.seen_seq = seen;
    }

    fn changed(&mut self) {
        // A new query starts from the selected match, else from the viewport top (`updateSearchQuery`).
        let selected = self
            .selected
            .and_then(|index| self.matches.get(index))
            .and_then(|found| Some((found.cell_idx, self.segment(found)?.row)));
        self.generation += 1;
        self.mode = Some(Select::Query);
        match selected {
            Some(anchor) => {
                self.anchor = Some(anchor);
                self.anchor_pending = false;
            }
            None => self.anchor_pending = true,
        }
        self.dirty = true;
        let empty = self.query.trim().is_empty();
        self.progress = if empty {
            Some(Progress::Idle)
        } else {
            Some(Progress::Pending)
        };
        if empty {
            self.matches = Vec::new();
            self.results = HashMap::new();
            self.result_bytes = 0;
            self.matches_capped = false;
            self.selected = None;
            self.selected_key = None;
        }
    }

    pub fn insert(&mut self, text: &str) {
        let clean: String = text.chars().filter(|ch| !ch.is_control()).collect();
        if clean.is_empty() {
            return;
        }
        self.query.insert_str(self.cursor, &clean);
        self.cursor += clean.len();
        self.changed();
    }

    fn previous_boundary(&self, from: usize) -> usize {
        self.query[..from]
            .grapheme_indices(true)
            .next_back()
            .map_or(0, |(index, _)| index)
    }

    fn next_boundary(&self, from: usize) -> usize {
        self.query[from..]
            .graphemes(true)
            .next()
            .map_or(from, |grapheme| from + grapheme.len())
    }

    fn word_start(&self, from: usize) -> usize {
        let before = &self.query[..from];
        let trimmed = before.trim_end();
        trimmed
            .rfind(char::is_whitespace)
            .map_or(0, |index| index + 1)
    }

    /// Edits the query with a key; `false` when the key is not an editing key.
    pub fn edit(&mut self, key: &KeyEvent) -> bool {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        match key.code {
            KeyCode::Char(ch) if !control && !alt => {
                let mut buffer = [0u8; 4];
                self.insert(ch.encode_utf8(&mut buffer));
            }
            KeyCode::Backspace if !control => {
                if self.cursor > 0 {
                    let start = if alt {
                        self.word_start(self.cursor)
                    } else {
                        self.previous_boundary(self.cursor)
                    };
                    self.query.replace_range(start..self.cursor, "");
                    self.cursor = start;
                    self.changed();
                }
            }
            KeyCode::Delete => {
                if self.cursor < self.query.len() {
                    let end = self.next_boundary(self.cursor);
                    self.query.replace_range(self.cursor..end, "");
                    self.changed();
                }
            }
            KeyCode::Left => {
                self.cursor = if control || alt {
                    self.word_start(self.cursor)
                } else {
                    self.previous_boundary(self.cursor)
                };
            }
            KeyCode::Right => {
                self.cursor = if control || alt {
                    let rest = &self.query[self.cursor..];
                    let skipped = rest.len() - rest.trim_start().len();
                    let word = rest.trim_start();
                    let end = word.find(char::is_whitespace).unwrap_or(word.len());
                    self.cursor + skipped + end
                } else {
                    self.next_boundary(self.cursor)
                };
            }
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = self.query.len(),
            KeyCode::Char('a') if control => self.cursor = 0,
            KeyCode::Char('e') if control => self.cursor = self.query.len(),
            KeyCode::Char('w') if control => {
                let start = self.word_start(self.cursor);
                if start < self.cursor {
                    self.query.replace_range(start..self.cursor, "");
                    self.cursor = start;
                    self.changed();
                }
            }
            KeyCode::Char('u') if control => {
                if self.cursor > 0 {
                    self.query.replace_range(..self.cursor, "");
                    self.cursor = 0;
                    self.changed();
                }
            }
            KeyCode::Char('k') if control => {
                if self.cursor < self.query.len() {
                    self.query.truncate(self.cursor);
                    self.changed();
                }
            }
            _ => return false,
        }
        true
    }

    /// Asks for the next (`1`) or previous (`-1`) match.
    pub fn navigate(&mut self, direction: i8) {
        if self.query.trim().is_empty() {
            return;
        }
        self.mode = Some(if direction < 0 {
            Select::Previous
        } else {
            Select::Next
        });
    }

    /// Whether `id`'s result is current for this query and layout.
    pub fn is_fresh(&self, id: &CellId, fingerprint: Fingerprint) -> bool {
        self.results.get(id).is_some_and(|result| {
            result.generation == self.generation && result.fingerprint == fingerprint
        })
    }

    /// The current query's generation (it bumps whenever the query changes).
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Advance in the finished list without rebuilding every match on each Enter.
    pub(super) fn navigate_ready(&mut self, now: &Settled) -> bool {
        if self.settled.as_ref() != Some(now) || self.dirty || self.partial.is_some() {
            return false;
        }
        let count = self.matches.len();
        let index = match self.mode {
            Some(Select::Next) if count > 0 => Some(self.selected.map_or(0, |i| (i + 1) % count)),
            Some(Select::Previous) if count > 0 => {
                Some(self.selected.map_or(count - 1, |i| (i + count - 1) % count))
            }
            Some(Select::Next | Select::Previous) => None,
            _ => return false,
        };
        self.remember(index);
        true
    }

    /// Whether the last pass finished against exactly `now` and nothing is waiting on it (no jump to a match, no new
    /// result to list): the per-cell walk would find every result fresh again.
    pub fn is_settled(&self, now: &Settled) -> bool {
        self.progress == Some(Progress::Done)
            && self.settled.as_ref() == Some(now)
            && !self.dirty
            && matches!(self.mode, None | Some(Select::Retain))
    }

    /// Whether there is anything to search for.
    pub fn is_searching(&self) -> bool {
        self.open && !self.query.trim().is_empty()
    }

    /// Indexes one cell: builds (or reuses) its corpus and matches the query. Returns the corpus text size.
    #[cfg(test)]
    fn process(&mut self, id: &CellId, fingerprint: Fingerprint, rows: &RowText) -> usize {
        self.process_with(id, fingerprint, &normalize_query(&self.query), || {
            Arc::new(rows.clone())
        })
    }

    /// Amortize removals over a batch, as the layout cache does. An append needs no scan.
    pub(super) fn trim(&mut self, live: usize, alive: impl Fn(&CellId) -> bool) {
        if self.results.len().max(self.corpora.len()) <= live + 256 {
            return;
        }
        self.results.retain(|id, _| alive(id));
        self.result_bytes = self.results.values().map(cell_result_bytes).sum();
        self.corpora.retain(|id, _| alive(id));
        self.corpus_bytes = self.corpora.values().map(|(_, c)| c.retained_bytes()).sum();
    }

    /// Reading rows can rebuild an evicted layout. A query-only change needs just the cached corpus.
    pub(super) fn process_with(
        &mut self,
        id: &CellId,
        fingerprint: Fingerprint,
        query: &str,
        rows: impl FnOnce() -> Arc<RowText>,
    ) -> usize {
        let corpus = match self.corpora.get(id) {
            Some((known, corpus)) if *known == fingerprint => corpus.clone(),
            _ => {
                if let Some((_, old)) = self.corpora.remove(id) {
                    self.corpus_bytes -= old.retained_bytes();
                }
                let corpus = Arc::new(build_corpus(&rows()));
                let bytes = corpus.retained_bytes();
                // Keep the cached prefix when a long scan reaches the budget. Clearing it here
                // would rebuild every layout on every keystroke in a session over the limit.
                if self.corpora.len() < MAX_CORPORA && bytes <= MAX_CORPUS_BYTES - self.corpus_bytes
                {
                    self.corpus_bytes += bytes;
                    self.corpora
                        .insert(id.clone(), (fingerprint, corpus.clone()));
                }
                corpus
            }
        };
        if let Some(old) = self.results.remove(id) {
            self.result_bytes = self.result_bytes.saturating_sub(cell_result_bytes(&old));
        }
        let mut matches = find(&corpus, query);
        let budget = MAX_RESULT_BYTES.saturating_sub(self.result_bytes);
        let base_overhead = size_of::<CellResult>();
        let mut capped = false;
        if budget <= base_overhead {
            if !matches.is_empty() {
                matches.clear();
                matches.shrink_to_fit();
                capped = true;
                self.matches_capped = true;
            }
        } else {
            let mut kept = 0usize;
            let mut used = base_overhead;
            for m in &matches {
                let cost = size_of::<CellMatch>() + m.segs.capacity() * size_of::<Seg>();
                if used + cost > budget {
                    capped = true;
                    self.matches_capped = true;
                    break;
                }
                used += cost;
                kept += 1;
            }
            if kept < matches.len() {
                matches.truncate(kept);
                matches.shrink_to_fit();
            }
        }
        let entry = CellResult {
            fingerprint,
            generation: self.generation,
            matches,
            folded: corpus.folded,
            capped,
        };
        self.result_bytes += cell_result_bytes(&entry);
        self.results.insert(id.clone(), entry);
        self.dirty = true;
        corpus.text_len()
    }

    #[cfg(test)]
    fn finalize(&mut self, ids: &[&CellId]) -> bool {
        self.finalize_from(0, ids.iter().copied())
    }

    /// Reuse a completed prefix when only the tail changed. A new query or structural change
    /// starts at zero, even if every remaining cell already has a cached result.
    pub(super) fn finalize_from<'a>(
        &mut self,
        start: usize,
        ids: impl Iterator<Item = &'a CellId>,
    ) -> bool {
        self.progress = Some(Progress::Done);
        let mode = self.mode.unwrap_or(Select::Retain);
        self.dirty = false;
        let previous = self.selected_key.clone();
        self.matches
            .truncate(self.matches.partition_point(|found| found.cell_idx < start));
        if start == 0 {
            self.matches_capped = self.result_bytes >= MAX_RESULT_BYTES;
        }
        self.first_folded = self.first_folded.filter(|&idx| idx < start);
        for (offset, id) in ids.enumerate() {
            if let Some(result) = self.results.get(id) {
                let cell_idx = start + offset;
                if result.folded {
                    self.first_folded.get_or_insert(cell_idx);
                }
                if result.capped {
                    self.matches_capped = true;
                }
                for inner in 0..result.matches.len() {
                    if self.matches.len() >= MAX_SEARCH_MATCHES {
                        self.matches_capped = true;
                        break;
                    }
                    self.matches.push(MatchRef {
                        cell_idx,
                        id: id.clone(),
                        inner,
                    });
                }
            }
        }
        self.folded = self.first_folded.is_some();
        let count = self.matches.len();
        let exact = previous.and_then(|(id, row, col)| {
            self.matches.iter().position(|found| {
                found.id == id
                    && self
                        .segment(found)
                        .is_some_and(|seg| seg.row == row && seg.start == col)
            })
        });
        let selected = if count == 0 {
            None
        } else {
            Some(match mode {
                Select::Query => {
                    let anchor = self.anchor.unwrap_or((0, 0));
                    self.matches
                        .iter()
                        .position(|found| {
                            let row = self.segment(found).map_or(0, |seg| seg.row);
                            (found.cell_idx, row) >= anchor
                        })
                        .unwrap_or(0)
                }
                Select::Next => {
                    let base = exact.or(self.selected.map(|index| index.min(count - 1)));
                    base.map_or(0, |index| (index + 1) % count)
                }
                Select::Previous => {
                    let base = exact.or(self.selected.map(|index| index.min(count - 1)));
                    base.map_or(count - 1, |index| (index + count - 1) % count)
                }
                Select::Retain => {
                    exact.unwrap_or_else(|| self.selected.map_or(0, |index| index.min(count - 1)))
                }
            })
        };
        self.remember(selected);
        mode != Select::Retain && selected.is_some()
    }

    fn remember(&mut self, selected: Option<usize>) {
        self.selected = selected;
        self.selected_key = selected.and_then(|index| {
            let found = self.matches.get(index)?;
            let seg = self.segment(found)?;
            Some((found.id.clone(), seg.row, seg.start))
        });
        self.mode = Some(Select::Retain);
    }

    /// The first segment of a match.
    fn segment(&self, found: &MatchRef) -> Option<Seg> {
        self.cell_match(&found.id, found.inner)
            .and_then(|matched| matched.segs.first().copied())
    }

    /// A cell's own match.
    pub fn cell_match(&self, id: &CellId, inner: usize) -> Option<&CellMatch> {
        self.results.get(id)?.matches.get(inner)
    }

    /// A cell's matches, for the highlight pass.
    pub fn cell_matches(&self, id: &CellId) -> &[CellMatch] {
        self.results
            .get(id)
            .filter(|r| r.generation == self.generation)
            .map_or(&[][..], |result| result.matches.as_slice())
    }

    /// The selected match, with its cell.
    pub fn selected_match(&self) -> Option<(&MatchRef, &CellMatch)> {
        let found = self.matches.get(self.selected?)?;
        Some((found, self.cell_match(&found.id, found.inner)?))
    }

    /// Records progress while cells are still being indexed.
    pub fn set_progress(&mut self, done: usize, total: usize) {
        self.progress = Some(if total == 0 {
            Progress::Done
        } else {
            Progress::Searching(
                u8::try_from(done * 100 / total.max(1))
                    .unwrap_or(99)
                    .min(99),
            )
        });
    }

    /// The result text of the box.
    pub fn result_text(&self, inner_width: usize) -> String {
        if normalize_query(&self.query).is_empty() {
            return String::new();
        }
        match self.progress {
            Some(Progress::Pending) | None => {
                format!("Searching{}", crate::theme::glyphs::set().ellipsis)
            }
            Some(Progress::Searching(percent)) => format!("Searching {percent}%"),
            Some(Progress::Idle) => String::new(),
            Some(Progress::Done) => {
                if self.matches.is_empty() {
                    let folded = no_matches_folded();
                    let compact = "0 matches (folded)";
                    if self.folded && str_width(&folded) + 2 <= inner_width / 2 {
                        folded
                    } else if self.folded
                        && str_width(compact) + 2
                            <= inner_width.saturating_sub(min_input(inner_width))
                    {
                        compact.to_string()
                    } else {
                        "No matches".to_string()
                    }
                } else if self.matches_capped {
                    if self.matches.len() >= MAX_SEARCH_MATCHES {
                        format!(
                            "{}/50,000+ matches",
                            self.selected.map_or(0, |index| index + 1)
                        )
                    } else {
                        format!(
                            "{}/{}+ matches",
                            self.selected.map_or(0, |index| index + 1),
                            self.matches.len()
                        )
                    }
                } else {
                    format!(
                        "{}/{}",
                        self.selected.map_or(0, |index| index + 1),
                        self.matches.len()
                    )
                }
            }
        }
    }
}

/// Styles of the box.
#[derive(Debug, Clone, Copy)]
pub struct BoxStyles {
    pub base: Style,
    pub dim: Style,
    pub hovered: Style,
}

/// The rendered box: three lines and where its buttons sit.
#[derive(Debug, Clone)]
pub struct BoxRender {
    pub lines: Vec<Line<'static>>,
    pub buttons: ButtonSpans,
}

fn title_case(key: &str) -> String {
    key.split('+')
        .map(|part| {
            let mut chars = part.chars();
            chars.next().map_or_else(String::new, |first| {
                first.to_uppercase().collect::<String>() + chars.as_str()
            })
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// The part of the query that fits `width` cells with the caret in view, drawn with a reverse-video caret.
fn input_spans(query: &str, cursor: usize, width: usize, base: Style) -> Vec<Span<'static>> {
    if width == 0 {
        return Vec::new();
    }
    let before = &query[..cursor];
    let after = &query[cursor..];
    let under_caret = after
        .graphemes(true)
        .next()
        .filter(|grapheme| grapheme_width(grapheme).max(1) <= width);
    let caret_width = under_caret.map_or(1, |grapheme| grapheme_width(grapheme).max(1));
    // Drop leading text until the caret cell fits.
    let mut start = 0usize;
    let mut room = str_width(before) + caret_width;
    for (index, grapheme) in before.grapheme_indices(true) {
        if room <= width {
            break;
        }
        room -= grapheme_width(grapheme);
        start = index + grapheme.len();
    }
    let shown_before = &before[start..];
    let mut spans = vec![Span::styled(shown_before.to_string(), base)];
    let used = str_width(shown_before);
    let caret_style = base.emphasize(crate::ui::design::Emphasis::Reverse);
    match under_caret {
        Some(grapheme) => {
            spans.push(Span::styled(grapheme.to_string(), caret_style));
            let rest = &after[grapheme.len()..];
            let room = width.saturating_sub(used + caret_width);
            spans.push(Span::styled(clip(rest, room), base));
        }
        None => spans.push(Span::styled(" ".to_string(), caret_style)),
    }
    spans
}

/// Columns the query keeps before the match status takes any: half the box, between 8 and 16.
fn min_input(inner: usize) -> usize {
    (inner / 2).clamp(8, 16)
}

/// The three rows of the search box at `width`. `previous_key` and `next_key` are the
/// bound keys (`None` shows `Unbound`).
pub fn render_box(
    width: u16,
    query: &str,
    cursor: usize,
    result: &str,
    previous_key: Option<&str>,
    next_key: Option<&str>,
    hover: Option<i8>,
    styles: BoxStyles,
) -> BoxRender {
    let width = usize::from(width.max(1));
    let set = crate::theme::glyphs::set();
    if width == 1 {
        return BoxRender {
            lines: [set.corner_tl, set.border_v, set.corner_bl]
                .into_iter()
                .map(|row| Line::from(Span::styled(row, styles.base)))
                .collect(),
            buttons: ButtonSpans::default(),
        };
    }
    let inner = width - 2;
    let key_text = |key: Option<&str>| key.map_or_else(|| "Unbound".to_string(), title_case);
    let result_space = inner
        .saturating_sub(3)
        .min(inner.saturating_sub(min_input(inner)));
    let visible_result = if str_width(result) > result_space && result_space > 1 {
        format!(
            "{}{}",
            clip(result, result_space - 1),
            crate::theme::glyphs::set().ellipsis
        )
    } else {
        clip(result, result_space)
    };
    let result_text = if visible_result.is_empty() {
        String::new()
    } else {
        format!(" {visible_result} ")
    };
    let input_width = inner.saturating_sub(str_width(&result_text));
    let mut content = input_spans(query, cursor, input_width, styles.base);
    let used: usize = content.iter().map(|span| str_width(&span.content)).sum();
    if input_width > used {
        content.push(Span::styled(" ".repeat(input_width - used), styles.base));
    }
    if !result_text.is_empty() {
        content.push(Span::styled(result_text, styles.dim));
    }

    let mut previous = format!("{} {}", set.arrow_up, key_text(previous_key));
    let mut next = format!("{} {}", set.arrow_down, key_text(next_key));
    let mut separator = set.sep;
    let gap = 1usize;
    let available = inner.saturating_sub(gap * 2 + 1);
    let mut controls = str_width(&previous) + str_width(separator) + str_width(&next);
    if controls > available {
        previous = set.arrow_up.to_string();
        next = set.arrow_down.to_string();
        separator = " ";
        controls = str_width(&previous) + str_width(separator) + str_width(&next);
    }
    let show = controls <= available;
    let outer_gaps = if show { gap * 2 } else { 0 };
    let right_rule = usize::from(show && inner > controls + outer_gaps);
    let left_rule = inner.saturating_sub(if show { controls } else { 0 } + outer_gaps + right_rule);
    let previous_start = 1 + left_rule + gap;
    let previous_end = previous_start + str_width(&previous);
    let next_start = previous_end + str_width(separator);
    let next_end = next_start + str_width(&next);
    let col = |value: usize| u16::try_from(value).unwrap_or(u16::MAX);
    let buttons = if show {
        ButtonSpans {
            previous: Some((col(previous_start), col(previous_end))),
            next: Some((col(next_start), col(next_end))),
        }
    } else {
        ButtonSpans::default()
    };

    let scope = if inner >= 19 { SCOPE } else { "" };
    let top = format!(
        "{}{scope}{}{}",
        set.corner_tl,
        set.rule.repeat(inner - scope.chars().count()),
        set.corner_tr
    );
    let mut middle = vec![Span::styled(set.border_v, styles.base)];
    middle.extend(content);
    middle.push(Span::styled(set.border_v, styles.base));
    let mut bottom = vec![Span::styled(
        format!("{}{}", set.corner_bl, set.rule.repeat(left_rule)),
        styles.base,
    )];
    if show {
        let style_for = |direction: i8| {
            if hover == Some(direction) {
                styles.hovered
            } else {
                styles.base
            }
        };
        bottom.push(Span::styled(" ", styles.base));
        bottom.push(Span::styled(previous, style_for(-1)));
        bottom.push(Span::styled(separator, styles.base));
        bottom.push(Span::styled(next, style_for(1)));
        bottom.push(Span::styled(" ", styles.base));
    }
    bottom.push(Span::styled(
        format!("{}{}", set.rule.repeat(right_rule), set.corner_br),
        styles.base,
    ));
    BoxRender {
        lines: vec![
            Line::from(Span::styled(top, styles.base)),
            Line::from(middle),
            Line::from(bottom),
        ],
        buttons,
    }
}

/// The box rectangle: top-right of `body`, 40% wide (at least 32), one cell of margin.
pub fn box_rect(body: Rect) -> Rect {
    let available = body.width.saturating_sub(2).max(1);
    let forty_percent = u16::try_from(u32::from(body.width) * 2 / 5).unwrap_or(u16::MAX);
    let width = forty_percent.max(32).min(available);
    Rect {
        x: body.right().saturating_sub(width + 1).max(body.x),
        y: body.y + u16::from(body.height > 3),
        width,
        height: 3.min(body.height),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Modifier;

    fn rows(lines: &[&str]) -> RowText {
        RowText {
            text: lines.iter().map(|line| (*line).to_string()).collect(),
            opaque: vec![false; lines.len()],
            ..RowText::default()
        }
    }

    fn id(name: &str) -> CellId {
        CellId::Message(name.to_string())
    }

    const FP: Fingerprint = (1, 80, 0, false, false);

    #[test]
    fn a_full_index_reuses_its_prefix_and_counts_span_storage() {
        let mut search = SearchState::default();
        search.insert("needle");
        let line = rows(&["needle λ"]);
        let retained = build_corpus(&line).retained_bytes();
        assert!(retained > "needle λ".len());
        search.process(&id("first"), FP, &line);
        assert_eq!(search.corpus_bytes, retained);
        search.corpus_bytes = MAX_CORPUS_BYTES - 1;
        search.process(&id("next"), FP, &line);
        assert!(!search.corpora.contains_key(&id("next")));
        assert_eq!(search.cell_matches(&id("next")).len(), 1);
        search.process_with(&id("first"), FP, "λ", || panic!("re-read cached rows"));
        assert_eq!(search.corpus_bytes, MAX_CORPUS_BYTES - 1);
    }

    #[test]
    fn removed_cells_and_cleared_queries_release_results() {
        let mut search = SearchState::default();
        search.insert("needle");
        let line = rows(&["needle"]);
        for n in 0..300 {
            search.process(&CellId::Local(n), FP, &line);
        }
        search.trim(1, |cell| *cell == CellId::Local(1));
        assert_eq!(search.corpora.len(), 1);
        assert_eq!(search.results.len(), 1);
        assert_eq!(search.corpus_bytes, build_corpus(&line).retained_bytes());
        search.query.clear();
        search.changed();
        assert_eq!(search.results.capacity(), 0);
        assert_eq!(search.matches.capacity(), 0);
    }

    fn styles() -> BoxStyles {
        BoxStyles {
            base: Style::default(),
            dim: Style::default().emphasize(crate::ui::design::Emphasis::Dim),
            hovered: Style::default().emphasize(crate::ui::design::Emphasis::Underline),
        }
    }

    fn text_of(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn finds_matches_case_insensitively_with_their_columns() {
        let corpus = build_corpus(&rows(&["Hello World, hello rust"]));
        let found = find(&corpus, "hello");
        let spans: Vec<(u16, u16)> = found
            .iter()
            .map(|m| (m.segs[0].start, m.segs[0].end))
            .collect();
        assert_eq!(spans, vec![(0, 5), (13, 18)]);
        let partial = find(&corpus, "orl");
        assert_eq!(
            partial[0].segs[0],
            Seg {
                row: 0,
                start: 7,
                end: 10
            }
        );
    }

    #[test]
    fn a_match_spans_the_wrap_between_rows() {
        let corpus = build_corpus(&rows(&["the quick brown", "fox jumps over"]));
        let found = find(&corpus, "brown fox");
        assert_eq!(found.len(), 1);
        assert_eq!(
            found[0].segs,
            vec![
                Seg {
                    row: 0,
                    start: 10,
                    end: 15
                },
                Seg {
                    row: 1,
                    start: 0,
                    end: 3
                },
            ]
        );
    }

    #[test]
    fn whitespace_runs_collapse_and_wide_characters_keep_their_columns() {
        let corpus = build_corpus(&rows(&["a    b", "日本 語 xyz"]));
        assert_eq!(find(&corpus, &normalize_query("a  b")).len(), 1);
        let found = find(&corpus, "語");
        assert_eq!(
            found[0].segs[0],
            Seg {
                row: 1,
                start: 5,
                end: 7
            }
        );
        let found = find(&corpus, "xyz");
        assert_eq!(
            found[0].segs[0],
            Seg {
                row: 1,
                start: 8,
                end: 11
            }
        );
    }

    #[test]
    fn a_new_query_starts_from_the_selected_match_not_the_viewport() {
        let mut search = indexed(
            &[("a", &["ca one"]), ("b", &["ca two"]), ("c", &["ca three"])],
            "ca",
        );
        let (a, b, c) = (id("a"), id("b"), id("c"));
        let ids = [&a, &b, &c];
        search.anchor = Some((0, 0));
        search.anchor_pending = false;
        search.finalize(&ids);
        search.navigate(1);
        search.finalize(&ids);
        assert_eq!(search.selected, Some(1));
        search.insert("t");
        assert!(!search.anchor_pending, "the selected match is the anchor");
        assert_eq!(search.anchor, Some((1, 0)));
        for (name, lines) in [("a", ["cat one"]), ("b", ["cat two"]), ("c", ["cat three"])] {
            search.process(&id(name), (2, 80, 0, false, false), &rows(&lines));
        }
        search.finalize(&ids);
        assert_eq!(
            search.selected,
            Some(1),
            "typing on keeps the match in view"
        );
        // With nothing selected the viewport top decides at the next draw.
        let mut fresh = SearchState::default();
        fresh.open();
        fresh.insert("x");
        assert!(fresh.anchor_pending);
    }

    #[test]
    fn a_wrapped_expand_hint_still_marks_the_cell_folded() {
        let corpus = build_corpus(&rows(&[
            "head",
            " … 9 lines hidden (ctrl+o or click to",
            " expand)",
            "tail",
        ]));
        assert!(corpus.folded);
        assert!(!build_corpus(&rows(&["nothing hidden here"])).folded);
    }

    #[test]
    fn opaque_rows_are_not_searched_and_fold_markers_are_noted() {
        let mut text = rows(&[
            "visible",
            "hidden in a block",
            "… 5 lines hidden (ctrl+o to expand)",
        ]);
        text.opaque[1] = true;
        let corpus = build_corpus(&text);
        assert!(find(&corpus, "hidden in").is_empty());
        assert!(corpus.folded);
        assert_eq!(find(&corpus, "visible").len(), 1);
    }

    #[test]
    fn typing_edits_the_query_at_the_caret_and_restarts_the_search() {
        let mut search = SearchState::default();
        search.open();
        for ch in "helo".chars() {
            assert!(search.edit(&KeyEvent::new(KeyCode::Char(ch), KeyModifiers::NONE)));
        }
        assert_eq!(search.query, "helo");
        search.edit(&KeyEvent::new(KeyCode::Left, KeyModifiers::NONE));
        search.edit(&KeyEvent::new(KeyCode::Char('l'), KeyModifiers::NONE));
        assert_eq!(search.query, "hello");
        assert_eq!(search.cursor, 4);
        search.edit(&KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE));
        assert_eq!(search.query, "helo");
        search.edit(&KeyEvent::new(KeyCode::Char('w'), KeyModifiers::CONTROL));
        assert_eq!(search.query, "o");
        search.edit(&KeyEvent::new(KeyCode::Char('k'), KeyModifiers::CONTROL));
        assert_eq!(search.query, "");
        assert!(!search.edit(&KeyEvent::new(KeyCode::F(5), KeyModifiers::NONE)));
        search.insert("日本\n語");
        assert_eq!(search.query, "日本語");
        search.edit(&KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE));
        assert_eq!(search.query, "日本");
    }

    fn indexed(texts: &[(&str, &[&str])], query: &str) -> SearchState {
        let mut search = SearchState::default();
        search.open();
        search.insert(query);
        for (name, lines) in texts {
            search.process(&id(name), FP, &rows(lines));
        }
        search
    }

    #[test]
    fn selects_the_first_match_at_or_after_the_anchor_then_walks_with_wraparound() {
        let mut search = indexed(
            &[
                ("a", &["foo one"]),
                ("b", &["nothing"]),
                ("c", &["foo two", "foo three"]),
            ],
            "foo",
        );
        let (a, b, c) = (id("a"), id("b"), id("c"));
        let ids = [&a, &b, &c];
        search.anchor = Some((1, 0));
        search.anchor_pending = false;
        assert!(search.finalize(&ids), "a new query reveals its match");
        assert_eq!(search.matches.len(), 3);
        assert_eq!(search.selected, Some(1), "starts from the anchor");
        assert_eq!(search.result_text(80), "2/3");
        search.navigate(1);
        search.finalize(&ids);
        assert_eq!(search.selected, Some(2));
        search.navigate(1);
        search.finalize(&ids);
        assert_eq!(search.selected, Some(0), "next wraps");
        search.navigate(-1);
        search.finalize(&ids);
        assert_eq!(search.selected, Some(2), "previous wraps");
    }

    #[test]
    fn the_selection_follows_its_match_when_text_changes_and_no_match_says_so() {
        let mut search = indexed(&[("a", &["foo"]), ("c", &["foo"])], "foo");
        let (a, c) = (id("a"), id("c"));
        search.anchor = Some((0, 0));
        search.finalize(&[&a, &c]);
        search.navigate(1);
        search.finalize(&[&a, &c]);
        assert_eq!(search.selected, Some(1));
        // A cell before it gains a match: the selection stays on the same match.
        search.process(&a, (2, 80, 0, false, false), &rows(&["foo foo"]));
        search.finalize(&[&a, &c]);
        assert_eq!(search.matches.len(), 3);
        assert_eq!(search.selected, Some(2));
        let mut empty = indexed(&[("a", &["x"])], "zzz");
        empty.finalize(&[&a]);
        assert_eq!(empty.result_text(80), "No matches");
        empty.folded = true;
        assert_eq!(empty.result_text(200), no_matches_folded());
        assert_eq!(empty.result_text(40), "0 matches (folded)");
        assert_eq!(empty.result_text(20), "No matches");
    }

    #[test]
    fn results_say_searching_until_every_cell_is_indexed() {
        let mut search = SearchState::default();
        search.open();
        search.insert("a");
        assert_eq!(search.result_text(80), "Searching…");
        search.set_progress(3, 12);
        assert_eq!(search.result_text(80), "Searching 25%");
        let a = id("a");
        assert!(!search.is_fresh(&a, FP));
        search.process(&a, FP, &rows(&["a"]));
        assert!(search.is_fresh(&a, FP));
        assert!(
            !search.is_fresh(&a, (9, 80, 0, false, false)),
            "a changed layout is stale"
        );
        search.insert("b");
        assert!(!search.is_fresh(&a, FP), "a new query is stale");
    }

    #[test]
    fn the_box_has_three_rows_of_the_requested_width_with_buttons() {
        for width in [80u16, 40, 32, 24, 10, 2, 1] {
            let render = render_box(
                width,
                "query",
                5,
                "2/9",
                Some("shift+enter"),
                Some("enter"),
                None,
                styles(),
            );
            assert_eq!(render.lines.len(), 3);
            for line in &render.lines {
                assert_eq!(
                    str_width(&text_of(line)),
                    usize::from(width),
                    "width {width}: {:?}",
                    text_of(line)
                );
            }
        }
        let wide = render_box(
            60,
            "q",
            1,
            "",
            Some("shift+enter"),
            Some("enter"),
            None,
            styles(),
        );
        let top = text_of(&wide.lines[0]);
        assert!(top.starts_with("╭ Loaded transcript ─"), "{top}");
        let bottom = text_of(&wide.lines[2]);
        assert!(bottom.contains("↑ Shift+Enter · ↓ Enter"), "{bottom}");
        let (start, end) = wide.buttons.previous.unwrap_or((0, 0));
        let chars: Vec<char> = bottom.chars().collect();
        assert_eq!(
            chars[usize::from(start)..usize::from(end)]
                .iter()
                .collect::<String>(),
            "↑ Shift+Enter"
        );
        let narrow = render_box(
            24,
            "q",
            1,
            "",
            Some("shift+enter"),
            Some("enter"),
            None,
            styles(),
        );
        assert!(
            text_of(&narrow.lines[2]).contains("↑ ↓"),
            "{}",
            text_of(&narrow.lines[2])
        );
        let tight = render_box(
            20,
            "q",
            1,
            "",
            Some("shift+enter"),
            Some("enter"),
            None,
            styles(),
        );
        assert!(
            !text_of(&tight.lines[0]).contains("Loaded"),
            "no scope when narrow"
        );
        let tiny = render_box(
            6,
            "q",
            1,
            "",
            Some("shift+enter"),
            Some("enter"),
            None,
            styles(),
        );
        assert_eq!(tiny.buttons, ButtonSpans::default());
        let unbound = render_box(60, "", 0, "", None, None, None, styles());
        assert!(text_of(&unbound.lines[2]).contains("↑ Unbound"));
    }

    #[test]
    fn the_caret_scrolls_the_input_and_the_hovered_button_is_underlined() {
        let render = render_box(
            20,
            "a long query that does not fit",
            30,
            "1/2",
            Some("shift+enter"),
            Some("enter"),
            Some(1),
            styles(),
        );
        let middle = text_of(&render.lines[1]);
        assert_eq!(str_width(&middle), 20);
        assert!(middle.contains("fit"), "{middle}");
        let hovered = render_box(
            60,
            "q",
            1,
            "",
            Some("shift+enter"),
            Some("enter"),
            Some(-1),
            styles(),
        );
        let underlined: Vec<&str> = hovered.lines[2]
            .spans
            .iter()
            .filter(|span| span.style.add_modifier.contains(Modifier::UNDERLINED))
            .map(|span| span.content.as_ref())
            .collect();
        assert_eq!(underlined, vec!["↑ Shift+Enter"]);
    }

    #[test]
    fn the_box_sits_top_right_with_a_margin() {
        let rect = box_rect(Rect::new(0, 0, 100, 30));
        assert_eq!(rect.width, 40);
        assert_eq!(rect.x + rect.width + 1, 100);
        assert_eq!((rect.y, rect.height), (1, 3));
        assert_eq!(box_rect(Rect::new(0, 0, 50, 30)).width, 32);
        assert_eq!(box_rect(Rect::new(0, 0, 20, 30)).width, 18);
        let tiny = box_rect(Rect::new(0, 0, 20, 2));
        assert_eq!((tiny.y, tiny.height), (0, 2));
        let huge = box_rect(Rect::new(0, 0, 60_000, 10));
        assert_eq!(huge.width, 24_000);
    }
}
