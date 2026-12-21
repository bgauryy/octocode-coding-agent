//! Credential removal for session lines, matching `redactEntry` / `redactSecrets` of the TypeScript writer: every
//! string of an entry has credential-looking spans and the credential values this process registered replaced by
//! `[redacted]`. Patterns follow JavaScript semantics (ASCII `\b`, `\d`, `\w`; JavaScript's `\s`).

use fancy_regex::{NoExpand, Regex, RegexBuilder};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

const REPLACEMENT: &str = "[redacted]";
/// Nesting below which redaction no longer recurses (the TypeScript writer would overflow its stack long before).
const MAX_REDACT_DEPTH: usize = 4096;
const BACKTRACK_LIMIT: usize = 5_000_000;

const UNTOUCHED_KEYS: &[&str] = &["requestTrace", "systemMessage", "systemBase", "$ref"];

/// JavaScript's `\s` as characters of a class.
pub(crate) const WS: &str = r"\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
/// JavaScript's `\b`: ASCII word boundary.
pub(crate) const WB: &str =
    r"(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))";

struct Pattern {
    regex: Regex,
    requires_digit: bool,
    /// A cheap necessary condition: text that fails it holds no match, so the regex does not run.
    gate: fn(&str) -> bool,
}

fn has_any(text: &str, anchors: &[&str]) -> bool {
    anchors.iter().any(|anchor| text.contains(anchor))
}

