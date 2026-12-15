//! `ToolDisplay`: how every surface draws a tool call, built on the host (`packages/contracts/src/tool-display.ts`).
//!
//! The decode is tolerant: an unknown block type, or a known type with a shape this client cannot read,
//! decodes to `DisplayBlock::Unknown` and is drawn as its `text` (the contract's `knownToolDisplayBlock` rule).

use serde::Deserialize;
use serde_json::Value;

use super::application::Asset;
use crate::text::width::expand_tabs;

/// The tab stop every output row is expanded to (`text::wrap`, the coloured shell path).
const TAB_WIDTH: usize = 4;

string_enum! {
    /// `UiStateSchema`: a row's lifecycle mark.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum UiState {
        "pending" => Pending,
        "running" => Running,
        "waiting" => Waiting,
        "done" => Done,
        "failed" => Failed,
        "stopped" => Stopped,
    }
}

string_enum! {
    /// `ToneSchema`: semantic emphasis.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum Tone {
        "normal" => Normal,
        "muted" => Muted,
        "success" => Success,
        "warning" => Warning,
        "error" => Error,
    }
}

string_enum! {
    /// `ToolKindSchema`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ToolKind {
        "read" => Read,
        "edit" => Edit,
        "delete" => Delete,
        "move" => Move,
        "search" => Search,
        "execute" => Execute,
        "fetch" => Fetch,
        "think" => Think,
        "agent" => Agent,
        "other" => OtherKind,
    }
}

impl ToolKind {
    /// Whether this kind only reads, searches, or fetches without mutating state.
    #[must_use]
    pub const fn is_read_only(&self) -> bool {
        matches!(self, Self::Read | Self::Search | Self::Fetch)
    }
}

string_enum! {
    /// `DiffFileSchema.operation`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum DiffOperation {
        "add" => Add,
        "delete" => Delete,
        "modify" => Modify,
        "move" => Move,
    }
}

