//! Diff blocks: per-file head `<op> <path> [from →] +A -R` and the patch under it, in the numbered edit form
//! (`+12 text`) or the unified form (`@@` hunks), with line and word tints, bold word fallback, paired word diff and
//! per-block syntax highlighting. Port of `theme/diff.ts` (`renderDiff`).
//!
//! Line tints 0.16 (dark) or 0.12 (light) and
//! word tints 0.4 or 0.3 mixed from the diff colours over the terminal background, off for 16 colours, no colour and
//! themes that paint tool backgrounds; word emphasis only for equal-sized change blocks of at most 8 lines per side,
//! never for rewrites (under half the line shared) or pairs over 16 KiB; tabs become three spaces.

use crate::ui::design::{DiffRole, Stress as _};
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};

use crate::protocol::display::{DiffBlock, DiffFile, DiffOperation, clip, is_unified_diff};
use crate::text::{line_width, str_width};
#[cfg(test)]
use crate::theme::oklab::mix_srgb;
use crate::theme::{Appearance, ColorMode, Rgb, Token, glyphs};
use crate::ui::component::Ctx;
use crate::ui::markdown::highlight::LineHighlighter;

/// Share of the diff colour mixed into a changed line (dark, light).
const LINE_TINT: (f32, f32) = (0.16, 0.12);
/// Share of the diff colour mixed into a changed word (dark, light).
const WORD_TINT: (f32, f32) = (0.4, 0.3);
/// A pair whose shared text is under this share of the longer line is a rewrite: no word emphasis.
const MIN_SHARED_SHARE: f64 = 0.5;
/// Paired word emphasis only for blocks up to this many lines per side.
const MAX_PAIRED_LINES: usize = 8;
/// Word emphasis is skipped for pairs longer than this (characters, both lines together).
const WORD_DIFF_MAX_CHARS: usize = 16 * 1024;
/// The most edits a word diff may take before emphasis is dropped (`maxEditLength`).
const WORD_DIFF_MAX_EDITS: usize = 200;
/// Cells of the word-diff table; a pair needing more is drawn without emphasis (the Node diff's 5 ms timeout).
const WORD_DIFF_MAX_CELLS: usize = 1_000_000;
/// Total word-diff DP cells allowed across all hunks in one diff cell.
const CELL_DP_BUDGET: usize = 2_000_000;

/// A line of a block's body with the workspace path its text names, when it is a click target.
#[derive(Debug, Clone, PartialEq)]
pub struct StyledLine {
    pub line: Line<'static>,
    pub link: Option<LinkSpan>,
}

impl StyledLine {
    pub fn plain(line: Line<'static>) -> Self {
        Self { line, link: None }
    }
}

/// A path inside a line: its first column and width (cells), relative to the line's own start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkSpan {
    /// The workspace path the text names; for a `copy` span, the code a click copies.
    pub path: String,
    /// Optional 1-based line number for `Target::Path`.
    pub line: Option<u32>,
    /// A code fence's `[copy]` button, not a path.
    pub copy: bool,
    pub col: u16,
    pub width: u16,
}

/// The line and word background colours of a diff.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tints {
    line_added: Color,
    line_removed: Color,
    word_added: Color,
    word_removed: Color,
}

impl Tints {
    fn line(&self, added: bool) -> Color {
        if added {
            self.line_added
        } else {
            self.line_removed
        }
    }

    fn word(&self, added: bool) -> Color {
        if added {
            self.word_added
        } else {
            self.word_removed
        }
    }
}

/// `diffTints`: background tints mixed (in sRGB) from the diff colours over `colors.toolSuccessBg`, which for a theme
/// that leaves tool backgrounds to the terminal is the terminal's own background (reported, else guessed). `None` for
/// no colour and 16 colours, and for themes that paint tool backgrounds (a nested background would cut that band);
/// those draw foreground colours and bold words.
pub fn tints(ctx: &Ctx<'_>) -> Option<Tints> {
    let theme = ctx.theme;
    if matches!(theme.mode, ColorMode::NoColor | ColorMode::Ansi16) {
        return None;
    }
    if ctx.store.session.meta.settings.tool_bands
        || theme.paints_background(Token::ToolSuccessBg)
        || theme.paints_background(Token::ToolPendingBg)
    {
        return None;
    }
    let base = theme.concrete(Token::ToolSuccessBg);
    let added = theme.concrete(Token::ToolDiffAdded);
    let removed = theme.concrete(Token::ToolDiffRemoved);
    let (line, word) = match theme.appearance {
        Appearance::Dark => (LINE_TINT.0, WORD_TINT.0),
        Appearance::Light => (LINE_TINT.1, WORD_TINT.1),
    };
    let tint = |color: Rgb, amount: f32| theme.tint_rgb(base, color, amount);
    Some(Tints {
        line_added: tint(added, line),
        line_removed: tint(removed, line),
        word_added: tint(added, word),
        word_removed: tint(removed, word),
    })
}

/// `getLanguageFromPath`: the highlighter's language for a path, by the text after its
/// last `.` (the whole path when it has none, so only a bare `Dockerfile` or `Makefile` maps).
pub fn language_of_path(path: &str) -> Option<&'static str> {
    let extension = path.rsplit('.').next().unwrap_or(path).to_lowercase();
    Some(match extension.as_str() {
        "ts" | "tsx" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "rb" => "ruby",
        "rs" => "rust",
        "go" => "go",
        "java" => "java",
        "kt" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" => "cpp",
        "cs" => "csharp",
        "php" => "php",
        "sh" | "bash" | "zsh" => "bash",
        "fish" => "fish",
        "ps1" => "powershell",
        "sql" => "sql",
        "html" | "htm" => "html",
        "css" => "css",
        "scss" => "scss",
        "sass" => "sass",
        "less" => "less",
        "json" => "json",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "xml" => "xml",
        "md" | "markdown" => "markdown",
        "dockerfile" => "dockerfile",
        "makefile" => "makefile",
        "cmake" => "cmake",
        "lua" => "lua",
        "perl" => "perl",
        "r" => "r",
        "scala" => "scala",
        "clj" => "clojure",
        "ex" | "exs" => "elixir",
        "erl" => "erlang",
        "hs" => "haskell",
        "ml" => "ocaml",
        "vim" => "vim",
        "graphql" => "graphql",
        "proto" => "protobuf",
        "tf" | "hcl" => "hcl",
        _ => return None,
    })
}

