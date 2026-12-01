//! Secret redaction (`codec-redact.ts` parity) for tool outputs and session transcripts.

use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

static SECRET_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let raw = [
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
    raw.into_iter()
        .filter_map(|pat| Regex::new(pat).ok())
        .collect()
});

/// Scrub API keys, OAuth tokens, and bearer credentials from arbitrary text.
#[must_use]
pub fn scrub_secrets(input: &str) -> String {
    let mut current = input.to_owned();
    for (idx, regex) in SECRET_PATTERNS.iter().enumerate() {
        if regex.is_match(&current) {
            current = if idx == 8 {
                regex.replace_all(&current, "${1}[REDACTED]").into_owned()
            } else {
                regex.replace_all(&current, "[REDACTED]").into_owned()
            };
        }
    }
    current
}

/// Recursively scrub string fields inside a JSON value without mutating non-secret structure.
#[must_use]
pub fn scrub_json_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(scrub_secrets(s)),
        Value::Array(items) => Value::Array(items.iter().map(scrub_json_value).collect()),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), scrub_json_value(v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}
