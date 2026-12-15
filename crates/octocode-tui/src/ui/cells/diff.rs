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
use crate::text::str_width;
use crate::theme::color_mode::degrade;
use crate::theme::oklab::mix_srgb;
use crate::theme::{Appearance, ColorMode, Rgb, Token, glyphs};
use crate::ui::component::Ctx;
use crate::ui::markdown::highlight::highlight;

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
    if theme.paints_background(Token::ToolSuccessBg)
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
    let tint = |color: Rgb, amount: f32| {
        let Rgb(r, g, b) = mix_srgb(base, color, amount);
        degrade(Color::Rgb(r, g, b), theme.mode)
    };
    Some(Tints {
        line_added: tint(added, line),
        line_removed: tint(removed, line),
        word_added: tint(added, word),
        word_removed: tint(removed, word),
    })
}

/// `getLanguageFromPath` (`theme/theme-tui-helpers.ts`): the highlighter's language for a path, by the text after its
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
    text.replace('\t', "   ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DiffRow {
    line_num: String,
    content: String,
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
                    rows.push(DiffRow {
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
                let row = DiffRow {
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
    let mut index = 0;
    let run = |index: &mut usize, sign: char| {
        let mut rows = Vec::new();
        while *index < lines.len() && lines[*index].starts_with(sign) {
            rows.push(DiffRow {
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
            segments.push(Segment::Raw {
                text: line.to_string(),
                role: DiffRole::Hunk,
                file: None,
            });
            index += 1;
        } else if line.starts_with("diff --git ") {
            in_hunk = false;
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
            segments.push(Segment::Context(run(&mut index, ' ')));
        } else {
            let removed = run(&mut index, '-');
            let added = run(&mut index, '+');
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

/// Character ranges of `old` and `new` a word diff marks changed, or `None` for a rewrite or an oversized pair.
fn changed_ranges(old: &str, new: &str) -> Option<(Vec<Range>, Vec<Range>)> {
    if old.chars().count() + new.chars().count() > WORD_DIFF_MAX_CHARS {
        return None;
    }
    let left = tokens(old);
    let right = tokens(new);
    let (n, m) = (left.len(), right.len());
    if n.saturating_add(1).saturating_mul(m.saturating_add(1)) > WORD_DIFF_MAX_CELLS {
        return None;
    }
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

/// `highlightRows`: the rows highlighted as one text so a comment or string spanning lines keeps its state.
fn highlight_rows(
    rows: &[DiffRow],
    language: Option<&str>,
    ctx: &Ctx<'_>,
) -> Option<Vec<Vec<Span<'static>>>> {
    let language = language?;
    if rows.is_empty() {
        return None;
    }
    let text = rows
        .iter()
        .map(|row| row.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let lines = highlight(&text, language, ctx);
    (lines.len() == rows.len()).then(|| lines.into_iter().map(|line| line.spans).collect())
}

fn changed_line(
    added: bool,
    row: &DiffRow,
    highlighted: Option<&[Span<'static>]>,
    ranges: &[Range],
    unified: bool,
    tints: Option<&Tints>,
    ctx: &Ctx<'_>,
) -> Line<'static> {
    let color = ctx.theme.style(if added {
        DiffRole::Added.token()
    } else {
        DiffRole::Removed.token()
    });
    let sign = if added { '+' } else { '-' };
    let body = match highlighted {
        Some(spans) => spans.to_vec(),
        None => vec![Span::styled(row.content.clone(), color)],
    };
    // The sign carries the role colour; the line number is a dim gutter.
    let mut spans = vec![Span::styled(sign.to_string(), color)];
    if !unified {
        spans.push(Span::styled(
            format!("{} ", row.line_num),
            color.emphasize(crate::ui::design::Emphasis::Dim),
        ));
    }
    match tints {
        Some(tints) => {
            let line_bg = Style::default().bg(tints.line(added));
            let word_bg = Style::default()
                .bg(tints.word(added))
                .emphasize(crate::ui::design::Emphasis::Strong);
            if str_width(&row.content) == 0 {
                // A line of only whitespace still shows as changed.
                spans.push(Span::styled(" ", line_bg));
            } else {
                spans.extend(overlay_ranges(body, ranges, word_bg, line_bg));
            }
        }
        None => spans.extend(overlay_ranges(
            body,
            ranges,
            Style::default().emphasize(crate::ui::design::Emphasis::Strong),
            Style::default(),
        )),
    }
    Line::from(spans)
}

/// `renderDiff`: a diff string as styled lines. `file_path` picks the syntax language.
pub fn render_diff(text: &str, file_path: Option<&str>, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    let tints = tints(ctx);
    let unified = is_unified_diff(text);
    let mut language = file_path.and_then(language_of_path);
    let context_style = ctx.theme.style(Token::ToolDiffContext);
    let segments = if unified {
        parse_unified(text)
    } else {
        parse_segments(text)
    };
    let mut out: Vec<Line<'static>> = Vec::new();
    for segment in segments {
        match segment {
            Segment::Raw { text, role, file } => {
                if file_path.is_none()
                    && let Some(file) = file
                {
                    language = language_of_path(&file);
                }
                let style = ctx.theme.style(role.token());
                out.push(Line::from(Span::styled(text, style)));
            }
            Segment::Context(rows) => {
                let highlighted = highlight_rows(&rows, language, ctx);
                for (index, row) in rows.iter().enumerate() {
                    let label = if unified {
                        " ".to_string()
                    } else {
                        format!(" {} ", row.line_num)
                    };
                    match highlighted.as_ref().and_then(|lines| lines.get(index)) {
                        Some(spans) => {
                            let mut line = vec![Span::styled(label, context_style)];
                            line.extend(spans.iter().map(|span| {
                                Span::styled(
                                    span.content.clone(),
                                    span.style.emphasize(crate::ui::design::Emphasis::Dim),
                                )
                            }));
                            out.push(Line::from(line));
                        }
                        None => out.push(Line::from(Span::styled(
                            format!("{label}{}", row.content),
                            context_style,
                        ))),
                    }
                }
            }
            Segment::Change { removed, added } => {
                // Lines replaced one for one are paired, so each pair shows which words changed.
                let paired = removed.len() == added.len() && removed.len() <= MAX_PAIRED_LINES;
                let ranges: Vec<Option<(Vec<Range>, Vec<Range>)>> = if paired {
                    removed
                        .iter()
                        .zip(&added)
                        .map(|(old, new)| changed_ranges(&old.content, &new.content))
                        .collect()
                } else {
                    Vec::new()
                };
                let removed_hl = highlight_rows(&removed, language, ctx);
                let added_hl = highlight_rows(&added, language, ctx);
                for (index, row) in removed.iter().enumerate() {
                    let marks = ranges
                        .get(index)
                        .and_then(Option::as_ref)
                        .map(|(removed, _)| removed.as_slice())
                        .unwrap_or_default();
                    out.push(changed_line(
                        false,
                        row,
                        removed_hl
                            .as_ref()
                            .and_then(|lines| lines.get(index).map(Vec::as_slice)),
                        marks,
                        unified,
                        tints.as_ref(),
                        ctx,
                    ));
                }
                for (index, row) in added.iter().enumerate() {
                    let marks = ranges
                        .get(index)
                        .and_then(Option::as_ref)
                        .map(|(_, added)| added.as_slice())
                        .unwrap_or_default();
                    out.push(changed_line(
                        true,
                        row,
                        added_hl
                            .as_ref()
                            .and_then(|lines| lines.get(index).map(Vec::as_slice)),
                        marks,
                        unified,
                        tints.as_ref(),
                        ctx,
                    ));
                }
            }
        }
    }
    out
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
            let lines = render_diff("-1 a b\n+1 a c\n+2 extra", None, ctx);
            assert!(lines.iter().flat_map(|line| &line.spans).all(|span| {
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
    fn unified_diff_keeps_heads_raw_and_drops_numbers() {
        with_ctx(ColorMode::TrueColor, |ctx| {
            let patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n\\ No newline at end of file";
            let lines = render_diff(patch, None, ctx);
            let texts: Vec<String> = lines.iter().map(text).collect();
            assert_eq!(texts[3], "@@ -1,2 +1,2 @@");
            assert_eq!(texts[4], " keep");
            assert_eq!(texts[5], "-old");
            assert_eq!(texts[6], "+new");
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
}