/// `replaceTabs`.
fn replace_tabs(text: &str) -> String {
    crate::text::expand_tabs(text, crate::text::TAB_STOP).into_owned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DiffRow {
    old_line: Option<u64>,
    new_line: Option<u64>,
    line_num: String,
    content: String,
}

#[derive(Debug, Clone, Copy, Default)]
struct ColumnWidths {
    old_w: usize,
    new_w: usize,
    num_w: usize,
}

fn decimal_width(n: u64) -> usize {
    let mut width = 1usize;
    let mut value = n;
    while value >= 10 {
        value /= 10;
        width += 1;
    }
    width
}

/// Parses `@@ -old[,count] +new[,count] @@` into `(old_start, new_start)`.
fn parse_hunk_header(line: &str) -> Option<(u64, u64)> {
    let rest = line.strip_prefix("@@ -")?;
    let (old_part, after_old) = rest.split_once(" +")?;
    let old_start: u64 = old_part.split(',').next()?.parse().ok()?;
    let new_part = after_old.split_whitespace().next()?;
    let new_start: u64 = new_part.split(',').next()?.parse().ok()?;
    Some((old_start, new_start))
}

/// First 1-based line number referenced by `patch` (hunk `+new` start, else first `+`/`-` numbered row).
fn first_patch_line(patch: &str) -> Option<u32> {
    for line in patch.lines() {
        if let Some((_, new_start)) = parse_hunk_header(line) {
            return u32::try_from(new_start).ok().filter(|&n| n > 0);
        }
        if let Some((sign, num, _)) = parse_diff_line(line)
            && (sign == '+' || sign == '-')
            && let Ok(n) = num.trim().parse::<u32>()
            && n > 0
        {
            return Some(n);
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    Raw {
        text: String,
        role: DiffRole,
        file: Option<String>,
    },
    Context(Vec<DiffRow>),
    Change {
        removed: Vec<DiffRow>,
        added: Vec<DiffRow>,
    },
}

/// `parseDiffLine`: `/^([+-\s])(\s*\d*)\s(.*)$/`, as `(prefix, line number, content)`.
fn parse_diff_line(line: &str) -> Option<(char, String, String)> {
    let mut chars = line.chars();
    let prefix = chars.next()?;
    if !(prefix == '+' || prefix == '-' || prefix.is_whitespace()) {
        return None;
    }
    let rest: Vec<char> = chars.collect();
    let spaces = rest.iter().take_while(|c| c.is_whitespace()).count();
    let digits = rest[spaces..]
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    if digits > 0 {
        let end = spaces + digits;
        if rest.get(end).is_some_and(|c| c.is_whitespace()) {
            return Some((
                prefix,
                rest[..end].iter().collect(),
                rest[end + 1..].iter().collect(),
            ));
        }
        // The regex backtracks: the number becomes content after the last leading space.
    }
    if spaces == 0 {
        return None;
    }
    Some((
        prefix,
        rest[..spaces - 1].iter().collect(),
        rest[spaces..].iter().collect(),
    ))
}

/// `parseSegments`: the numbered edit format grouped into raw lines, context runs and change blocks.
fn parse_segments(text: &str) -> Vec<Segment> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut segments: Vec<Segment> = Vec::new();
    let mut index = 0;
    let collect = |index: &mut usize, sign: char| {
        let mut rows = Vec::new();
        while *index < lines.len() {
            match parse_diff_line(lines[*index]) {
                Some((prefix, line_num, content)) if prefix == sign => {
                    let parsed = line_num.trim().parse::<u64>().ok();
                    rows.push(DiffRow {
                        old_line: (sign == '-').then_some(parsed).flatten(),
                        new_line: (sign == '+').then_some(parsed).flatten(),
                        line_num,
                        content: replace_tabs(&content),
                    });
                    *index += 1;
                }
                _ => break,
            }
        }
        rows
    };
    while index < lines.len() {
        match parse_diff_line(lines[index]) {
            None => {
                segments.push(Segment::Raw {
                    text: lines[index].to_string(),
                    role: DiffRole::Context,
                    file: None,
                });
                index += 1;
            }
            Some((prefix, line_num, content)) if prefix != '+' && prefix != '-' => {
                let parsed = line_num.trim().parse::<u64>().ok();
                let row = DiffRow {
                    old_line: parsed,
                    new_line: parsed,
                    line_num,
                    content: replace_tabs(&content),
                };
                // A row without a line number is the `...` gap marker: it ends the run.
                let joins = !row.line_num.trim().is_empty();
                match segments.last_mut() {
                    Some(Segment::Context(rows))
                        if joins
                            && rows
                                .last()
                                .is_some_and(|last| !last.line_num.trim().is_empty()) =>
                    {
                        rows.push(row);
                    }
                    _ => segments.push(Segment::Context(vec![row])),
                }
                index += 1;
            }
            Some(_) => {
                let removed = collect(&mut index, '-');
                let added = collect(&mut index, '+');
                segments.push(Segment::Change { removed, added });
            }
        }
    }
    segments
}

/// `headFile`: the file a `diff --git a/x b/x` or `+++ b/x` head names (`/^\+\+\+ (\S.*?)\t?$/`, else the text after
/// the first ` b/`).
fn head_file(line: &str) -> Option<String> {
    let plus = line.strip_prefix("+++ ").and_then(|rest| {
        let rest = rest.strip_suffix('\t').unwrap_or(rest);
        (!rest.is_empty() && !rest.starts_with(char::is_whitespace)).then(|| rest.to_string())
    });
    let path = plus.or_else(|| {
        line.split_once(" b/")
            .map(|(_, path)| path.to_string())
            .filter(|path| !path.is_empty())
    })?;
    let path = path.strip_prefix("b/").unwrap_or(&path).to_string();
    (!path.is_empty() && path != "/dev/null").then_some(path)
}

/// `parseUnified`: hunks grouped like `parse_segments`; heads and `\ No newline` lines stay raw.
fn parse_unified(text: &str) -> Vec<Segment> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut segments = Vec::new();
    let mut in_hunk = false;
    let mut old_cursor: Option<u64> = None;
    let mut new_cursor: Option<u64> = None;
    let mut index = 0;
    let run = |index: &mut usize,
               sign: char,
               old_cursor: &mut Option<u64>,
               new_cursor: &mut Option<u64>| {
        let mut rows = Vec::new();
        while *index < lines.len() && lines[*index].starts_with(sign) {
            let (old_line, new_line) = match sign {
                '-' => {
                    let cur = *old_cursor;
                    if let Some(n) = old_cursor.as_mut() {
                        *n += 1;
                    }
                    (cur, None)
                }
                '+' => {
                    let cur = *new_cursor;
                    if let Some(n) = new_cursor.as_mut() {
                        *n += 1;
                    }
                    (None, cur)
                }
                _ => {
                    let old = *old_cursor;
                    let new = *new_cursor;
                    if let Some(n) = old_cursor.as_mut() {
                        *n += 1;
                    }
                    if let Some(n) = new_cursor.as_mut() {
                        *n += 1;
                    }
                    (old, new)
                }
            };
            rows.push(DiffRow {
                old_line,
                new_line,
                line_num: String::new(),
                content: replace_tabs(&lines[*index][1..]),
            });
            *index += 1;
        }
        rows
    };
    while index < lines.len() {
        let line = lines[index];
        let is_body = line.starts_with(['-', '+', ' ']);
        if line.starts_with("@@") {
            in_hunk = true;
            if let Some((old_start, new_start)) = parse_hunk_header(line) {
                old_cursor = Some(old_start);
                new_cursor = Some(new_start);
            } else {
                old_cursor = None;
                new_cursor = None;
            }
            segments.push(Segment::Raw {
                text: line.to_string(),
                role: DiffRole::Hunk,
                file: None,
            });
            index += 1;
        } else if line.starts_with("diff --git ") {
            in_hunk = false;
            old_cursor = None;
            new_cursor = None;
            segments.push(Segment::Raw {
                text: line.to_string(),
                role: DiffRole::Hunk,
                file: head_file(line),
            });
            index += 1;
        } else if !in_hunk || !is_body {
            let file = line.starts_with("+++ ").then(|| head_file(line)).flatten();
            segments.push(Segment::Raw {
                text: line.to_string(),
                role: DiffRole::Meta,
                file,
            });
            index += 1;
        } else if line.starts_with(' ') {
            segments.push(Segment::Context(run(
                &mut index,
                ' ',
                &mut old_cursor,
                &mut new_cursor,
            )));
        } else {
            let removed = run(&mut index, '-', &mut old_cursor, &mut new_cursor);
            let added = run(&mut index, '+', &mut old_cursor, &mut new_cursor);
            segments.push(Segment::Change { removed, added });
        }
    }
    segments
}

type Range = (usize, usize);

/// The word-diff tokens of `text`: whitespace runs, word runs, single brackets and quotes, other punctuation runs.
fn tokens(text: &str) -> Vec<String> {
    #[derive(PartialEq, Clone, Copy)]
    enum Kind {
        Space,
        Word,
        Punct,
        Single,
    }
    let kind = |c: char| {
        if c.is_whitespace() {
            Kind::Space
        } else if c.is_alphanumeric() || c == '_' {
            Kind::Word
        } else if "()[]{}'\"".contains(c) {
            Kind::Single
        } else {
            Kind::Punct
        }
    };
    let mut out: Vec<String> = Vec::new();
    let mut previous: Option<Kind> = None;
    for c in text.chars() {
        let current = kind(c);
        match (previous, out.last_mut()) {
            (Some(before), Some(last)) if before == current && current != Kind::Single => {
                last.push(c);
            }
            _ => out.push(c.to_string()),
        }
        previous = Some(current);
    }
    out
}

/// Character ranges of `old` and `new` a word diff marks changed, or `None` for a rewrite, an oversized pair, or
/// when the per-cell DP budget (`dp_remaining`) would be exceeded.
fn changed_ranges(
    old: &str,
    new: &str,
    dp_remaining: &mut usize,
) -> Option<(Vec<Range>, Vec<Range>)> {
    if old.chars().count() + new.chars().count() > WORD_DIFF_MAX_CHARS {
        return None;
    }
    let left = tokens(old);
    let right = tokens(new);
    let (n, m) = (left.len(), right.len());
    let cells = n.saturating_add(1).saturating_mul(m.saturating_add(1));
    if cells > WORD_DIFF_MAX_CELLS || cells > *dp_remaining {
        return None;
    }
    *dp_remaining = dp_remaining.saturating_sub(cells);
    // table[i][j]: the longest common run of left[i..] and right[j..].
    let mut table = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[at(i, j)] = if left[i] == right[j] {
                table[at(i + 1, j + 1)] + 1
            } else {
                table[at(i + 1, j)].max(table[at(i, j + 1)])
            };
        }
    }
    if n + m - 2 * (table[0] as usize) > WORD_DIFF_MAX_EDITS {
        return None;
    }
    enum Part {
        Same(String),
        Removed(String),
        Added(String),
    }
    let mut parts: Vec<Part> = Vec::new();
    let push = |parts: &mut Vec<Part>, make: fn(String) -> Part, token: &str| match (
        parts.last_mut(),
        make(String::new()),
    ) {
        (Some(Part::Same(last)), Part::Same(_))
        | (Some(Part::Removed(last)), Part::Removed(_))
        | (Some(Part::Added(last)), Part::Added(_)) => last.push_str(token),
        _ => parts.push(make(token.to_string())),
    };
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && left[i] == right[j] {
            push(&mut parts, Part::Same, &left[i]);
            i += 1;
            j += 1;
        } else if j < m && (i == n || table[at(i, j + 1)] >= table[at(i + 1, j)]) {
            push(&mut parts, Part::Added, &right[j]);
            j += 1;
        } else {
            push(&mut parts, Part::Removed, &left[i]);
            i += 1;
        }
    }
    let (mut removed, mut added) = (Vec::new(), Vec::new());
    let (mut old_at, mut new_at, mut shared) = (0usize, 0usize, 0usize);
    for part in &parts {
        let (value, side) = match part {
            Part::Same(value) => (value, 0),
            Part::Removed(value) => (value, 1),
            Part::Added(value) => (value, 2),
        };
        let length = value.chars().count();
        let lead = value.chars().take_while(|c| c.is_whitespace()).count();
        match side {
            1 => {
                if length > lead {
                    removed.push((old_at + lead, old_at + length));
                }
                old_at += length;
            }
            2 => {
                if length > lead {
                    added.push((new_at + lead, new_at + length));
                }
                new_at += length;
            }
            _ => {
                shared += value.trim().chars().count();
                old_at += length;
                new_at += length;
            }
        }
    }
    let longer = 1
        .max(old.trim().chars().count())
        .max(new.trim().chars().count());
    if (shared as f64) / (longer as f64) < MIN_SHARED_SHARE {
        None
    } else {
        Some((removed, added))
    }
}

