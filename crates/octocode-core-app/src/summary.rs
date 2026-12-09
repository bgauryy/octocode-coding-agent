//! A compaction summary as a person reads it: `compactionSummaryText`, `viewSummary` and `splitSummary`
//! (`packages/coding-agent/src/core/compaction/summary-view.ts`).

use crate::text::utf16_prefix;
use fancy_regex::Regex;
use octocode_core_session::js_json::utf16_len;
use std::sync::LazyLock;

const USER_HEADING: &str = "## User Messages (verbatim, oldest first)";

/// The prompt `workflows/compaction/checkpoint-reference.md` with `{{file}}` where the file goes: the one source the
/// writer and this reader share.
const CHECKPOINT_TEMPLATE: &str = include_str!(
    "../../../packages/coding-agent/src/octocode/native/prompts/workflows/compaction/checkpoint-reference.md"
);

/// Characters per token of an estimate without a known model family (`CHARS_PER_TOKEN`).
const CHARS_PER_TOKEN: f64 = 2.5;

fn regex(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| regex($text));
    };
}

pattern!(RECOVERY, r"\n\n## Recovery\n(?:- [^\n]*(?:\n|$))+$");
pattern!(
    FILE_LISTS,
    r"\n\n<(read-files|modified-files)>\n[\s\S]*?\n</\1>"
);
pattern!(
    SAVED_RESULTS,
    r#"^\n\n<saved-results(?: count="\d+")?>\n[\s\S]*?\n</saved-results>$"#
);
pattern!(USER_MESSAGE, r"<user-message>\n([\s\S]*?)\n</user-message>");
pattern!(
    OMITTED,
    r"^\n\n## User Messages \(verbatim, oldest first\)\nEarlier user messages not kept here: (\d+)"
);
pattern!(
    ARCHIVE,
    r"Folder (.+?) \([^)]*indexes every segment\)\. This compaction is segment (\d+)"
);
pattern!(
    TRANSCRIPT,
    r"the full transcript (?:before this summary )?is (.+?) \(JSONL"
);
pattern!(LABEL_LINE, r"^\[[^\]\n]+\]$");
pattern!(ANSWER_ENTRY, r#"^"(.*)" → (.*)$"#);

fn replace_all(pattern: &LazyLock<Option<Regex>>, text: &str, with: &str) -> String {
    pattern.as_ref().map_or_else(
        || text.to_owned(),
        |re| re.replace_all(text, with).into_owned(),
    )
}

/// The last byte offset of `needle` in `text`.
fn last_index(text: &str, needle: &str) -> Option<usize> {
    text.rfind(needle)
}

fn without_saved_results(body: &str) -> String {
    let Some(at) = last_index(body, "\n\n<saved-results") else {
        return body.to_owned();
    };
    let whole = SAVED_RESULTS
        .as_ref()
        .is_some_and(|re| re.is_match(&body[at..]).unwrap_or(false));
    if whole {
        body[..at].to_owned()
    } else {
        body.to_owned()
    }
}

fn model_part(text: &str) -> String {
    replace_all(&FILE_LISTS, &without_saved_results(text), "")
}

struct Split {
    body: String,
    messages: Vec<String>,
    omitted: u64,
}

fn split_summary(summary: &str) -> Split {
    let recovered = replace_all(&RECOVERY, summary, "");
    let heading = format!("\n\n{USER_HEADING}\n");
    let at = [
        last_index(&recovered, &heading),
        last_index(&recovered, "\n\n## User Messages\n"),
    ]
    .into_iter()
    .flatten()
    .max();
    let Some(at) = at else {
        return Split {
            body: model_part(&recovered),
            messages: Vec::new(),
            omitted: 0,
        };
    };
    let section = &recovered[at..];
    let messages = USER_MESSAGE
        .as_ref()
        .map(|re| {
            re.captures_iter(section)
                .filter_map(Result::ok)
                .filter_map(|found| found.get(1).map(|m| m.as_str().to_owned()))
                .collect()
        })
        .unwrap_or_default();
    let omitted = OMITTED
        .as_ref()
        .and_then(|re| re.captures(section).ok().flatten())
        .and_then(|found| found.get(1)?.as_str().parse().ok())
        .unwrap_or(0);
    Split {
        body: model_part(&recovered[..at]),
        messages,
        omitted,
    }
}

fn capture(pattern: &LazyLock<Option<Regex>>, text: &str) -> Option<Vec<String>> {
    let found = pattern.as_ref()?.captures(text).ok().flatten()?;
    Some(
        (1..found.len())
            .map(|i| {
                found
                    .get(i)
                    .map_or(String::new(), |m| m.as_str().to_owned())
            })
            .collect(),
    )
}

/// The file the summary says holds the complete checkpoint.
fn checkpoint_file(summary: &str) -> Option<String> {
    let (before, after) = CHECKPOINT_TEMPLATE
        .trim_end_matches('\n')
        .split_once("{{file}}")?;
    let after = utf16_prefix(after, 10);
    let pattern = format!(
        "{}(.+?){}",
        fancy_regex::escape(before),
        fancy_regex::escape(&after)
    );
    let found = Regex::new(&pattern)
        .ok()?
        .captures(summary)
        .ok()
        .flatten()?;
    found.get(1).map(|m| m.as_str().to_owned())
}

fn token_count(count: u64) -> String {
    if count < 1_000 {
        return count.to_string();
    }
    #[allow(clippy::cast_precision_loss)]
    let tenths = (count as f64 / 100.0).round() / 10.0;
    let text = format!("{tenths}k");
    text.strip_suffix(".0k")
        .map_or(text.clone(), |head| format!("{head}k"))
}

fn cut(text: &str, max: usize) -> String {
    if utf16_len(text) > max {
        format!("{}…", utf16_prefix(text, max - 1))
    } else {
        text.to_owned()
    }
}

/// A kept message as one list line.
fn kept_line(text: &str) -> String {
    let mut lines = text
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let first = lines.next().unwrap_or("");
    let rest: Vec<&str> = lines.collect();
    let labelled = LABEL_LINE
        .as_ref()
        .is_some_and(|re| re.is_match(first).unwrap_or(false));
    if !labelled || rest.is_empty() {
        return cut(first, 100);
    }
    let lead = capture(&ANSWER_ENTRY, rest[0]).map_or_else(
        || rest[0].to_owned(),
        |entry| format!("\"{}\" → {}", cut(&entry[0], 48), entry[1]),
    );
    let more = if rest.len() > 1 {
        format!(" (+{} more)", rest.len() - 1)
    } else {
        String::new()
    };
    format!(
        "{}{more}",
        cut(&format!("{first} {lead}"), 100 - utf16_len(&more))
    )
}

/// `1234567` as `1,234,567`.
fn grouped(number: f64) -> String {
    let whole = format!("{number:.0}");
    let (sign, digits) = whole
        .strip_prefix('-')
        .map_or(("", whole.as_str()), |d| ("-", d));
    let mut out = String::new();
    for (i, char) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(char);
    }
    format!("{sign}{out}")
}