string_enum! {
    /// `TextBlockSchema.preview`: which end a collapsed view keeps.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum PreviewEnd {
        "head" => Head,
        "tail" => Tail,
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct TextBlock {
    pub text: String,
    pub preview: Option<PreviewEnd>,
    pub tone: Option<Tone>,
    pub full: Option<Asset>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputBlock {
    pub text: String,
    pub command: Option<String>,
    pub exit_code: Option<i64>,
    pub signal: Option<String>,
    pub timed_out: Option<bool>,
    pub full: Option<Asset>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DiffFile {
    pub path: String,
    pub operation: DiffOperation,
    pub from: Option<String>,
    pub additions: u64,
    pub removals: u64,
    /// Unified diff hunks; empty when the change has no text form.
    pub patch: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DiffBlock {
    pub text: String,
    pub files: Vec<DiffFile>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ListItem {
    pub text: String,
    pub state: Option<UiState>,
    pub tone: Option<Tone>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ListBlock {
    pub text: String,
    pub items: Vec<ListItem>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FieldEntry {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FieldsBlock {
    pub text: String,
    pub entries: Vec<FieldEntry>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MarkdownBlock {
    pub text: String,
    pub full: Option<Asset>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PathBlock {
    pub text: String,
    pub label: String,
    pub path: String,
}

fn default_canvas_axis() -> [f64; 2] {
    [0.0, 1.0]
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayTableBlock {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub header: Vec<String>,
    /// Required on the wire so stub/malformed `{ "type": "table" }` payloads fall back to `Unknown`.
    pub rows: Vec<Vec<String>>,
    #[serde(default)]
    pub align: Vec<crate::ui::rich::table::Align>,
    #[serde(default)]
    pub selected: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayTreeBlock {
    #[serde(default)]
    pub text: String,
    /// Required on the wire so stub/malformed `{ "type": "tree" }` payloads fall back to `Unknown`.
    pub nodes: Vec<crate::ui::rich::tree::TreeNode>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayGaugeBlock {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub label: String,
    /// Required on the wire so stub/malformed `{ "type": "gauge" }` payloads fall back to `Unknown`.
    pub ratio: f64,
    #[serde(default)]
    pub tone: Option<Tone>,
    #[serde(default)]
    pub line: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplaySparklineBlock {
    #[serde(default)]
    pub text: String,
    /// Required on the wire so stub/malformed `{ "type": "sparkline" }` payloads fall back to `Unknown`.
    pub values: Vec<Option<u64>>,
    #[serde(default)]
    pub max: Option<u64>,
    #[serde(default)]
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayBarChartBlock {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub horizontal: bool,
    /// Required on the wire so stub/malformed `{ "type": "barChart" }` payloads fall back to `Unknown`.
    pub groups: Vec<crate::ui::rich::chart::BarGroupData>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayChartBlock {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub kind: crate::ui::rich::chart::ChartKind,
    /// Required on the wire so stub/malformed `{ "type": "chart" }` payloads fall back to `Unknown`.
    pub series: Vec<crate::ui::rich::chart::Series>,
    #[serde(default)]
    pub x: crate::ui::rich::chart::AxisSpec,
    #[serde(default)]
    pub y: crate::ui::rich::chart::AxisSpec,
    #[serde(default)]
    pub marker: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DisplayCanvasBlock {
    #[serde(default)]
    pub text: String,
    #[serde(default = "default_canvas_axis")]
    pub x: [f64; 2],
    #[serde(default = "default_canvas_axis")]
    pub y: [f64; 2],
    /// Required on the wire so stub/malformed `{ "type": "canvas" }` payloads fall back to `Unknown`.
    pub shapes: Vec<crate::ui::rich::canvas::Shape>,
    #[serde(default)]
    pub marker: Option<String>,
}

tagged_union! {
    /// `ToolDisplayBlockSchema`: a known block, or any other `{type, text}` drawn as its text.
    #[derive(Debug, Clone, PartialEq)]
    pub enum DisplayBlock, raw RawDisplayBlock, tag "type", lenient {
        "text" => Text(TextBlock),
        "output" => Output(OutputBlock),
        "diff" => Diff(DiffBlock),
        "list" => List(ListBlock),
        "fields" => Fields(FieldsBlock),
        "markdown" => Markdown(MarkdownBlock),
        "path" => Path(PathBlock),
        "table" => Table(DisplayTableBlock),
        "tree" => Tree(DisplayTreeBlock),
        "gauge" => Gauge(DisplayGaugeBlock),
        "sparkline" => Sparkline(DisplaySparklineBlock),
        "barChart" => BarChart(DisplayBarChartBlock),
        "chart" => Chart(DisplayChartBlock),
        "canvas" => Canvas(DisplayCanvasBlock),
    }
}

impl DisplayBlock {
    /// Probe without cloning chart points, tree nodes or table rows on the layout path.
    pub fn is_rich(&self) -> bool {
        matches!(
            self,
            Self::Table(_)
                | Self::Tree(_)
                | Self::Gauge(_)
                | Self::Sparkline(_)
                | Self::BarChart(_)
                | Self::Chart(_)
                | Self::Canvas(_)
        )
    }

    /// The block's plain rendering: the fallback for a surface that does not know its type.
    pub fn text(&self) -> &str {
        match self {
            Self::Text(block) => &block.text,
            Self::Output(block) => &block.text,
            Self::Diff(block) => &block.text,
            Self::List(block) => &block.text,
            Self::Fields(block) => &block.text,
            Self::Markdown(block) => &block.text,
            Self::Path(block) => &block.text,
            Self::Table(block) => &block.text,
            Self::Tree(block) => &block.text,
            Self::Gauge(block) => &block.text,
            Self::Sparkline(block) => &block.text,
            Self::BarChart(block) => &block.text,
            Self::Chart(block) => &block.text,
            Self::Canvas(block) => &block.text,
            Self::Unknown { raw, .. } => raw.get("text").and_then(Value::as_str).unwrap_or(""),
        }
    }

    /// Converts a structured rich block to its Ratatui [`crate::ui::rich::RichBlock`]; `None` for line-based blocks.
    pub fn to_rich_block(&self) -> Option<crate::ui::rich::RichBlock> {
        use crate::ui::rich::{RichBlock, canvas, chart, gauge, table, tree};
        match self {
            Self::Table(block) => Some(RichBlock::Table(table::TableBlock {
                text: block.text.clone(),
                header: block.header.clone(),
                rows: block.rows.clone(),
                align: block.align.clone(),
                selected: block.selected,
            })),
            Self::Tree(block) => Some(RichBlock::Tree(tree::TreeBlock {
                text: block.text.clone(),
                nodes: block.nodes.clone(),
            })),
            Self::Gauge(block) => Some(RichBlock::Gauge(gauge::GaugeBlock {
                text: block.text.clone(),
                label: block.label.clone(),
                ratio: block.ratio,
                tone: block.tone.clone(),
                line: block.line,
            })),
            Self::Sparkline(block) => Some(RichBlock::Sparkline(chart::SparklineBlock {
                text: block.text.clone(),
                values: block.values.clone(),
                max: block.max,
                tone: block.tone.clone(),
            })),
            Self::BarChart(block) => Some(RichBlock::BarChart(chart::BarChartBlock {
                text: block.text.clone(),
                horizontal: block.horizontal,
                groups: block.groups.clone(),
            })),
            Self::Chart(block) => Some(RichBlock::Chart(chart::ChartBlock {
                text: block.text.clone(),
                kind: block.kind,
                series: block.series.clone(),
                x: block.x.clone(),
                y: block.y.clone(),
                marker: block.marker.clone(),
            })),
            Self::Canvas(block) => Some(RichBlock::Canvas(canvas::CanvasBlock {
                text: block.text.clone(),
                x: block.x,
                y: block.y,
                shapes: block.shapes.clone(),
                marker: block.marker.clone(),
            })),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Location {
    pub path: String,
    pub line: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Outcome {
    pub text: String,
    pub tone: Option<Tone>,
    /// Draws a failure as interrupted.
    pub stopped: Option<bool>,
}

/// `ToolDisplaySchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ToolDisplay {
    /// The tool's display name: `Bash`, `File`, `github/search_code`.
    pub title: String,
    pub summary: Option<String>,
    #[serde(default)]
    pub meta: Vec<String>,
    #[serde(default)]
    pub subjects: Vec<String>,
    pub reason: Option<String>,
    pub kind: Option<ToolKind>,
    #[serde(default)]
    pub locations: Vec<Location>,
    /// Overrides the mark the tool's status implies.
    pub state: Option<UiState>,
    pub outcome: Option<Outcome>,
    pub blocks: Vec<DisplayBlock>,
    /// Blocks shown only when the row is expanded, before the others.
    #[serde(default)]
    pub preface: Vec<DisplayBlock>,
}

// ---------------------------------------------------------------------------------------------------------------
// Text helpers every ToolDisplay surface needs
// ---------------------------------------------------------------------------------------------------------------

/// `sanitizeTerminalText` (`packages/common/src/sanitize.ts`) through the crate's one mirror of it
/// (`text/sanitize.rs`, which runs the TypeScript passes in order): control sequences (OSC, DCS, CSI, ESC), bidi
/// and invisible characters are removed, CR and CRLF become LF. Tool output and arguments are untrusted: a link, a
/// title or a cursor move in them must show as nothing, never act.
pub fn sanitize_terminal_text(value: &str) -> String {
    crate::text::sanitize_terminal_text(value).into_owned()
}

/// `clipText`: `text` cut to `max` UTF-16 code units, ending in the active ellipsis (`…` / `...`) when cut; the cut
/// falls between grapheme clusters.
pub fn clip_text(text: &str, max: usize) -> String {
    use unicode_segmentation::UnicodeSegmentation;
    if max == 0 {
        return String::new();
    }
    if text.encode_utf16().nth(max).is_none() {
        return text.to_string();
    }
    let mark = crate::theme::glyphs::set().ellipsis;
    let mark_units = mark.encode_utf16().count();
    if max <= mark_units {
        return mark.chars().take(max).collect();
    }
    let room = max - mark_units;
    let mut kept = String::new();
    let mut used = 0;
    for grapheme in text.graphemes(true) {
        let units = grapheme.encode_utf16().count();
        if used + units > room {
            break;
        }
        kept.push_str(grapheme);
        used += units;
    }
    kept.push_str(mark);
    kept
}

/// `clip`: one sanitized line of at most `max` characters, ending in `…` when cut.
pub fn clip(text: &str, max: usize) -> String {
    let clean = crate::text::sanitize_terminal_text(text);
    let first = clean.split('\n').next().unwrap_or("").trim();
    let clipped = clip_text(first, max);
    if clipped.contains('\t') {
        clipped.replace('\t', " ")
    } else {
        clipped
    }
}

/// `bodyLines`: output as display rows: terminal controls stripped, tabs widened to the next tab stop of four columns, blank rows at both
/// ends dropped.
pub fn body_lines(text: &str) -> Vec<String> {
    let clean = sanitize_terminal_text(text);
    let mut rows: Vec<String> = clean
        .split('\n')
        .map(|row| expand_tabs(row, TAB_WIDTH).into_owned())
        .collect();
    while rows.last().is_some_and(|row| row.trim().is_empty()) {
        rows.pop();
    }
    let leading = rows.iter().take_while(|row| row.trim().is_empty()).count();
    rows.drain(..leading);
    rows
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// A JavaScript `\b` after the first `at` bytes of `text`.
pub fn word_boundary_after(text: &str, at: usize) -> bool {
    let before = text[..at].chars().next_back().is_some_and(is_word_char);
    let after = text[at..].chars().next().is_some_and(is_word_char);
    before != after
}

/// The `STOPPED` pattern of `octocode/render/tool.ts`: a failure summary that says the call was interrupted rather
/// than failed (`aborted`, `This operation was aborted`, `interrupted`, `cancelled`, `stopped`, `not run`, with an
/// optional `error:` and `MCP` prefix).
pub fn is_stopped_summary(text: &str) -> bool {
    let lower = text.to_lowercase();
    let mut rest = lower.as_str();
    if let Some(after) = rest.strip_prefix("error:") {
        rest = after.trim_start();
    }
    if let Some(after) = rest.strip_prefix("mcp ") {
        rest = after;
    }
    for lead in ["the ", "this ", ""] {
        let Some(after) = rest.strip_prefix(lead) else {
            continue;
        };
        for noun in ["operation ", "request ", "run "] {
            if let Some(after) = after.strip_prefix(noun) {
                let after = after.strip_prefix("was ").unwrap_or(after);
                if after.starts_with("aborted") {
                    return true;
                }
            }
        }
    }
    if rest.starts_with("aborted")
        || rest.starts_with("interrupted")
        || rest.starts_with("cancelled")
        || rest.starts_with("canceled")
    {
        return true;
    }
    ["stopped", "not run"]
        .iter()
        .any(|word| rest.starts_with(word) && word_boundary_after(rest, word.len()))
}

/// `isUnifiedDiff` (`utils/code-sniff.ts`): at a line start, a hunk head `@@ -1,2 +1,3 @@`, a `diff --git a b` head, or
/// a `--- x` line followed by a `+++ y` line (each name starting with a non-space).
pub fn is_unified_diff(text: &str) -> bool {
    /// `\d+(?:,\d+)?`
    fn range(part: &str) -> bool {
        let mut pieces = part.split(',');
        let numeric = |piece: &str| !piece.is_empty() && piece.bytes().all(|b| b.is_ascii_digit());
        pieces.next().is_some_and(numeric)
            && pieces.next().is_none_or(numeric)
            && pieces.next().is_none()
    }
    /// `<prefix>\S`: the prefix, then a character that is not whitespace.
    fn named(line: &str, prefix: &str) -> bool {
        line.strip_prefix(prefix)
            .and_then(|rest| rest.chars().next())
            .is_some_and(|c| !c.is_whitespace())
    }
    let mut previous_minus = false;
    for line in text.split('\n') {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            let mut names = rest.splitn(2, ' ');
            let first = names.next().unwrap_or("");
            let second = names.next().unwrap_or("");
            if !first.is_empty()
                && !first.contains(char::is_whitespace)
                && second.chars().next().is_some_and(|c| !c.is_whitespace())
            {
                return true;
            }
        }
        if let Some(rest) = line.strip_prefix("@@ -")
            && let Some((old, tail)) = rest.split_once(" +")
            && range(old)
            && let Some((new, _)) = tail.split_once(" @@")
            && range(new)
        {
            return true;
        }
        if previous_minus && named(line, "+++ ") {
            return true;
        }
        previous_minus = named(line, "--- ");
    }
    false
}

/// `outputLanguage` (`theme/output-style.ts`): `json` when the whole text parses as an object or array, `yaml` when
/// at least two of its first five non-blank lines are `key:` pairs.
pub fn output_language(text: &str) -> Option<&'static str> {
    if text.len() > 256 * 1024 {
        return None;
    }
    let body = text.trim();
    if (body.starts_with('[') || body.starts_with('{'))
        && serde_json::from_str::<Value>(body).is_ok()
    {
        return Some("json");
    }
    let keyed = body
        .split('\n')
        .take(40)
        .filter(|line| !line.trim().is_empty())
        .take(5)
        .filter(|line| {
            let line = line.trim_start();
            let key: String = line
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            !key.is_empty()
                && !key.starts_with(|c: char| c.is_ascii_digit() || c == '-')
                && line[key.len()..]
                    .strip_prefix(':')
                    .is_some_and(|after| after.is_empty() || after.starts_with(char::is_whitespace))
        })
        .count();
    (keyed >= 2).then_some("yaml")
}

impl Outcome {
    /// Whether the outcome says the call was interrupted: the flag, or a summary that reads as a stop.
    pub fn is_stopped(&self) -> bool {
        self.stopped == Some(true)
    }
}

impl ToolDisplay {
    /// The single block a collapsed view may show whole: the display's blocks without `path` blocks.
    pub fn shown_blocks(&self, include_preface: bool) -> Vec<&DisplayBlock> {
        let preface = if include_preface {
            self.preface.as_slice()
        } else {
            &[]
        };
        preface
            .iter()
            .chain(self.blocks.iter())
            .filter(|block| !matches!(block, DisplayBlock::Path(_)))
            .collect()
    }

    /// The first `path` block (the saved or log file of the output), from the preface when `include_preface`.
    pub fn spill(&self, include_preface: bool) -> Option<&PathBlock> {
        let preface = if include_preface {
            self.preface.as_slice()
        } else {
            &[]
        };
        preface
            .iter()
            .chain(self.blocks.iter())
            .find_map(|block| match block {
                DisplayBlock::Path(path) => Some(path),
                _ => None,
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sanitizer_removes_terminal_sequences_and_keeps_text() {
        let link = "\u{1b}]8;;https://evil.example\u{7}click\u{1b}]8;;\u{7}";
        assert_eq!(sanitize_terminal_text(link), "click");
        assert_eq!(sanitize_terminal_text("\u{1b}]0;title\u{1b}\\hi"), "hi");
        assert_eq!(sanitize_terminal_text("\u{1b}[31mred\u{1b}[0m"), "red");
        assert_eq!(sanitize_terminal_text("a\r\nb\rc"), "a\nb\nc");
        assert_eq!(sanitize_terminal_text("x\u{202e}y\u{200b}z"), "xyz");
        assert_eq!(sanitize_terminal_text("tab\there\u{7}"), "tab\there");
        assert_eq!(sanitize_terminal_text("\u{1b}Pdcs\u{1b}\\ok"), "ok");
    }

    #[test]
    fn sanitizer_keeps_emoji_joiners_and_selectors() {
        let family = "👩\u{200d}💻";
        assert_eq!(sanitize_terminal_text(family), family);
        assert_eq!(sanitize_terminal_text("a\u{200d}b"), "ab");
        assert_eq!(sanitize_terminal_text("❤\u{fe0f}"), "❤\u{fe0f}");
        assert_eq!(sanitize_terminal_text("a\u{fe0f}"), "a");
        assert_eq!(sanitize_terminal_text("日本語 ok"), "日本語 ok");
    }

    #[test]
    fn unterminated_strings_end_at_their_line() {
        assert_eq!(sanitize_terminal_text("\u{1b}]8;;x\nnext"), "\nnext");
    }

    #[test]
    fn clip_cuts_by_characters_and_takes_the_first_line() {
        assert_eq!(clip("abcdef", 4), "abc…");
        assert_eq!(clip("  one\ntwo ", 10), "one");
        assert_eq!(clip("a\u{1b}[1mb", 10), "ab");
        assert_eq!(clip_text("日本語です", 3), "日本…");
        assert_eq!(clip_text("abc", 0), "");
    }

    #[test]
    fn stopped_summaries_follow_the_node_pattern() {
        for text in [
            "aborted",
            "Error: This operation was aborted",
            "MCP request aborted",
            "operation aborted",
            "Interrupted by user",
            "Cancelled",
            "stopped",
            "Not run",
        ] {
            assert!(is_stopped_summary(text), "{text}");
        }
        for text in ["stoppedx", "exit 1", "abort", "not running"] {
            assert!(!is_stopped_summary(text), "{text}");
        }
    }

    #[test]
    fn detects_unified_diffs_but_not_numbered_listings() {
        assert!(is_unified_diff("@@ -1,2 +1,3 @@\n a"));
        assert!(is_unified_diff("diff --git a/x b/x\nindex 1"));
        assert!(is_unified_diff("--- a/x\n+++ b/x\n@@"));
        assert!(!is_unified_diff("-1 old\n+1 new"));
        assert!(!is_unified_diff("- item\n- item"));
        // The regex's exact shapes: one comma per range, a name right after `--- ` and `+++ `, two git names.
        assert!(!is_unified_diff("@@ -1,2,3 +1 @@"));
        assert!(!is_unified_diff("---  a\n+++ b"));
        assert!(!is_unified_diff("--- a\n+++  b"));
        assert!(!is_unified_diff("diff --git a"));
        assert!(is_unified_diff("intro\n@@ -7 +7,2 @@ fn main"));
    }

    #[test]
    fn body_lines_trim_blank_rows_and_widen_tabs() {
        assert_eq!(body_lines("\n\na\t1\n\nb\n\n"), vec!["a   1", "", "b"]);
        assert!(body_lines("\n \n").is_empty());
    }

    #[test]
    fn body_lines_tabs_reach_the_next_tab_stop_of_four() {
        // Columns line up the way the plain wrap path (`text::wrap`) and the coloured shell path draw them.
        assert_eq!(
            body_lines("abcd\te\nab\tc\n\tx"),
            vec!["abcd    e", "ab  c", "    x"]
        );
        // A wide character counts two columns.
        assert_eq!(body_lines("日本\tx"), vec!["日本    x"]);
    }

    #[test]
    fn guesses_json_and_yaml_output() {
        assert_eq!(output_language("{\"a\": 1}"), Some("json"));
        assert_eq!(output_language("{not json"), None);
        assert_eq!(output_language("name: x\nvalue: 2\n"), Some("yaml"));
        assert_eq!(output_language("one line: only\nprose here"), None);
    }

    #[test]
    fn unknown_and_malformed_blocks_decode_as_text() {
        let display: ToolDisplay = serde_json::from_value(json!({
            "title": "T",
            "blocks": [
                {"type": "chart", "text": "fallback"},
                {"type": "diff", "text": "broken", "files": "nope"},
                {"type": "text", "text": "ok"},
            ],
        }))
        .unwrap_or_else(|error| panic!("decode: {error}"));
        assert_eq!(display.blocks.len(), 3);
        assert_eq!(display.blocks[0].text(), "fallback");
        assert_eq!(display.blocks[1].text(), "broken");
        assert!(matches!(display.blocks[1], DisplayBlock::Unknown { .. }));
        assert!(matches!(display.blocks[2], DisplayBlock::Text(_)));
    }

    #[test]
    fn spill_and_shown_blocks_split_path_blocks_out() {
        let display: ToolDisplay = serde_json::from_value(json!({
            "title": "T",
            "preface": [{"type": "text", "text": "prompt"}],
            "blocks": [
                {"type": "output", "text": "x"},
                {"type": "path", "text": "log: /a", "label": "log", "path": "/a"},
            ],
        }))
        .unwrap_or_else(|error| panic!("decode: {error}"));
        assert_eq!(display.shown_blocks(false).len(), 1);
        assert_eq!(display.shown_blocks(true).len(), 2);
        assert_eq!(display.spill(false).map(|p| p.path.as_str()), Some("/a"));
    }

    #[test]
    fn rich_display_blocks_decode_and_convert_while_stubs_stay_unknown() {
        let display: ToolDisplay = serde_json::from_value(json!({
            "title": "Render",
            "blocks": [
                {"type": "table", "text": "t", "header": ["Name", "Count"], "rows": [["alpha", "42"]]},
                {"type": "tree", "text": "r", "nodes": [{"label": "root"}]},
                {"type": "gauge", "text": "g", "label": "cpu", "ratio": 0.5, "tone": "future-tone"},
                {"type": "sparkline", "text": "s", "values": [1, null, 3]},
                {"type": "barChart", "text": "b", "groups": [{"bars": [{"label": "a", "value": 2}]}]},
                {"type": "chart", "text": "c", "series": [{"name": "s", "points": [[0, 1]]}]},
                {"type": "canvas", "text": "v", "shapes": [{"shape": "line", "x1": 0, "y1": 0, "x2": 1, "y2": 1}]},
                {"type": "chart", "text": "stub without series"},
                {"type": "table", "text": "stub without rows"},
            ],
        }))
        .unwrap_or_else(|error| panic!("decode: {error}"));
        for block in &display.blocks[..7] {
            assert!(block.to_rich_block().is_some(), "{block:?}");
        }
        assert!(matches!(
            &display.blocks[2],
            DisplayBlock::Gauge(gauge) if gauge.tone == Some(Tone::Other("future-tone".to_string()))
        ));
        assert!(matches!(
            &display.blocks[7],
            DisplayBlock::Unknown { type_name, .. } if type_name == "chart"
        ));
        assert!(matches!(
            &display.blocks[8],
            DisplayBlock::Unknown { type_name, .. } if type_name == "table"
        ));
    }

    #[test]
    fn clip_text_respects_active_glyph_set_and_tool_kind_read_only() {
        assert_eq!(clip_text("abcdef", 5), "abcd…");
        crate::theme::glyphs::with_ascii(|| {
            assert_eq!(clip_text("abcdef", 5), "ab...");
            assert_eq!(clip_text("abcdef", 3), "...");
            assert_eq!(clip_text("abcdef", 2), "..");
            assert_eq!(clip_text("abc", 3), "abc");
        });
        assert!(ToolKind::Read.is_read_only());
        assert!(ToolKind::Search.is_read_only());
        assert!(ToolKind::Fetch.is_read_only());
        assert!(!ToolKind::Edit.is_read_only());
        assert!(!ToolKind::Execute.is_read_only());
    }
}