/// Whether `text` holds a credential word an assignment starts with, in any letter case.
fn has_assignment_word(text: &str) -> bool {
    if !text.contains([':', '=']) {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    has_any(&lower, &["password", "passwd", "secret", "api", "token"])
}

pub(crate) fn compile(pattern: &str) -> Regex {
    RegexBuilder::new(pattern)
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .unwrap_or_else(|error| unreachable!("secret pattern {pattern} is invalid: {error}"))
}

static PATTERNS: LazyLock<Vec<Pattern>> = LazyLock::new(|| {
    let assignment = r#"(?<![A-Za-z0-9])(?:password|passwd|secret(?:[_-](?:access[_-])?key)?|api[_-]?key|token)["']?"#;
    let plain = |pattern: String, gate: fn(&str) -> bool| Pattern {
        regex: compile(&pattern),
        requires_digit: false,
        gate,
    };
    vec![
        plain(
            r"-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)".to_owned(),
            |text| text.contains("-----BEGIN "),
        ),
        plain(format!("{WB}(?:AKIA|ASIA)[0-9A-Z]{{16}}{WB}"), |text| {
            has_any(text, &["AKIA", "ASIA"])
        }),
        plain(
            format!(
                "{WB}ghp_[A-Za-z0-9]{{30,}}|{WB}github_pat_[A-Za-z0-9_]{{30,}}|{WB}gh[ousr]_[A-Za-z0-9]{{30,}}"
            ),
            |text| {
                has_any(
                    text,
                    &["ghp_", "github_pat_", "gho_", "ghu_", "ghs_", "ghr_"],
                )
            },
        ),
        plain(
            format!("{WB}sk-(?:proj-|ant-)?[A-Za-z0-9_-]{{20,}}"),
            |text| text.contains("sk-"),
        ),
        plain(format!("{WB}xox[bpas]-[A-Za-z0-9-]{{10,}}"), |text| {
            text.contains("xox")
        }),
        plain(
            format!(r"{WB}eyJ[A-Za-z0-9_-]{{8,}}\.eyJ[A-Za-z0-9_-]{{8,}}\.[A-Za-z0-9_-]{{8,}}"),
            |text| text.contains("eyJ"),
        ),
        plain(
            format!("{WB}[sr]k_(?:live|test)_[A-Za-z0-9]{{16,}}"),
            |text| has_any(text, &["k_live_", "k_test_"]),
        ),
        plain(format!("{WB}AIza[0-9A-Za-z_-]{{35}}"), |text| {
            text.contains("AIza")
        }),
        plain(format!("{WB}npm_[A-Za-z0-9]{{36}}"), |text| {
            text.contains("npm_")
        }),
        plain(format!("{WB}glpat-[A-Za-z0-9_-]{{20,}}"), |text| {
            text.contains("glpat-")
        }),
        plain(format!("{WB}gsk_[A-Za-z0-9]{{20,}}"), |text| {
            text.contains("gsk_")
        }),
        plain(format!("{WB}hf_[A-Za-z0-9]{{20,}}"), |text| {
            text.contains("hf_")
        }),
        plain(
            format!(
                r"(?i)(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{{0,31}}://[^{WS}:@/]+:[^{WS}@/${{}}<>]{{3,}}@"
            ),
            |text| text.contains("://"),
        ),
        plain(
            format!(
                r#"(?i)(?<=[?&])(?:[A-Za-z0-9_.-]*(?:key|secret|token|password|passwd|signature|credential|authorization)|sig|auth)=[^&{WS}"'<>#]{{2,}}"#
            ),
            |text| text.contains('=') && text.contains(['?', '&']),
        ),
        Pattern {
            gate: has_assignment_word,
            regex: compile(&format!(
                r#"(?i){assignment}[{WS}]*[:=][{WS}]*['"]?(?=[^{WS}'"(){{}}<>,;$]{{0,255}}[0-9])[^{WS}'"(){{}}<>,;$]{{8,}}"#
            )),
            requires_digit: true,
        },
        plain(
            format!(r"{WB}Bearer[{WS}]+[A-Za-z0-9._~+/-]{{20,}}"),
            |text| text.contains("Bearer"),
        ),
    ]
});

struct Registered {
    values: Vec<String>,
    pattern: Option<Regex>,
}

static REGISTERED: Mutex<Registered> = Mutex::new(Registered {
    values: Vec::new(),
    pattern: None,
});

fn registered() -> MutexGuard<'static, Registered> {
    REGISTERED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Replaces the credential values `redact_secrets` removes wherever they appear, in registration order.
pub fn set_secret_values(values: Vec<String>) {
    let mut held = registered();
    if held.values == values {
        return;
    }
    held.pattern = None;
    held.values = values;
}

fn registered_pattern(held: &mut Registered) -> Option<Regex> {
    if held.values.is_empty() {
        return None;
    }
    if held.pattern.is_none() {
        let mut forms: Vec<String> = Vec::new();
        for value in &held.values {
            let json = serde_json::to_string(value).unwrap_or_default();
            for form in [value.clone(), json.trim_matches('"').to_owned()] {
                if !forms.contains(&form) {
                    forms.push(form);
                }
            }
        }
        forms.sort_by_key(|form| std::cmp::Reverse(crate::js_json::utf16_len(form)));
        let escaped: Vec<String> = forms
            .iter()
            .map(|form| fancy_regex::escape(form).into_owned())
            .collect();
        held.pattern = Some(compile(&escaped.join("|")));
    }
    held.pattern.clone()
}

/// `text` unchanged (borrowed) when `regex` finds nothing; the replaced copy otherwise.
fn replace<'a>(regex: &Regex, text: &'a str) -> Cow<'a, str> {
    // A pattern that gives up (backtrack limit) cannot say the text is clean: remove all of it.
    match regex.is_match(text) {
        Ok(false) => Cow::Borrowed(text),
        Ok(true) => Cow::Owned(regex.replace_all(text, NoExpand(REPLACEMENT)).into_owned()),
        Err(_) => Cow::Owned(REPLACEMENT.to_owned()),
    }
}

/// `text` with credential-looking spans and registered credential values replaced by `[redacted]`; borrowed when it
/// holds none, so a clean string costs no allocation.
fn redact_cow(text: &str) -> Cow<'_, str> {
    let pattern = registered_pattern(&mut registered());
    let mut out = pattern.map_or(Cow::Borrowed(text), |regex| replace(&regex, text));
    for entry in PATTERNS.iter() {
        if !(entry.gate)(&out)
            || entry.requires_digit && !out.bytes().any(|byte| byte.is_ascii_digit())
        {
            continue;
        }
        if let Cow::Owned(next) = replace(&entry.regex, &out) {
            out = Cow::Owned(next);
        }
    }
    out
}

/// `text` with credential-looking spans and registered credential values replaced by `[redacted]`,
/// borrowing `text` when it holds none.
#[must_use]
pub fn redact_secrets_cow(text: &str) -> Cow<'_, str> {
    redact_cow(text)
}