/// `compactionSummaryText`: Markdown for a client with no terminal component.
#[must_use]
pub fn compaction_summary_text(summary: &str, tokens_before: f64) -> String {
    let split = split_summary(summary);
    let archive = capture(&ARCHIVE, summary);
    let checkpoint = checkpoint_file(summary);
    let transcript = capture(&TRANSCRIPT, summary).map(|found| found[0].clone());
    let mut records: Vec<String> = Vec::new();
    if let Some(archive) = &archive {
        records.push(format!("archive: segment {} · {}", archive[1], archive[0]));
    }
    if let Some(file) = &checkpoint {
        records.push(format!("checkpoint: {file}"));
    }
    if let Some(transcript) = &transcript {
        records.push(format!("transcript: {transcript}"));
    }
    // A saved checkpoint's inline text only tells the model to read the file.
    let body = if checkpoint.is_some() {
        String::new()
    } else {
        split.body
    };
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    let summary_tokens = (utf16_len(summary) as f64 / CHARS_PER_TOKEN).ceil() as u64;
    let kept = split.messages.len();
    let mut sections = vec![
        format!(
            "**Compacted {} tokens into a ~{}-token summary**",
            grouped(tokens_before),
            token_count(summary_tokens)
        ),
        body.trim().to_owned(),
        records
            .iter()
            .map(|record| format!("- {record}"))
            .collect::<Vec<_>>()
            .join("\n"),
    ];
    if kept > 0 {
        let mut lines = vec![format!(
            "Kept {kept} user message{} word for word{}:",
            if kept == 1 { "" } else { "s" },
            if split.omitted > 0 {
                format!("; {} earlier not kept", split.omitted)
            } else {
                String::new()
            }
        )];
        lines.extend(
            split
                .messages
                .iter()
                .map(|text| format!("- {}", kept_line(text))),
        );
        sections.push(lines.join("\n"));
    }
    sections.retain(|section| !section.is_empty());
    sections.join("\n\n")
}
