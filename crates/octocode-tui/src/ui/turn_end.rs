//! The line a job ends with (`octocode-turn`), composed here from the entry's structured fields: the
//! state mark and word, the time, and what the job did. The host's `text` is only the fallback for an entry that has no
//! `state`. Width decides which parts stay: the state, the time and an open-items warning are never dropped.

use std::time::Duration;

use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::text::{format_cost, format_duration, format_tokens, plural, str_width, truncate_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::Ctx;

/// How a job ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    Done,
    Failed,
    Cancelled,
}

impl End {
    fn parse(state: &str) -> Option<Self> {
        match state {
            "done" => Some(Self::Done),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Done => "Done",
            Self::Failed => "Failed",
            Self::Cancelled => "Cancelled",
        }
    }

    /// The mark from the state table (`●` done, `✗` failed, `⊘` cancelled; ASCII keeps one silhouette each).
    fn mark(self) -> &'static str {
        glyphs::set().light(&self.state())
    }

    fn state(self) -> crate::protocol::UiState {
        match self {
            Self::Done => crate::protocol::UiState::Done,
            Self::Failed => crate::protocol::UiState::Failed,
            Self::Cancelled => crate::protocol::UiState::Stopped,
        }
    }

    fn token(self) -> Token {
        crate::theme::effects::state_token(&self.state())
    }
}

fn count(data: &Value, key: &str) -> u64 {
    data.get(key)
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .map_or(0, |value| value as u64)
}

/// `3 files +1 ~2 −1 (+88 −12)`, optional intermediate basename form `file.rs (+12 −3)` for a single nested path,
/// and its short form `3 files`; none without a changed file.
fn files(data: &Value) -> Option<(String, Option<String>, String)> {
    let files = data.get("files")?;
    let (added, modified, deleted) = (
        count(files, "added"),
        count(files, "modified"),
        count(files, "deleted"),
    );
    let total = added + modified + deleted;
    if total == 0 {
        return None;
    }
    let minus = glyphs::set().minus;
    let lines = match (count(files, "plus"), count(files, "minus")) {
        (0, 0) => String::new(),
        (plus, less) => format!(" (+{plus} {minus}{less})"),
    };
    if total == 1
        && let Some(only) = files.get("only")
        && let Some(path) = only.get("path").and_then(Value::as_str)
    {
        let path = &*crate::text::sanitize_terminal_text(path);
        let detail = match (count(only, "plus"), count(only, "minus")) {
            (0, 0) => String::new(),
            (plus, less) => format!(" (+{plus} {minus}{less})"),
        };
        let basename = path.rsplit(['/', '\\']).next().unwrap_or(path);
        let middle =
            (basename != path && !basename.is_empty()).then(|| format!("{basename}{detail}"));
        return Some((format!("{path}{detail}"), middle, plural(total, "file")));
    }
    let short = plural(total, "file");
    Some((format!("{short}{lines}"), None, short))
}

/// One optional part of the line: its full text, an optional intermediate form (e.g. basename), a shorter text when
/// it has one, and the step it leaves at.
struct Segment {
    full: String,
    middle: Option<String>,
    short: Option<String>,
    form: u8,
    dropped: bool,
}

impl Segment {
    fn new(full: String, short: Option<String>) -> Self {
        Self {
            full,
            middle: None,
            short,
            form: 0,
            dropped: false,
        }
    }

    fn with_middle(full: String, middle: Option<String>, short: Option<String>) -> Self {
        Self {
            full,
            middle,
            short,
            form: 0,
            dropped: false,
        }
    }

    fn text(&self) -> Option<&str> {
        if self.dropped {
            None
        } else if self.form >= 2 {
            self.short.as_deref()
        } else if self.form == 1 {
            self.middle.as_deref().or(Some(self.full.as_str()))
        } else {
            Some(&self.full)
        }
    }
}

/// The cached share is on the status footer: a job's line says it only when it is low enough to explain the cost
/// (`LOW_CACHE_PERCENT` in the host's `turn-line.ts`).
const LOW_CACHE_PERCENT: u64 = 80;

/// The order parts give way when the row is too narrow: the least telling first.
const DROP_ORDER: [&str; 12] = [
    "rewind",
    "cache",
    "waited",
    "dropped",
    "files-basename",
    "files-detail",
    "agents",
    "tokens",
    "tools",
    "files",
    "cost",
    "open-refs",
];

