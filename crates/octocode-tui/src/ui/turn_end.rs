//! The line a job ends with (`octocode-turn`), composed here from the entry's structured fields (`turn-line.ts`): the
//! state mark and word, the time, and what the job did. The host's `text` is only the fallback for an entry that has no
//! `state`. Width decides which parts stay: the state, the time and an open-items warning are never dropped.

use std::time::Duration;

use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::text::{format_duration, truncate_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::Ctx;

/// How a job ended (`TurnState` in `turn-line.ts`).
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
        let lights = glyphs::set().lights;
        match self {
            Self::Done => lights[3],
            Self::Failed => lights[4],
            Self::Cancelled => lights[5],
        }
    }

    fn token(self) -> Token {
        match self {
            Self::Done => Token::Success,
            Self::Failed => Token::Error,
            Self::Cancelled => Token::Muted,
        }
    }
}

fn count(data: &Value, key: &str) -> u64 {
    data.get(key)
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .map_or(0, |value| value as u64)
}

fn plural(n: u64, noun: &str) -> String {
    format!("{n} {noun}{}", if n == 1 { "" } else { "s" })
}

/// `3 files +1 ~2 −1 (+88 −12)`, and its short form `3 files`; none without a changed file.
fn files(data: &Value) -> Option<(String, String)> {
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
    let buckets = [("+", added), ("~", modified), (minus, deleted)]
        .iter()
        .filter(|(_, n)| *n > 0)
        .map(|(mark, n)| format!("{mark}{n}"))
        .collect::<Vec<_>>()
        .join(" ");
    let lines = match (count(files, "plus"), count(files, "minus")) {
        (0, 0) => String::new(),
        (plus, less) => format!(" (+{plus} {minus}{less})"),
    };
    let short = plural(total, "file");
    Some((format!("{short} {buckets}{lines}"), short))
}

/// One optional part of the line: its full text, a shorter text when it has one, and the step it leaves at.
struct Segment {
    full: String,
    short: Option<String>,
    shortened: bool,
    dropped: bool,
}

impl Segment {
    fn new(full: String, short: Option<String>) -> Self {
        Self {
            full,
            short,
            shortened: false,
            dropped: false,
        }
    }

    fn text(&self) -> Option<&str> {
        if self.dropped {
            None
        } else if self.shortened {
            self.short.as_deref()
        } else {
            Some(&self.full)
        }
    }
}

/// The order parts give way when the row is too narrow: the least telling first.
const DROP_ORDER: [&str; 8] = [
    "cache",
    "waited",
    "dropped",
    "files-detail",
    "agents",
    "tools",
    "files",
    "cost",
];

/// The job's line at `width`, or `None` when the entry has no structured `state` (the caller draws its `text`).
pub fn line(ctx: &Ctx<'_>, data: &Value, width: usize) -> Option<Line<'static>> {
    let end = End::parse(data.get("state")?.as_str()?)?;
    let ms = data.get("ms")?.as_f64()?.max(0.0);
    let open = data
        .get("open")
        .and_then(Value::as_array)
        .map_or(0, |open| {
            open.iter().filter(|item| item.is_string()).count() as u64
        });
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
    if let Some((full, short)) = files(data) {
        parts.push(("files-detail", Segment::new(full, Some(short))));
    }
    let agents = count(data, "agents");
    if agents > 0 {
        parts.push(("agents", Segment::new(plural(agents, "agent"), None)));
    }
    if let Some(cost) = data
        .get("costText")
        .and_then(Value::as_str)
        .filter(|cost| !cost.is_empty())
    {
        parts.push(("cost", Segment::new(cost.to_string(), None)));
    }
    let cache = count(data, "cache");
    if cache > 0 {
        parts.push(("cache", Segment::new(format!("cache {cache}%"), None)));
    }
    let dropped = count(data, "dropped");
    if dropped > 0 {
        parts.push((
            "dropped",
            Segment::new(format!("{} dropped", plural(dropped, "nudge")), None),
        ));
    }
    let sep = glyphs::set().sep;
    let warn = glyphs::set().warning;
    let render = |parts: &[(&str, Segment)]| -> Line<'static> {
        let theme = ctx.theme;
        let warned = open > 0 && end == End::Done;
        let (mark, mark_token) = if warned {
            (warn, Token::Warning)
        } else {
            (end.mark(), end.token())
        };
        let mut spans = vec![
            Span::raw(" "),
            Span::styled(mark.to_string(), theme.style(mark_token)),
            Span::styled(
                format!(
                    " {} {}",
                    end.word(),
                    format_duration(Duration::from_millis(ms as u64))
                ),
                theme.style(Token::Dim),
            ),
        ];
        for text in parts.iter().filter_map(|(_, segment)| segment.text()) {
            spans.push(Span::styled(
                format!("{sep}{text}"),
                theme.style(Token::Dim),
            ));
        }
        if open > 0 {
            spans.push(Span::styled(
                format!("{sep}{warn} {open} open"),
                theme.style(Token::Warning),
            ));
        }
        Line::from(spans)
    };
    let mut line = render(&parts);
    for step in DROP_ORDER {
        if crate::text::line_width(&line) <= width {
            break;
        }
        // `files-detail` first shortens to the count; `files` later drops that count.
        let name = if step == "files" {
            "files-detail"
        } else {
            step
        };
        if let Some((_, segment)) = parts.iter_mut().find(|(part, _)| *part == name) {
            if step == "files-detail" {
                segment.shortened = true;
            } else {
                segment.dropped = true;
            }
        }
        line = render(&parts);
    }
    Some(truncate_line(&line, width))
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
            "3 files +1 ~2 (+88 −12)",
            "2 agents",
            "≈$0.41",
            "cache 61%",
        ] {
            assert!(wide.contains(want), "{want:?} in {wide:?}");
        }
        assert!(!wide.contains('✻'));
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
        }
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
}