/// `overlayRanges`: `spans` with the characters inside `ranges` drawn in `inside` over `outside`.
fn overlay_ranges(
    spans: Vec<Span<'static>>,
    ranges: &[Range],
    inside: Style,
    outside: Style,
) -> Vec<Span<'static>> {
    let mut out: Vec<Span<'static>> = Vec::new();
    let mut at = 0usize;
    for span in spans {
        let mut run = String::new();
        let mut run_inside = false;
        for c in span.content.chars() {
            let marked = ranges.iter().any(|(start, end)| at >= *start && at < *end);
            if marked != run_inside && !run.is_empty() {
                let style = span.style.patch(if run_inside { inside } else { outside });
                out.push(Span::styled(std::mem::take(&mut run), style));
            }
            run_inside = marked;
            run.push(c);
            at += 1;
        }
        if !run.is_empty() {
            let style = span.style.patch(if run_inside { inside } else { outside });
            out.push(Span::styled(run, style));
        }
    }
    out
}

/// Cheap token-overlap score (scaled to 0..=1000) used to pick monotonic line pairs in asymmetric hunks.
fn line_similarity(old: &str, new: &str) -> u32 {
    let a = tokens(old);
    let b = tokens(new);
    let total = a.len().max(b.len());
    if total == 0 {
        return 0;
    }
    let mut b_used = vec![false; b.len()];
    let mut shared = 0usize;
    for tok in &a {
        if tok.trim().is_empty() {
            continue;
        }
        if let Some(pos) = b
            .iter()
            .enumerate()
            .position(|(idx, other)| !b_used[idx] && other == tok)
        {
            b_used[pos] = true;
            shared += 1;
        }
    }
    let non_space = a
        .iter()
        .filter(|t| !t.trim().is_empty())
        .count()
        .max(b.iter().filter(|t| !t.trim().is_empty()).count())
        .max(1);
    ((shared * 1000) / non_space) as u32
}