/// The job's line at `width`, or `None` when the entry has no structured `state` (the caller draws its `text`).
pub fn line(ctx: &Ctx<'_>, data: &Value, width: usize) -> Option<Line<'static>> {
    let end = End::parse(data.get("state")?.as_str()?)?;
    let ms = data.get("ms")?.as_f64()?.max(0.0);
    let open_refs: Vec<String> = data
        .get("open")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|s| crate::text::sanitize_terminal_text(s).trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let open = open_refs.len() as u64;
    let waited = count(data, "waitedMs");
    let mut parts: Vec<(&str, Segment)> = Vec::new();
    if waited >= 1_000 {
        let time = format_duration(Duration::from_millis(waited));
        parts.push(("waited", Segment::new(format!("waited {time}"), None)));
    }
    let tools = count(data, "tools");
    if tools > 0 {
        parts.push(("tools", Segment::new(plural(tools, "tool"), None)));
    }
    let changed_files = files(data);
    let has_changed_files = changed_files.is_some();
    if let Some((full, middle, short)) = changed_files {
        parts.push((
            "files-detail",
            Segment::with_middle(full, middle, Some(short)),
        ));
    }
    let agents = count(data, "agents");
    if agents > 0 {
        parts.push(("agents", Segment::new(plural(agents, "agent"), None)));
    }
    let tokens = {
        let direct = count(data, "tokens");
        if direct > 0 {
            direct
        } else {
            count(data, "input").saturating_add(count(data, "output"))
        }
    };
    if tokens > 0 {
        parts.push((
            "tokens",
            Segment::new(format!("{} tok", format_tokens(tokens)), None),
        ));
    }
    if let Some(cost) = data
        .get("costText")
        .and_then(Value::as_str)
        .filter(|cost| !cost.is_empty())
    {
        let cost = crate::text::sanitize_terminal_text(cost).into_owned();
        parts.push(("cost", Segment::new(cost, None)));
    } else {
        let raw_cost = data.get("cost").and_then(Value::as_f64).unwrap_or(0.0);
        let unpriced = data
            .get("unpriced")
            .is_some_and(|v| v.as_bool() == Some(true) || v.as_u64().unwrap_or(0) > 0);
        let formatted = format_cost(raw_cost, unpriced);
        if !formatted.is_empty() {
            parts.push(("cost", Segment::new(formatted, None)));
        }
    }
    let cache = count(data, "cache");
    if (1..LOW_CACHE_PERCENT).contains(&cache) {
        parts.push(("cache", Segment::new(format!("cache {cache}%"), None)));
    }
    let dropped = count(data, "dropped");
    if dropped > 0 {
        parts.push((
            "dropped",
            Segment::new(format!("{} dropped", plural(dropped, "nudge")), None),
        ));
    }
    // The job changed files: `/rewind` undoes them. It ends the parts and is the first to go on a narrow row.
    if has_changed_files {
        parts.push(("rewind", Segment::new("/rewind".to_string(), None)));
    }
    if !open_refs.is_empty() {
        let full_refs = if open_refs.len() <= 3 {
            open_refs.join(", ")
        } else {
            format!("{}, +{}", open_refs[..2].join(", "), open_refs.len() - 2)
        };
        let short_refs =
            (open_refs.len() > 1).then(|| format!("{} +{}", open_refs[0], open_refs.len() - 1));
        parts.push(("open-refs", Segment::new(full_refs, short_refs)));
    }
    let sep = glyphs::set().sep;
    let warn = glyphs::set().warning;
    let theme = ctx.theme;
    let warned = open > 0 && end == End::Done;
    // Open items swap the state light for the (non-state) warning mark in its own role.
    let (mark, mark_token) = if warned {
        (glyphs::set().warning, Token::Warning)
    } else {
        (end.mark(), end.token())
    };
    // A job under a second shows no time: `0s` says nothing.
    let header_text = if ms < 1_000.0 {
        format!(" {}", end.word())
    } else {
        format!(
            " {} {}",
            end.word(),
            format_duration(Duration::from_millis(ms as u64))
        )
    };
    // A warned row already leads with the warning mark: the count does not repeat it.
    let open_text = (open > 0).then(|| {
        if warned {
            format!("{sep}{open} open")
        } else {
            format!("{sep}{warn} {open} open")
        }
    });
    let sep_width = str_width(sep);
    let base_width =
        1 + str_width(mark) + str_width(&header_text) + open_text.as_deref().map_or(0, str_width);
    let current_width = |parts: &[(&str, Segment)]| -> usize {
        base_width
            + parts
                .iter()
                .filter_map(|(_, segment)| segment.text())
                .map(|text| sep_width + str_width(text))
                .sum::<usize>()
    };
    for step in DROP_ORDER {
        if current_width(&parts) <= width {
            break;
        }
        // `files-basename` first shortens a nested single path to its basename; `files-detail` shortens to the count;
        // `files` later drops that count.
        let name = if step == "files" || step == "files-basename" {
            "files-detail"
        } else {
            step
        };
        if let Some((_, segment)) = parts.iter_mut().find(|(part, _)| *part == name) {
            if step == "files-basename" {
                segment.form = segment.form.max(1);
            } else if step == "files-detail" {
                segment.form = segment.form.max(2);
            } else {
                segment.dropped = true;
            }
        }
    }
    let mut spans = vec![
        Span::raw(" "),
        Span::styled(mark.to_string(), theme.style(mark_token)),
        Span::styled(header_text, theme.style(Token::Dim)),
    ];
    for text in parts.iter().filter_map(|(_, segment)| segment.text()) {
        spans.push(Span::styled(
            format!("{sep}{text}"),
            theme.style(Token::Dim),
        ));
    }
    if let Some(open_text) = open_text {
        spans.push(Span::styled(open_text, theme.style(Token::Warning)));
    }
    Some(truncate_line(&Line::from(spans), width))
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use serde_json::json;

    use super::*;
    use crate::store::Store;
    use crate::text::line_width;
    use crate::theme::{ColorMode, Theme};

    fn entry() -> Value {
        json!({
            "state": "done", "ms": 252_000, "waitedMs": 65_000, "tools": 23, "agents": 2,
            "costText": "≈$0.41", "cache": 61,
            "files": {"added": 1, "modified": 2, "deleted": 0, "plus": 88, "minus": 12},
        })
    }

    fn row(data: &Value, width: usize) -> String {
        let store = Store::new();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let line = line(&ctx, data, width).expect("structured entry");
        assert!(line_width(&line) <= width, "{width}: {line:?}");
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn a_done_job_reads_its_state_time_and_work() {
        let wide = row(&entry(), 120);
        println!("120:{wide}");
        for want in [
            "● Done 4m12s",
            "waited 1m05s",
            "23 tools",
            "3 files (+88 −12)",
            "2 agents",
            "≈$0.41",
            "cache 61%",
        ] {
            assert!(wide.contains(want), "{want:?} in {wide:?}");
        }
        assert!(!wide.contains('✻'));
    }

    #[test]
    fn the_cached_share_shows_only_when_it_is_low() {
        let mut data = entry();
        for (cache, shown) in [(0, false), (1, true), (79, true), (80, false), (99, false)] {
            data["cache"] = json!(cache);
            assert_eq!(row(&data, 140).contains("cache"), shown, "{cache}");
        }
    }

    #[test]
    fn narrow_forms_give_up_detail_but_keep_the_state_word_and_time() {
        for width in [80, 60, 40, 24] {
            let shown = row(&entry(), width);
            println!("{width}:{shown}");
            assert!(shown.contains("Done 4m12s"), "{width}: {shown:?}");
        }
        assert!(row(&entry(), 40).contains("≈$0.41") || row(&entry(), 40).contains("3 files"));
        // The cache share and the wait go before the tool count does.
        let mid = row(&entry(), 80);
        assert!(!mid.contains("cache"), "{mid:?}");
    }

    #[test]
    fn a_job_that_changed_files_ends_with_rewind_and_a_single_file_names_its_path() {
        let wide = row(&entry(), 140);
        assert!(wide.ends_with("/rewind"), "{wide:?}");
        let mut data = entry();
        data["files"] = json!({
            "added": 0, "modified": 1, "deleted": 0, "plus": 4, "minus": 2,
            "only": {"path": "src/a.rs", "plus": 4, "minus": 2},
        });
        let shown = row(&data, 140);
        assert!(shown.contains("src/a.rs (+4 −2)"), "{shown:?}");
        // `/rewind` is the first part to go on a narrow row.
        let narrow = row(&entry(), 95);
        assert!(
            !narrow.contains("/rewind") || narrow.contains("cache"),
            "{narrow:?}"
        );
        // No files, no rewind.
        let mut none = entry();
        none.as_object_mut().map(|object| object.remove("files"));
        assert!(!row(&none, 140).contains("/rewind"));
    }

    #[test]
    fn control_characters_in_a_path_or_cost_text_never_reach_the_row() {
        let mut data = entry();
        data["files"] = json!({
            "added": 0, "modified": 1, "deleted": 0, "plus": 1, "minus": 0,
            "only": {"path": "a\u{1b}[31m.rs\u{7}", "plus": 1, "minus": 0},
        });
        data["costText"] = json!("$1\u{1b}]0;x\u{7}");
        let shown = row(&data, 140);
        assert!(!shown.chars().any(char::is_control), "{shown:?}");
        assert!(shown.contains(".rs"), "{shown:?}");
    }

    #[test]
    fn failed_and_cancelled_jobs_say_so() {
        let mut data = entry();
        data["state"] = json!("failed");
        assert!(row(&data, 100).starts_with(" ✗ Failed 4m12s"));
        data["state"] = json!("cancelled");
        assert!(row(&data, 100).starts_with(" ⊘ Cancelled 4m12s"));
    }

    #[test]
    fn open_items_warn_and_are_never_dropped() {
        let mut data = entry();
        data["open"] = json!(["B1", "B2"]);
        for width in [100, 50, 30] {
            let shown = row(&data, width);
            println!("{width}:{shown}");
            assert!(shown.starts_with(" ▲ Done"), "{width}: {shown:?}");
            assert!(shown.ends_with("2 open"), "{width}: {shown:?}");
            assert_eq!(shown.matches('▲').count(), 1, "{width}: {shown:?}");
        }
        // A failed job keeps the warning mark on its open count: its lead mark is the failure.
        data["state"] = json!("failed");
        assert!(row(&data, 100).ends_with("▲ 2 open"));
    }

    #[test]
    fn a_job_under_a_second_shows_no_time() {
        let mut data = entry();
        data["ms"] = json!(400);
        let shown = row(&data, 100);
        assert!(shown.contains(" Done · waited"), "{shown:?}");
    }

    #[test]
    fn the_ascii_set_keeps_the_state_word() {
        let mut data = entry();
        // The host composes the cost text; its `≈` is not this row's mark.
        data["costText"] = json!("$0.41");
        data["open"] = json!(["B1"]);
        let shown = glyphs::with_ascii(|| row(&data, 120));
        println!("ascii:{shown}");
        assert!(shown.is_ascii(), "{shown:?}");
        assert!(shown.contains("Done 4m12s") && shown.contains("1 open"));
        data["state"] = json!("failed");
        data["open"] = json!([]);
        let failed = glyphs::with_ascii(|| row(&data, 120));
        assert!(
            failed.contains("Failed") && failed.starts_with(" x "),
            "{failed:?}"
        );
    }

    #[test]
    fn an_entry_without_a_state_is_left_to_the_hosts_text() {
        let store = Store::new();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert!(line(&ctx, &json!({"ms": 4031, "tools": 1}), 80).is_none());
    }

    #[test]
    fn nested_single_file_steps_through_basename_before_count() {
        let mut d = entry();
        d["files"] = json!({
            "added": 0,
            "modified": 1,
            "deleted": 0,
            "only": {
                "path": "packages/coding-agent/src/modes/rust-tui/theme.ts",
                "plus": 12,
                "minus": 3
            }
        });
        let wide = row(&d, 160);
        assert!(
            wide.contains("packages/coding-agent/src/modes/rust-tui/theme.ts (+12"),
            "{wide:?}"
        );
        // At medium width, drops directory prefix to basename + diff counts before falling back to "1 file".
        let medium = row(&d, 68);
        assert!(medium.contains("theme.ts (+12"), "{medium:?}");
        assert!(!medium.contains("packages/coding-agent"), "{medium:?}");
        let narrow = row(&d, 44);
        assert!(narrow.contains("1 file"), "{narrow:?}");
    }
}
