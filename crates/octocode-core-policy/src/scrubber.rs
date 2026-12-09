//! Secret redaction (`codec-redact.ts` parity) for tool outputs and session transcripts.

use regex::{Regex, RegexSet};
use serde_json::Value;
use std::borrow::Cow;
use std::sync::LazyLock;

const MAX_SCRUB_DEPTH: usize = 256;

const UNTOUCHED_KEYS: &[&str] = &["requestTrace", "systemMessage", "systemBase", "$ref"];

fn is_signature_key(key: &str) -> bool {
    key.len() >= 9 && key.to_ascii_lowercase().ends_with("signature")
}

const RAW_PATTERNS: [&str; 9] = [
    r"sk-ant-[A-Za-z0-9_-]{16,}",
    r"sk-proj-[A-Za-z0-9_-]{16,}",
    r"sk-[A-Za-z0-9]{20,}",
    r"gh[pousr]_[A-Za-z0-9]{20,}",
    r"github_pat_[A-Za-z0-9_]{24,}",
    r"AKIA[0-9A-Z]{16}",
    r"xox[baprs]-[A-Za-z0-9-]{16,}",
    r"AIza[0-9A-Za-z_-]{32,}",
    r"(?i)(authorization\s*:\s*bearer\s+)[A-Za-z0-9._~+/=-]{16,}",
];

/// The patterns that compile, each with its index in `RAW_PATTERNS` (the last one keeps its prefix).
static SECRET_PATTERNS: LazyLock<Vec<(usize, Regex)>> = LazyLock::new(|| {
    RAW_PATTERNS
        .iter()
        .enumerate()
        .filter_map(|(idx, pat)| Regex::new(pat).ok().map(|regex| (idx, regex)))
        .collect()
});

/// One pass over a string that says which patterns can match it: a clean string costs this pass alone.
static SECRET_SET: LazyLock<Option<RegexSet>> = LazyLock::new(|| {
    let patterns: Vec<&str> = SECRET_PATTERNS
        .iter()
        .map(|(idx, _)| RAW_PATTERNS[*idx])
        .collect();
    RegexSet::new(patterns).ok()
});

/// Scrub API keys, OAuth tokens, and bearer credentials from arbitrary text.
#[must_use]
pub fn scrub_secrets(input: &str) -> String {
    scrub_cow(input).into_owned()
}

fn scrub_cow(input: &str) -> Cow<'_, str> {
    let hits = SECRET_SET.as_ref().map(|set| set.matches(input));
    if hits.as_ref().is_some_and(|hits| !hits.matched_any()) {
        return Cow::Borrowed(input);
    }
    let mut current = Cow::Borrowed(input);
    for (position, (idx, regex)) in SECRET_PATTERNS.iter().enumerate() {
        // Replacements only remove text, so a pattern the original did not match cannot match later.
        if hits.as_ref().is_some_and(|hits| !hits.matched(position)) || !regex.is_match(&current) {
            continue;
        }
        let replaced = if *idx == 8 {
            regex.replace_all(&current, "${1}[REDACTED]")
        } else {
            regex.replace_all(&current, "[REDACTED]")
        };
        current = Cow::Owned(replaced.into_owned());
    }
    current
}

fn scrub_json_value_at(value: &Value, depth: usize) -> Value {
    if depth > MAX_SCRUB_DEPTH {
        return Value::String("[MAX_JSON_DEPTH_EXCEEDED]".to_owned());
    }
    match value {
        Value::String(s) => Value::String(scrub_cow(s).into_owned()),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| scrub_json_value_at(item, depth.saturating_add(1)))
                .collect(),
        ),
        Value::Object(map) => {
            if map.get("role").and_then(Value::as_str) == Some("system")
                || map.get("type").and_then(Value::as_str) == Some("image")
            {
                return value.clone();
            }
            if map.get("type").and_then(Value::as_str) == Some("message")
                && map
                    .get("message")
                    .and_then(|m| m.get("role"))
                    .and_then(Value::as_str)
                    == Some("system")
            {
                return value.clone();
            }
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if UNTOUCHED_KEYS.contains(&k.as_str()) || is_signature_key(k) {
                    out.insert(k.clone(), v.clone());
                } else {
                    out.insert(k.clone(), scrub_json_value_at(v, depth.saturating_add(1)));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Recursively scrub string fields inside a JSON value without mutating non-secret structure,
/// honoring `codec-redact.ts` exemptions (`role == "system"`, `type == "image"`, `UNTOUCHED_KEYS`,
/// and `*Signature` keys).
#[must_use]
pub fn scrub_json_value(value: &Value) -> Value {
    scrub_json_value_at(value, 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_clean_string_is_returned_borrowed_and_unchanged() {
        let text = "just text, sk-short and ghp_tooshort";
        assert!(matches!(scrub_cow(text), Cow::Borrowed(_)));
        assert_eq!(scrub_secrets(text), text);
    }

    #[test]
    fn every_pattern_that_matches_is_replaced_and_the_bearer_prefix_is_kept() {
        let input = format!(
            "a sk-ant-{k} b ghp_{n} c Authorization: Bearer {k}.{k} d AKIA{a}",
            k = "A1b2C3d4E5f6G7h8",
            n = "a".repeat(20),
            a = "B".repeat(16)
        );
        assert_eq!(
            scrub_secrets(&input),
            "a [REDACTED] b [REDACTED] c Authorization: Bearer [REDACTED] d [REDACTED]"
        );
    }

    #[test]
    fn json_strings_are_scrubbed_and_system_messages_are_left_alone() {
        let key = format!("sk-{}", "x".repeat(24));
        let value = json!({
            "a": [key.clone(), "clean"],
            "b": { "role": "system", "content": key.clone() },
        });
        let scrubbed = scrub_json_value(&value);
        assert_eq!(scrubbed["a"], json!(["[REDACTED]", "clean"]));
        assert_eq!(scrubbed["b"]["content"], json!(key));
    }
}