/// Pairs removed and added lines monotonically (supporting asymmetric hunks up to `MAX_PAIRED_LINES` per side) via
/// LCS-style DP, then computes word-diff ranges within `dp_remaining`.
fn pair_hunk_lines(
    removed: &[DiffRow],
    added: &[DiffRow],
    dp_remaining: &mut usize,
) -> (Vec<Vec<Range>>, Vec<Vec<Range>>) {
    let r = removed.len();
    let a = added.len();
    let mut rem_ranges = vec![Vec::new(); r];
    let mut add_ranges = vec![Vec::new(); a];
    if r == 0 || a == 0 || r > MAX_PAIRED_LINES || a > MAX_PAIRED_LINES {
        return (rem_ranges, add_ranges);
    }
    if r == a {
        for idx in 0..r {
            if let Some((old_r, new_r)) =
                changed_ranges(&removed[idx].content, &added[idx].content, dp_remaining)
            {
                rem_ranges[idx] = old_r;
                add_ranges[idx] = new_r;
            }
        }
        return (rem_ranges, add_ranges);
    }
    let mut scores = vec![vec![0u32; a]; r];
    for i in 0..r {
        for j in 0..a {
            let score = line_similarity(&removed[i].content, &added[j].content);
            if score >= 500 {
                scores[i][j] = score;
            }
        }
    }
    let mut dp = vec![vec![0u32; a + 1]; r + 1];
    for i in (0..r).rev() {
        for j in (0..a).rev() {
            let skip = dp[i + 1][j].max(dp[i][j + 1]);
            let take = if scores[i][j] > 0 {
                scores[i][j] + dp[i + 1][j + 1]
            } else {
                0
            };
            dp[i][j] = skip.max(take);
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < r && j < a {
        if scores[i][j] > 0 && dp[i][j] == scores[i][j] + dp[i + 1][j + 1] {
            if let Some((old_r, new_r)) =
                changed_ranges(&removed[i].content, &added[j].content, dp_remaining)
            {
                rem_ranges[i] = old_r;
                add_ranges[j] = new_r;
            }
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    (rem_ranges, add_ranges)
}

/// Ensures `style`'s foreground stays readable (`>= 4.5:1`) over the blended diff tint `bg`.
fn readable_over(style: Style, bg: Color, theme: &crate::theme::Theme) -> Style {
    let Some(bg_rgb) = crate::theme::color_mode::color_rgb(bg) else {
        return style;
    };
    let Some(fg_rgb) = style.fg.and_then(crate::theme::color_mode::color_rgb) else {
        return style;
    };
    let adjusted = crate::theme::oklab::rgb_readable(fg_rgb, &[(bg_rgb, 4.5)]);
    if adjusted == fg_rgb {
        style
    } else {
        style.fg(theme.degrade_rgb(adjusted))
    }
}

fn format_gutter(row: &DiffRow, unified: bool, cols: ColumnWidths) -> Option<String> {
    if unified {
        if cols.old_w == 0 && cols.new_w == 0 {
            return None;
        }
        let old = row.old_line.map_or_else(
            || " ".repeat(cols.old_w),
            |n| format!("{n:>w$}", w = cols.old_w),
        );
        let new = row.new_line.map_or_else(
            || " ".repeat(cols.new_w),
            |n| format!("{n:>w$}", w = cols.new_w),
        );
        Some(format!("{old} {new} "))
    } else if cols.num_w > 0 {
        let num = row.old_line.or(row.new_line).map_or_else(
            || " ".repeat(cols.num_w),
            |n| format!("{n:>w$}", w = cols.num_w),
        );
        Some(format!("{num} "))
    } else {
        Some(format!("{} ", row.line_num))
    }
}

fn changed_line(
    added: bool,
    row: &DiffRow,
    highlighted: Option<&[Span<'static>]>,
    ranges: &[Range],
    unified: bool,
    cols: ColumnWidths,
    tints: Option<&Tints>,
    ctx: &Ctx<'_>,
) -> (Line<'static>, Option<Style>) {
    let color = ctx.theme.style(if added {
        DiffRole::Added.token()
    } else {
        DiffRole::Removed.token()
    });
    let sign = if added { '+' } else { '-' };
    // When tints are off (Ansi16 / NoColor / painted tool bands), preserve ToolDiffAdded/ToolDiffRemoved fg.
    let body = match (tints, highlighted) {
        (Some(_), Some(spans)) => spans.to_vec(),
        _ => vec![Span::styled(row.content.clone(), color)],
    };
    // The sign carries the role colour; the line number is a dim gutter.
    // Unified diffs place padded old/new columns before the sign (`1    -old`); numbered diffs keep `-1 old`.
    let mut spans = Vec::new();
    if unified {
        if let Some(gutter) = format_gutter(row, true, cols) {
            spans.push(Span::styled(
                gutter,
                color.emphasize(crate::ui::design::Emphasis::Dim),
            ));
        }
        spans.push(Span::styled(sign.to_string(), color));
    } else {
        spans.push(Span::styled(sign.to_string(), color));
        if let Some(gutter) = format_gutter(row, false, cols) {
            spans.push(Span::styled(
                gutter,
                color.emphasize(crate::ui::design::Emphasis::Dim),
            ));
        }
    }
    match tints {
        Some(tints) => {
            let line_color = tints.line(added);
            let word_color = tints.word(added);
            let line_bg = Style::default().bg(line_color);
            let word_bg = Style::default()
                .bg(word_color)
                .emphasize(crate::ui::design::Emphasis::Strong);
            if str_width(&row.content) == 0 {
                // A line of only whitespace still shows as changed.
                spans.push(Span::styled(" ", line_bg));
            } else {
                let overlaid = overlay_ranges(body, ranges, word_bg, line_bg);
                spans.extend(overlaid.into_iter().map(|span| {
                    let bg = span.style.bg.unwrap_or(line_color);
                    let style = readable_over(span.style, bg, ctx.theme);
                    Span::styled(span.content, style)
                }));
            }
            (Line::from(spans), Some(line_bg))
        }
        None => {
            spans.extend(overlay_ranges(
                body,
                ranges,
                Style::default().emphasize(crate::ui::design::Emphasis::Strong),
                Style::default(),
            ));
            (Line::from(spans), None)
        }
    }
}

fn column_widths(segments: &[Segment]) -> ColumnWidths {
    let mut cols = ColumnWidths::default();
    let mut visit = |row: &DiffRow| {
        if let Some(n) = row.old_line {
            let w = decimal_width(n);
            cols.old_w = cols.old_w.max(w);
            cols.num_w = cols.num_w.max(w);
        }
        if let Some(n) = row.new_line {
            let w = decimal_width(n);
            cols.new_w = cols.new_w.max(w);
            cols.num_w = cols.num_w.max(w);
        }
    };
    for segment in segments {
        match segment {
            Segment::Raw { .. } => {}
            Segment::Context(rows) => {
                for row in rows {
                    visit(row);
                }
            }
            Segment::Change { removed, added } => {
                for row in removed {
                    visit(row);
                }
                for row in added {
                    visit(row);
                }
            }
        }
    }
    cols
}

/// `renderDiff`: a diff string as styled lines. `file_path` picks the syntax language.
pub fn render_diff(text: &str, file_path: Option<&str>, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    let tints = tints(ctx);
    let unified = is_unified_diff(text);
    let mut language = file_path.and_then(language_of_path);
    let mut highlighter = language.and_then(LineHighlighter::new);
    let context_style = ctx.theme.style(Token::ToolDiffContext);
    let segments = if unified {
        parse_unified(text)
    } else {
        parse_segments(text)
    };
    let cols = column_widths(&segments);
    let mut dp_remaining = CELL_DP_BUDGET;
    let mut entries: Vec<(Line<'static>, Option<Style>)> = Vec::new();
    for segment in segments {
        match segment {
            Segment::Raw { text, role, file } => {
                if file_path.is_none()
                    && let Some(file) = file
                {
                    let next_lang = language_of_path(&file);
                    if next_lang != language {
                        language = next_lang;
                        highlighter = language.and_then(LineHighlighter::new);
                    }
                }
                let style = ctx.theme.style(role.token());
                entries.push((Line::from(Span::styled(text, style)), None));
            }
            Segment::Context(rows) => {
                for row in &rows {
                    let highlighted = highlighter
                        .as_mut()
                        .and_then(|hl| hl.highlight_line(&row.content, ctx.theme));
                    let label = if unified {
                        match format_gutter(row, true, cols) {
                            Some(gutter) => format!("{gutter} "),
                            None => " ".to_string(),
                        }
                    } else {
                        match format_gutter(row, false, cols) {
                            Some(gutter) => format!(" {gutter}"),
                            None => " ".to_string(),
                        }
                    };
                    match highlighted {
                        Some(spans) => {
                            let mut line = vec![Span::styled(label, context_style)];
                            line.extend(spans.into_iter().map(|span| {
                                Span::styled(
                                    span.content,
                                    span.style.emphasize(crate::ui::design::Emphasis::Dim),
                                )
                            }));
                            entries.push((Line::from(line), None));
                        }
                        None => entries.push((
                            Line::from(Span::styled(
                                format!("{label}{}", row.content),
                                context_style,
                            )),
                            None,
                        )),
                    }
                }
            }
            Segment::Change { removed, added } => {
                let (rem_ranges, add_ranges) = pair_hunk_lines(&removed, &added, &mut dp_remaining);
                let mut removed_hl = highlighter.clone();
                for (index, row) in removed.iter().enumerate() {
                    let hl = removed_hl
                        .as_mut()
                        .and_then(|hl| hl.highlight_line(&row.content, ctx.theme));
                    let marks = rem_ranges.get(index).map(Vec::as_slice).unwrap_or_default();
                    entries.push(changed_line(
                        false,
                        row,
                        hl.as_deref(),
                        marks,
                        unified,
                        cols,
                        tints.as_ref(),
                        ctx,
                    ));
                }
                for (index, row) in added.iter().enumerate() {
                    let hl = highlighter
                        .as_mut()
                        .and_then(|hl| hl.highlight_line(&row.content, ctx.theme));
                    let marks = add_ranges.get(index).map(Vec::as_slice).unwrap_or_default();
                    entries.push(changed_line(
                        true,
                        row,
                        hl.as_deref(),
                        marks,
                        unified,
                        cols,
                        tints.as_ref(),
                        ctx,
                    ));
                }
            }
        }
    }
    // Fill background tint to the right diff margin so changed lines form a clean aligned band.
    let max_width = entries
        .iter()
        .filter(|(_, bg)| bg.is_some())
        .map(|(line, _)| line_width(line))
        .max()
        .unwrap_or(0);
    entries
        .into_iter()
        .map(|(mut line, bg)| {
            if let Some(line_bg) = bg {
                let w = line_width(&line);
                if w < max_width {
                    line.spans
                        .push(Span::styled(" ".repeat(max_width - w), line_bg));
                }
            }
            line
        })
        .collect()
}

fn operation_word(operation: &DiffOperation) -> &str {
    match operation {
        DiffOperation::Add => "add",
        DiffOperation::Delete => "delete",
        DiffOperation::Modify => "modify",
        DiffOperation::Move => "move",
        DiffOperation::Other(other) => other,
    }
}

/// `+A -R` of a file: `+A` when anything was added or nothing removed, `-R` when anything was removed.
pub fn diff_counts(additions: u64, removals: u64, ctx: &Ctx<'_>) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    if additions > 0 || removals == 0 {
        spans.push(Span::raw(" "));
        spans.push(Span::styled(
            format!("+{additions}"),
            ctx.theme.style(Token::ToolDiffAdded),
        ));
    }
    if removals > 0 {
        spans.push(Span::raw(" "));
        spans.push(Span::styled(
            format!("-{removals}"),
            ctx.theme.style(Token::ToolDiffRemoved),
        ));
    }
    spans
}

/// The head of one file: `<operation> [from → ]<path> +A -R`, with the path as a click target.
pub fn file_head(file: &DiffFile, ctx: &Ctx<'_>) -> StyledLine {
    let operation = clip(operation_word(&file.operation), 20);
    let from = file
        .from
        .as_deref()
        .map(|from| format!("{} {} ", clip(from, 200), glyphs::set().arrow_right))
        .unwrap_or_default();
    let path = clip(&file.path, 200);
    let code = ctx.theme.style(Token::MdCode);
    // The operation is drawn in the terminal's own colour, the paths as code.
    let mut spans = vec![
        Span::raw(operation.clone()),
        Span::raw(" "),
        Span::styled(from.clone(), code),
        Span::styled(path.clone(), code),
    ];
    spans.extend(diff_counts(file.additions, file.removals, ctx));
    let col = str_width(&operation) + 1 + str_width(&from);
    StyledLine {
        line: Line::from(spans),
        link: Some(LinkSpan {
            copy: false,
            path: file.path.clone(),
            line: first_patch_line(&file.patch),
            col: u16::try_from(col).unwrap_or(u16::MAX),
            width: u16::try_from(str_width(&path)).unwrap_or(u16::MAX),
        }),
    }
}

/// A diff block as body lines: each file's head, then its patch (`renderDiff`); a file without a patch is its head.
pub fn block_lines(block: &DiffBlock, ctx: &Ctx<'_>) -> Vec<StyledLine> {
    let mut lines = Vec::new();
    for file in &block.files {
        lines.push(file_head(file, ctx));
        if !file.patch.is_empty() {
            let patch = crate::protocol::display::sanitize_terminal_text(&file.patch);
            lines.extend(
                render_diff(&patch, Some(&file.path), ctx)
                    .into_iter()
                    .map(StyledLine::plain),
            );
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::color_mode::degrade;
    use crate::ui::design::Emphasis;
    use std::time::Instant;

    use ratatui::style::Color;

    use crate::store::Store;
    use crate::theme::Theme;

    fn with_ctx<R>(mode: ColorMode, run: impl FnOnce(&Ctx<'_>) -> R) -> R {
        let store = Store::default();
        let theme = Theme::octocode_dark(mode);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        run(&ctx)
    }

    fn text(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    fn has_bg(line: &Line<'_>) -> bool {
        line.spans.iter().any(|span| span.style.bg.is_some())
    }

    #[test]
    fn parses_numbered_lines_and_gap_rows() {
        assert_eq!(
            parse_diff_line("+12 let a;"),
            Some(('+', "12".into(), "let a;".into()))
        );
        assert_eq!(
            parse_diff_line(" 7  indented"),
            Some((' ', "7".into(), " indented".into()))
        );
        assert_eq!(
            parse_diff_line("    ..."),
            Some((' ', "  ".into(), "...".into()))
        );
        assert_eq!(parse_diff_line("diff"), None);
        assert_eq!(parse_diff_line("+"), None);
    }

    #[test]
    fn numbered_diff_has_signs_numbers_and_tints() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let lines = render_diff(" 1 keep\n-2 old value\n+2 new value\n 3 tail", None, ctx);
            let texts: Vec<String> = lines.iter().map(text).collect();
            assert_eq!(texts[0], " 1 keep");
            assert_eq!(texts[1], "-2 old value");
            assert_eq!(texts[2], "+2 new value");
            assert_eq!(texts[3], " 3 tail");
            assert!(!has_bg(&lines[0]), "context rows have no tint");
            assert!(
                has_bg(&lines[1]) && has_bg(&lines[2]),
                "changed lines are tinted"
            );
        });
    }

    #[test]
    fn paired_lines_emphasise_only_the_changed_word() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let lines = render_diff(
                "-1 let value = old_name;\n+1 let value = new_name;",
                None,
                ctx,
            );
            let tinted = &lines[1];
            let colors: std::collections::HashSet<Color> = tinted
                .spans
                .iter()
                .filter_map(|span| span.style.bg)
                .collect();
            assert_eq!(colors.len(), 2, "line tint and word tint: {colors:?}");
            let word: String = tinted
                .spans
                .iter()
                .filter(|span| span.content.contains("new"))
                .map(|span| span.content.as_ref())
                .collect();
            assert!(word.contains("new_name"), "{word}");
            let strong: String = tinted
                .spans
                .iter()
                .filter(|span| {
                    span.style
                        .add_modifier
                        .contains(Emphasis::Strong.modifier())
                })
                .map(|span| span.content.as_ref())
                .collect();
            assert!(
                strong.contains("new_name") && !strong.contains("let"),
                "{strong}"
            );
        });
    }

    #[test]
    fn plain_diff_without_tints_bolds_changed_words() {
        with_ctx(ColorMode::Ansi16, |ctx| {
            assert!(tints(ctx).is_none());
            let lines = render_diff("-1 call(alpha)\n+1 call(beta)", None, ctx);
            assert!(!has_bg(&lines[1]));
            let bold: String = lines[1]
                .spans
                .iter()
                .filter(|span| {
                    span.style
                        .add_modifier
                        .contains(Emphasis::Strong.modifier())
                })
                .map(|span| span.content.as_ref())
                .collect();
            assert_eq!(bold, "beta");
        });
    }

    #[test]
    fn rewrites_get_no_word_emphasis() {
        with_ctx(ColorMode::Ansi16, |ctx| {
            let lines = render_diff("-1 alpha beta gamma\n+1 one two three", None, ctx);
            assert!(lines[1].spans.iter().all(|span| {
                !span
                    .style
                    .add_modifier
                    .contains(Emphasis::Strong.modifier())
            }));
        });
    }

    #[test]
    fn unpaired_blocks_get_no_word_emphasis() {
        with_ctx(ColorMode::Ansi16, |ctx| {
            // Asymmetric hunk with 1 removed and 2 added pairs `keep old` with `keep new` via LCS matching.
            let lines = render_diff("-1 keep old\n+1 keep new\n+2 extra", None, ctx);
            let bold_line1: String = lines[1]
                .spans
                .iter()
                .filter(|span| {
                    span.style
                        .add_modifier
                        .contains(Emphasis::Strong.modifier())
                })
                .map(|span| span.content.as_ref())
                .collect();
            assert_eq!(bold_line1, "new");
            assert!(lines[2].spans.iter().all(|span| {
                !span
                    .style
                    .add_modifier
                    .contains(Emphasis::Strong.modifier())
            }));
        });
    }

    #[test]
    fn whitespace_only_changed_line_still_shows_a_tint() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let lines = render_diff("+4 ", None, ctx);
            assert_eq!(text(&lines[0]), "+4  ");
            assert!(has_bg(&lines[0]));
        });
    }

    #[test]
    fn unified_diff_keeps_heads_raw_and_shows_padded_line_numbers() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file";
            let lines = render_diff(patch, None, ctx);
            let texts: Vec<String> = lines.iter().map(text).collect();
            assert_eq!(texts[3], "@@ -1,2 +1,2 @@");
            assert_eq!(texts[4], "1 1  keep");
            assert_eq!(texts[5], "2   -old");
            assert_eq!(texts[6], "  2 +new");
            assert_eq!(texts[7], "\\ No newline at end of file");
            assert_eq!(lines[0].spans[0].style, ctx.theme.style(Token::Accent));
            assert_eq!(lines[1].spans[0].style, ctx.theme.style(Token::Muted));
        });
    }

    #[test]
    fn themes_that_paint_tool_backgrounds_get_no_tints() {
        let store = Store::default();
        let mut colors = serde_json::Map::new();
        for token in Token::ALL {
            colors.insert(token.name().to_string(), serde_json::json!(""));
        }
        colors.insert("toolSuccessBg".to_string(), serde_json::json!("#102010"));
        colors.insert("toolDiffAdded".to_string(), serde_json::json!("#00ff00"));
        colors.insert("toolDiffRemoved".to_string(), serde_json::json!("#ff0000"));
        let theme = Theme::from_json(
            &serde_json::json!({"name": "painted", "colors": colors}),
            ColorMode::TrueColor,
        )
        .unwrap_or_else(|error| panic!("theme: {error}"));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert!(tints(&ctx).is_none());
    }

    #[test]
    fn file_head_shows_operation_move_and_counts() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let file = DiffFile {
                path: "src/new.rs".into(),
                operation: DiffOperation::Move,
                from: Some("src/old.rs".into()),
                additions: 0,
                removals: 3,
                patch: String::new(),
            };
            let head = file_head(&file, ctx);
            assert_eq!(text(&head.line), "move src/old.rs → src/new.rs -3");
            let link = head.link.unwrap_or_else(|| panic!("link"));
            assert_eq!(link.path, "src/new.rs");
            assert_eq!(link.col, 5 + 13);
            let added = DiffFile {
                additions: 0,
                removals: 0,
                from: None,
                operation: DiffOperation::Add,
                ..file
            };
            assert_eq!(text(&file_head(&added, ctx).line), "add src/new.rs +0");
        });
    }

    #[test]
    fn block_without_patch_is_only_its_head() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let block = DiffBlock {
                text: String::new(),
                files: vec![DiffFile {
                    path: "a.txt".into(),
                    operation: DiffOperation::Modify,
                    from: None,
                    additions: 2,
                    removals: 1,
                    patch: String::new(),
                }],
            };
            let lines = block_lines(&block, ctx);
            assert_eq!(lines.len(), 1);
            assert_eq!(text(&lines[0].line), "modify a.txt +2 -1");
        });
    }

    #[test]
    fn wide_characters_stay_intact_in_word_ranges() {
        with_ctx(ColorMode::Ansi16, |ctx| {
            let lines = render_diff("-1 日本語 の テスト\n+1 日本語 の ケース", None, ctx);
            let bold: String = lines[1]
                .spans
                .iter()
                .filter(|span| {
                    span.style
                        .add_modifier
                        .contains(Emphasis::Strong.modifier())
                })
                .map(|span| span.content.as_ref())
                .collect();
            assert_eq!(bold, "ケース");
        });
    }

    #[test]
    fn language_follows_the_extension() {
        assert_eq!(language_of_path("src/a.rs"), Some("rust"));
        assert_eq!(language_of_path("Dockerfile"), Some("dockerfile"));
        assert_eq!(language_of_path("notes.unknown"), None);
        assert_eq!(language_of_path("LICENSE"), None);
        // Node's table: by the text after the last dot of the whole path.
        assert_eq!(language_of_path("web/App.TSX"), Some("typescript"));
        assert_eq!(language_of_path("lib/x.ex"), Some("elixir"));
        assert_eq!(language_of_path("infra/main.tf"), Some("hcl"));
        assert_eq!(language_of_path("src/Makefile"), None);
        assert_eq!(language_of_path("a.mts"), None);
    }

    #[test]
    fn a_number_that_runs_into_text_is_content() {
        assert_eq!(
            parse_diff_line("+ 12x"),
            Some(('+', String::new(), "12x".into()))
        );
        assert_eq!(parse_diff_line("+12x"), None);
    }

    #[test]
    fn head_files_follow_the_node_patterns() {
        assert_eq!(head_file("+++ b/src/a.rs\t").as_deref(), Some("src/a.rs"));
        assert_eq!(head_file("+++ /dev/null"), None);
        assert_eq!(
            head_file("diff --git a/x b/y b/z").as_deref(),
            Some("y b/z"),
            "the first ` b/`"
        );
    }

    #[test]
    fn the_file_head_operation_takes_the_terminal_colour() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let file = DiffFile {
                path: "a.rs".into(),
                operation: DiffOperation::Modify,
                from: None,
                additions: 1,
                removals: 0,
                patch: String::new(),
            };
            let head = file_head(&file, ctx);
            assert_eq!(head.line.spans[0].style, Style::default());
            assert_eq!(head.line.spans[3].style, ctx.theme.style(Token::MdCode));
        });
    }

    #[test]
    fn tints_blend_over_the_tool_background_colour() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let tints =
                tints(ctx).unwrap_or_else(|| panic!("a dark theme without tool backgrounds tints"));
            let theme = ctx.theme;
            let Rgb(r, g, b) = mix_srgb(
                theme.concrete(Token::ToolSuccessBg),
                theme.concrete(Token::ToolDiffAdded),
                LINE_TINT.0,
            );
            assert_eq!(tints.line_added, degrade(Color::Rgb(r, g, b), theme.mode));
            assert_ne!(tints.line_added, tints.word_added);
        });
    }

    #[test]
    fn diff_9_to_105_alignment_continuous_block_comment_and_ansi16_fg() {
        let patch = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -9,2 +9,2 @@\n",
            " /* multi-line comment\n",
            "- old_comment_line\n",
            "+ new_comment_line\n",
            "@@ -105,2 +105,2 @@\n",
            "- still_in_comment_old\n",
            "+ still_in_comment_new\n",
            " */"
        );
        with_ctx(ColorMode::TrueColor, |ctx| {
            let lines = render_diff(patch, Some("src/lib.rs"), ctx);
            let texts: Vec<String> = lines.iter().map(text).collect();
            // Line numbers 9..105 are right-aligned to width 3 in both old and new columns.
            assert!(texts[4].starts_with("  9   9  "), "{:?}", texts[4]);
            assert!(texts[5].starts_with(" 10     -"), "{:?}", texts[5]);
            assert!(texts[6].starts_with("     10 +"), "{:?}", texts[6]);
            assert!(texts[8].starts_with("105     -"), "{:?}", texts[8]);
            assert!(texts[9].starts_with("    105 +"), "{:?}", texts[9]);
            // Continuous ParseState keeps the second hunk's lines inside the `/* ... */` block comment.
            let comment_fg = ctx.theme.style(Token::SyntaxComment).fg;
            assert!(
                lines[9]
                    .spans
                    .iter()
                    .any(|s| s.content.contains("still_in_comment_new") && s.style.fg.is_some()),
                "hunk 2 comment line should keep syntax foreground: {:?}",
                lines[9].spans
            );
            assert!(
                lines[4]
                    .spans
                    .iter()
                    .any(|s| s.content.contains("multi-line") && s.style.fg == comment_fg),
                "hunk 1 comment opener should be SyntaxComment"
            );
        });
        // Ansi16 (tints == None) preserves ToolDiffAdded/ToolDiffRemoved foregrounds on highlighted diffs.
        with_ctx(ColorMode::Ansi16, |ctx| {
            let lines = render_diff(patch, Some("src/lib.rs"), ctx);
            assert_eq!(
                lines[5]
                    .spans
                    .iter()
                    .find(|s| s.content.contains("old_comment_line"))
                    .and_then(|s| s.style.fg),
                ctx.theme.style(Token::ToolDiffRemoved).fg
            );
            assert_eq!(
                lines[6]
                    .spans
                    .iter()
                    .find(|s| s.content.contains("new_comment_line"))
                    .and_then(|s| s.style.fg),
                ctx.theme.style(Token::ToolDiffAdded).fg
            );
        });
        // file_head extracts first hunk line number for Target::Path.
        with_ctx(ColorMode::TrueColor, |ctx| {
            let file = DiffFile {
                path: "src/lib.rs".into(),
                operation: DiffOperation::Modify,
                from: None,
                additions: 1,
                removals: 1,
                patch: "@@ -40,2 +42,2 @@\n-a\n+b".into(),
            };
            assert_eq!(file_head(&file, ctx).link.unwrap().line, Some(42));
        });
        // tool_bands disables diff tints.
        let mut store = Store::default();
        store.session.meta.settings.tool_bands = true;
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert!(tints(&ctx).is_none());
    }
}