/// `text` with credential-looking spans and registered credential values replaced by `[redacted]`.
#[must_use]
pub fn redact_secrets(text: &str) -> String {
    redact_secrets_cow(text).into_owned()
}

fn is_signature_key(key: &str) -> bool {
    key.to_ascii_lowercase().ends_with("signature")
}

pub(crate) fn clone_deep_value(root: &Value) -> Value {
    enum Step<'a> {
        Visit(&'a Value),
        BuildArray(usize),
        BuildObject(Vec<&'a str>),
    }
    let mut stack = vec![Step::Visit(root)];
    let mut out: Vec<Value> = Vec::new();
    while let Some(step) = stack.pop() {
        match step {
            Step::Visit(val) => match val {
                Value::Null => out.push(Value::Null),
                Value::Bool(b) => out.push(Value::Bool(*b)),
                Value::Number(n) => out.push(Value::Number(n.clone())),
                Value::String(s) => out.push(Value::String(s.clone())),
                Value::Array(items) => {
                    stack.push(Step::BuildArray(items.len()));
                    for item in items.iter().rev() {
                        stack.push(Step::Visit(item));
                    }
                }
                Value::Object(map) => {
                    let keys: Vec<&str> = map.keys().map(String::as_str).collect();
                    stack.push(Step::BuildObject(keys));
                    for (_, item) in map.iter().rev() {
                        stack.push(Step::Visit(item));
                    }
                }
            },
            Step::BuildArray(len) => {
                let split_at = out.len().saturating_sub(len);
                let items = out.split_off(split_at);
                out.push(Value::Array(items));
            }
            Step::BuildObject(keys) => {
                let split_at = out.len().saturating_sub(keys.len());
                let vals = out.split_off(split_at);
                let mut map = Map::with_capacity(keys.len());
                for (k, v) in keys.into_iter().zip(vals) {
                    map.insert(k.to_owned(), v);
                }
                out.push(Value::Object(map));
            }
        }
    }
    out.pop().unwrap_or(Value::Null)
}

fn redact_tree(root: &Value, entry_mode: bool) -> Value {
    enum Step<'a> {
        Visit { val: &'a Value, depth: usize },
        BuildArray(usize),
        BuildObject(Vec<&'a str>),
    }
    let mut stack = Vec::new();
    let mut out: Vec<Value> = Vec::new();

    if entry_mode {
        let Some(record) = root.as_object() else {
            return clone_deep_value(root);
        };
        let keys: Vec<&str> = record.keys().map(String::as_str).collect();
        stack.push(Step::BuildObject(keys));
        for (key, item) in record.iter().rev() {
            let kept = UNTOUCHED_KEYS.contains(&key.as_str()) || is_signature_key(key);
            if kept {
                stack.push(Step::Visit {
                    val: item,
                    depth: usize::MAX,
                });
            } else {
                stack.push(Step::Visit {
                    val: item,
                    depth: 1,
                });
            }
        }
    } else {
        stack.push(Step::Visit {
            val: root,
            depth: 0,
        });
    }

    while let Some(step) = stack.pop() {
        match step {
            Step::Visit { val, depth } => {
                if entry_mode && depth >= MAX_REDACT_DEPTH {
                    out.push(clone_deep_value(val));
                    continue;
                }
                match val {
                    Value::String(text) => {
                        out.push(Value::String(redact_secrets_cow(text).into_owned()));
                    }
                    Value::Array(items) => {
                        stack.push(Step::BuildArray(items.len()));
                        let next_depth = depth.saturating_add(1);
                        for item in items.iter().rev() {
                            stack.push(Step::Visit {
                                val: item,
                                depth: next_depth,
                            });
                        }
                    }
                    Value::Object(map) => {
                        if entry_mode && map.get("type").and_then(Value::as_str) == Some("image") {
                            out.push(clone_deep_value(val));
                            continue;
                        }
                        let keys: Vec<&str> = map.keys().map(String::as_str).collect();
                        stack.push(Step::BuildObject(keys));
                        let next_depth = depth.saturating_add(1);
                        for (key, item) in map.iter().rev() {
                            let kept = entry_mode
                                && (UNTOUCHED_KEYS.contains(&key.as_str())
                                    || is_signature_key(key));
                            stack.push(Step::Visit {
                                val: item,
                                depth: if kept { usize::MAX } else { next_depth },
                            });
                        }
                    }
                    Value::Null => out.push(Value::Null),
                    Value::Bool(b) => out.push(Value::Bool(*b)),
                    Value::Number(n) => out.push(Value::Number(n.clone())),
                }
            }
            Step::BuildArray(len) => {
                let split_at = out.len().saturating_sub(len);
                let items = out.split_off(split_at);
                out.push(Value::Array(items));
            }
            Step::BuildObject(keys) => {
                let split_at = out.len().saturating_sub(keys.len());
                let vals = out.split_off(split_at);
                let mut map = Map::with_capacity(keys.len());
                for (k, v) in keys.into_iter().zip(vals) {
                    map.insert(k.to_owned(), v);
                }
                out.push(Value::Object(map));
            }
        }
    }
    out.pop().unwrap_or(Value::Null)
}

/// `value` with credentials removed from every string it holds, with no field or kind exempt: the policy of evidence
/// shown to a client (a snapshot, an event), as opposed to a session line (`redact_entry`).
#[must_use]
pub fn redact_all_strings(value: &Value) -> Value {
    redact_tree(value, false)
}

/// `entry` with credentials removed from its text; a system message entry is left as it is.
#[must_use]
pub fn redact_entry(entry: &Value) -> Value {
    let Some(record) = entry.as_object() else {
        return clone_deep_value(entry);
    };
    let system = record.get("type").and_then(Value::as_str) == Some("message")
        && record
            .get("message")
            .and_then(|message| message.get("role"))
            .and_then(Value::as_str)
            == Some("system");
    if system {
        return clone_deep_value(entry);
    }
    redact_tree(entry, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn removes_credentials_and_keeps_exempt_fields() {
        let entry = json!({
            "type": "message",
            "message": {"role": "user", "content": "key sk-ant-api03-abcdefghijklmnopqrstuvwx and password = hunter2hunter2"},
            "thoughtSignature": "sk-ant-api03-abcdefghijklmnopqrstuvwx",
        });
        let out = redact_entry(&entry);
        assert_eq!(out["message"]["content"], "key [redacted] and [redacted]");
        assert_eq!(out["thoughtSignature"], entry["thoughtSignature"]);
    }

    /// The table `packages/common/test/fixtures/secret-redaction.json` is recorded from the TypeScript `redactSecrets`
    /// (`packages/common/src/sanitize.ts`); this redaction must give the same text for every row.
    #[test]
    fn redacts_the_shared_credential_table_as_the_typescript_does() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../packages/common/test/fixtures/secret-redaction.json"
        ))
        .unwrap();
        assert!(rows.len() > 10);
        for row in &rows {
            let input = row["input"].as_str().unwrap();
            assert_eq!(
                redact_secrets(input),
                row["expected"].as_str().unwrap(),
                "{input}"
            );
        }
    }

    /// A client-facing value is redacted everywhere: the fields a session line keeps as written are not exempt.
    #[test]
    fn redacts_every_string_of_a_value_without_exemptions() {
        let key = format!("sk-{}", "q".repeat(24));
        let value = json!({
            "requestTrace": key,
            "thoughtSignature": key,
            "message": {"role": "system", "content": [key, {"type": "image", "data": key}]},
            "n": 1.5, "flag": true, "none": null,
        });
        let out = redact_all_strings(&value);
        assert_eq!(out["requestTrace"], "[redacted]");
        assert_eq!(out["thoughtSignature"], "[redacted]");
        assert_eq!(out["message"]["content"][0], "[redacted]");
        assert_eq!(out["message"]["content"][1]["data"], "[redacted]");
        assert_eq!(out["n"], 1.5);
        assert_eq!(out["none"], Value::Null);
        assert_eq!(redact_all_strings(&json!("fine")), "fine");
    }

    #[test]
    fn a_clean_string_borrows_and_a_secret_is_replaced() {
        let clean = "nothing to hide here, 12345";
        assert!(matches!(redact_cow(clean), Cow::Borrowed(_)));
        assert_eq!(redact_secrets(clean), clean);
        let leaked = format!("key sk-{}", "q".repeat(24));
        assert!(matches!(redact_cow(&leaked), Cow::Owned(_)));
        assert_eq!(redact_secrets(&leaked), "key [redacted]");
    }
}
