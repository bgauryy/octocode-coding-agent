//! Activities: current-branch metadata and live notifications, `ApplicationActivities`
//! (`packages/coding-agent/src/core/application/service/activities.ts`, `activity-data.ts`). Keys are inserted in the
//! order the TypeScript builds them.

use crate::assets::AssetError;
use crate::normalize::{Assets, Unported, str_at};
use crate::summary::compaction_summary_text;
use crate::text::utf16_prefix;
use octocode_core_session::js_json::{to_js_json, utf16_len};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// Longest activity text sent inline; longer text goes behind a `full` asset and the text keeps its start.
const ACTIVITY_TEXT_CHARS: usize = 4000;
const WINDOW_ACTIVITIES: usize = 50;
const WINDOW_BYTES: usize = 32_768;

/// What an event or entry says as an activity (`ActivityData`).
pub struct ActivityData {
    pub kind: String,
    pub text: String,
    pub data: Option<Value>,
    pub failed: bool,
}

fn data(kind: &str, text: impl Into<String>, data: Option<Value>) -> ActivityData {
    ActivityData {
        kind: kind.to_owned(),
        text: text.into(),
        data,
        failed: false,
    }
}

/// `pick`: the listed members of `value` that it has.
fn pick(value: &Value, keys: &[&str]) -> Value {
    let mut picked = Map::new();
    for key in keys {
        if let Some(member) = value.get(*key) {
            picked.insert((*key).to_owned(), member.clone());
        }
    }
    Value::Object(picked)
}

/// `usage`: the token counts of a usage record, with its cost.
fn usage(value: &Value) -> Option<Value> {
    if value.is_null() {
        return None;
    }
    let mut shown = pick(
        value,
        &["input", "output", "cacheRead", "cacheWrite", "totalTokens"],
    );
    if let Some(cost) = value.get("cost").filter(|cost| !cost.is_null()) {
        shown["cost"] = pick(
            cost,
            &["input", "output", "cacheRead", "cacheWrite", "total"],
        );
    }
    Some(shown)
}

/// `summary`: a summary entry's public fields.
fn summary(value: &Value) -> Map<String, Value> {
    let mut shown = pick(
        value,
        &[
            "summary",
            "firstKeptEntryId",
            "fromId",
            "tokensBefore",
            "estimatedTokensAfter",
            "fromHook",
        ],
    )
    .as_object()
    .cloned()
    .unwrap_or_default();
    if let Some(usage) = value.get("usage").and_then(usage) {
        shown.insert("usage".to_owned(), usage);
    }
    if value
        .get("details")
        .is_some_and(|details| !details.is_null())
    {
        shown.insert("privateDetailsStored".to_owned(), json!(true));
    }
    shown
}

/// `compaction`: a compaction's data with its summary as a person reads it, not as written for the model.
pub fn compaction(value: &Value) -> Value {
    let mut shown = summary(value);
    let details = value.get("details").cloned().unwrap_or(Value::Null);
    let after = value
        .get("estimatedTokensAfter")
        .filter(|v| !v.is_null())
        .or_else(|| details.get("estimatedTokensAfter"));
    if let Some(after) = after.filter(|after| after.is_number()) {
        shown.insert("estimatedTokensAfter".to_owned(), after.clone());
    }
    if let Some(lifted) = details
        .get("lifted")
        .and_then(Value::as_array)
        .filter(|l| !l.is_empty())
    {
        shown.insert("liftedCount".to_owned(), json!(lifted.len()));
    }
    if let Some(text) = str_at(value, "summary") {
        let tokens = value
            .get("tokensBefore")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        shown.insert(
            "summary".to_owned(),
            json!(compaction_summary_text(text, tokens)),
        );
    }
    Value::Object(shown)
}

/// `formatDuration`: `45s`, `2m14s`, `15m`, `1h03m`, `2h`.
fn format_duration(ms: f64) -> String {
    let safe = if ms.is_finite() { ms.max(0.0) } else { 0.0 };
    let seconds = (safe / 1000.0).round() as u64;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    let pad = |value: u64, unit: &str| {
        if value == 0 {
            String::new()
        } else {
            format!("{value:02}{unit}")
        }
    };
    if minutes < 60 {
        format!("{minutes}m{}", pad(seconds % 60, "s"))
    } else {
        format!("{}h{}", minutes / 60, pad(minutes % 60, "m"))
    }
}

fn has_text(note: &Value) -> Option<&str> {
    str_at(note, "text").filter(|text| !text.trim().is_empty())
}

/// `Date.parse` of an ISO 8601 date-time with a `Z` or numeric offset; 0 for anything else (JS reads a date-time
/// without an offset as local time, which a saved entry never has).
pub(crate) fn parse_iso_ms(text: &str) -> u64 {
    fn number(text: &str, from: usize, len: usize) -> Option<i64> {
        let part = text.get(from..from + len)?;
        part.bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| part.parse().ok())?
    }
    let parse = || -> Option<i64> {
        let (year, month, day) = (
            number(text, 0, 4)?,
            number(text, 5, 2)?,
            number(text, 8, 2)?,
        );
        let bytes = text.as_bytes();
        if bytes.get(4) != Some(&b'-')
            || bytes.get(7) != Some(&b'-')
            || bytes.get(10) != Some(&b'T')
        {
            return None;
        }
        let (hour, minute, second) = (
            number(text, 11, 2)?,
            number(text, 14, 2)?,
            number(text, 17, 2)?,
        );
        if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
            return None;
        }
        let mut at = 19;
        let mut millis = 0;
        if bytes.get(at) == Some(&b'.') {
            let digits = text[at + 1..]
                .bytes()
                .take_while(u8::is_ascii_digit)
                .count();
            if digits == 0 {
                return None;
            }
            let fraction = format!("{:0<3}", &text[at + 1..at + 1 + digits.min(3)]);
            millis = fraction.parse::<i64>().ok()?;
            at += 1 + digits;
        }
        let offset = match &text[at..] {
            "Z" => 0,
            rest if rest.len() == 6 && matches!(rest.as_bytes()[0], b'+' | b'-') => {
                let sign = if rest.starts_with('-') { -1 } else { 1 };
                if rest.as_bytes()[3] != b':' {
                    return None;
                }
                sign * (number(rest, 1, 2)? * 60 + number(rest, 4, 2)?)
            }
            _ => return None,
        };
        if !(1..=12).contains(&month)
            || !(1..=31).contains(&day)
            || hour > 24
            || minute > 59
            || second > 59
        {
            return None;
        }
        // Days from 1970-01-01 (civil from days).
        let y = if month <= 2 { year - 1 } else { year };
        let era = y.div_euclid(400);
        let yoe = y - era * 400;
        let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146_097 + doe - 719_468;
        Some(((days * 24 + hour) * 60 + minute - offset) * 60_000 + second * 1000 + millis)
    };
    parse().and_then(|ms| u64::try_from(ms).ok()).unwrap_or(0)
}

/// `entryActivity`: the declared display fields of a session entry, and nothing private.
fn entry_data(entry: &Value) -> Option<ActivityData> {
    let kind = str_at(entry, "type")?;
    let activity = match kind {
        "usage" => {
            let mut shown = pick(
                entry,
                &["kind", "cacheRequestedAt", "provider", "model", "note"],
            );
            if let Some(usage) = entry.get("usage").and_then(usage) {
                shown["usage"] = usage;
            }
            let note = str_at(entry, "note").filter(|note| !note.is_empty());
            data(
                "usage",
                format!(
                    "{} usage{}",
                    plain(entry.get("kind").unwrap_or(&Value::Null)),
                    note.map_or_else(String::new, |note| format!(": {note}"))
                ),
                Some(shown),
            )
        }
        "thinking_level_change" => data(
            kind,
            format!("Thinking level: {}", plain(&entry["thinkingLevel"])),
            Some(json!({ "level": entry.get("thinkingLevel").cloned().unwrap_or(Value::Null) })),
        ),
        "model_change" => data(
            kind,
            format!(
                "Model: {}/{}",
                plain(&entry["provider"]),
                plain(&entry["modelId"])
            ),
            Some(pick(entry, &["provider", "modelId"])),
        ),
        "session_info" => {
            let name = str_at(entry, "name").filter(|name| !name.is_empty());
            data(
                kind,
                name.map_or_else(
                    || "Session name cleared".to_owned(),
                    |name| format!("Session: {name}"),
                ),
                Some(pick(entry, &["name"])),
            )
        }
        "label" => {
            let label = str_at(entry, "label").filter(|label| !label.is_empty());
            data(
                kind,
                label.map_or_else(
                    || "Label removed".to_owned(),
                    |label| format!("Label: {label}"),
                ),
                Some(pick(entry, &["targetId", "label"])),
            )
        }
        "context_edit" => {
            let omitted = entry.get("replacement") == Some(&Value::Null);
            data(
                kind,
                if omitted {
                    "Context entry omitted"
                } else {
                    "Context entry replaced"
                },
                Some(json!({
                    "targetId": entry.get("targetId").cloned().unwrap_or(Value::Null),
                    "operation": if omitted { "omit" } else { "replace" },
                })),
            )
        }
        "custom" => return custom_entry(entry),
        "compaction" => data(kind, "Context compacted", Some(compaction(entry))),
        "branch_summary" => data(
            kind,
            "Branch summarized",
            Some(Value::Object(summary(entry))),
        ),
        _ => return None,
    };
    Some(activity)
}

fn custom_entry(entry: &Value) -> Option<ActivityData> {
    let kind = "custom";
    let custom = str_at(entry, "customType").unwrap_or("");
    if custom == "octocode-fallback" {
        return None;
    }
    let note = entry
        .get("data")
        .filter(|data| data.is_object())
        .unwrap_or(&Value::Null);
    let with = |extra: Value| {
        let mut shown = Map::new();
        shown.insert("customType".to_owned(), json!(custom));
        if let Value::Object(extra) = extra {
            shown.extend(extra);
        }
        Value::Object(shown)
    };
    match custom {
        "octocode-compaction-note"
            if matches!(
                str_at(note, "kind"),
                Some("thrash-stop" | "checkpoint-not-saved")
            ) && str_at(note, "reason").is_some() =>
        {
            let mut activity = data(
                kind,
                str_at(note, "reason").unwrap_or(""),
                Some(json!({ "customType": custom, "kind": note["kind"] })),
            );
            activity.failed = true;
            return Some(activity);
        }
        "octocode-notice-line" if has_text(note).is_some() => {
            return Some(data(
                kind,
                has_text(note).unwrap_or(""),
                Some(with(pick(note, &["kind", "model"]))),
            ));
        }
        "octocode-turn"
            if note
                .get("ms")
                .and_then(Value::as_f64)
                .is_some_and(f64::is_finite) =>
        {
            let text = str_at(note, "text")
                .filter(|text| !text.is_empty())
                .map_or_else(
                    || {
                        format!(
                            "Worked {}",
                            format_duration(note["ms"].as_f64().unwrap_or(0.0))
                        )
                    },
                    str::to_owned,
                );
            return Some(data(
                kind,
                text,
                Some(with(pick(
                    note,
                    &[
                        "ms", "waitedMs", "tools", "agents", "cost", "unpriced", "cache",
                        "dropped", "open", "state", "files", "costText",
                    ],
                ))),
            ));
        }
        "octocode-memory-pass" if has_text(note).is_some() => {
            let mut activity = data(
                kind,
                has_text(note).unwrap_or(""),
                Some(with(pick(note, &["pass", "trigger"]))),
            );
            activity.failed = note.get("error").is_some_and(Value::is_string);
            return Some(activity);
        }
        "octocode-retry-cancelled" if entry.get("data").is_some_and(Value::is_string) => {
            return Some(data(
                kind,
                "Retry cancelled",
                Some(json!({ "customType": custom, "targetId": entry["data"] })),
            ));
        }
        _ => {}
    }
    Some(data(
        kind,
        format!("Feature state: {custom}"),
        Some(json!({ "customType": custom, "privateDataStored": entry.get("data").is_some() })),
    ))
}

/// `nativeActivity`: the activity of an engine event that has one.
pub fn native_activity(event: &Value) -> Result<Option<ActivityData>, Unported> {
    let kind = str_at(event, "type").unwrap_or("");
    let flag = |key: &str| event.get(key).is_some_and(|v| v == &Value::Bool(true));
    let activity = match kind {
        "turn_start" => data(kind, "Turn started", None),
        "turn_end" => {
            let results = event
                .get("toolResults")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut shown = Map::new();
            shown.insert(
                "role".to_owned(),
                event["message"].get("role").cloned().unwrap_or(Value::Null),
            );
            if let Some(reason) = event["message"].get("stopReason").filter(|v| !v.is_null()) {
                shown.insert("stopReason".to_owned(), reason.clone());
            }
            shown.insert("toolResultCount".to_owned(), json!(results.len()));
            shown.insert(
                "failedToolCount".to_owned(),
                json!(
                    results
                        .iter()
                        .filter(|r| r.get("isError") == Some(&Value::Bool(true)))
                        .count()
                ),
            );
            data(kind, "Turn ended", Some(Value::Object(shown)))
        }
        "agent_end" => {
            let retry = flag("willRetry");
            let count = event
                .get("messages")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let mut payload = Map::new();
            payload.insert("messageCount".to_owned(), json!(count));
            if let Some(will_retry) = event.get("willRetry") {
                payload.insert("willRetry".to_owned(), will_retry.clone());
            }
            data(
                kind,
                if retry {
                    "Agent attempt ended; retry pending"
                } else {
                    "Agent attempt ended"
                },
                Some(Value::Object(payload)),
            )
        }
        "session_info_changed" => {
            let name = str_at(event, "name").filter(|name| !name.is_empty());
            data(
                kind,
                name.map_or_else(
                    || "Session name cleared".to_owned(),
                    |name| format!("Session: {name}"),
                ),
                Some(pick(event, &["name"])),
            )
        }
        "thinking_level_changed" => {
            let level = str_at(event, "level").unwrap_or("");
            data(
                kind,
                format!("Thinking level: {level}"),
                Some(json!({ "level": level })),
            )
        }
        "compaction_start" => data(
            kind,
            "Compaction started",
            Some(json!({ "reason": event.get("reason").cloned().unwrap_or(Value::Null) })),
        ),
        "compaction_end" => {
            let aborted = flag("aborted");
            let error = str_at(event, "errorMessage").filter(|text| !text.is_empty());
            let text = if aborted {
                if str_at(event, "reason") == Some("manual") {
                    "Compaction cancelled".to_owned()
                } else {
                    "Auto-compaction cancelled".to_owned()
                }
            } else {
                error.map_or_else(|| "Compaction finished".to_owned(), str::to_owned)
            };
            let mut shown = pick(event, &["reason", "aborted", "willRetry", "errorMessage"]);
            if let Some(result) = event.get("result").filter(|result| !result.is_null()) {
                shown["result"] = compaction(result);
            }
            let mut activity = data(kind, text, Some(shown));
            activity.failed = !aborted && error.is_some();
            activity
        }
        "auto_retry_start" | "summarization_retry_scheduled" => {
            let attempt = event.get("attempt").cloned().unwrap_or(Value::Null);
            let text = if event.get("offlineSince").is_none_or(Value::is_null) {
                format!(
                    "Retry {}/{} scheduled",
                    plain(&attempt),
                    plain(&event["maxAttempts"])
                )
            } else {
                format!("Offline: retry {} scheduled", plain(&attempt))
            };
            data(
                kind,
                text,
                Some(pick(
                    event,
                    &[
                        "attempt",
                        "maxAttempts",
                        "delayMs",
                        "errorMessage",
                        "offlineSince",
                    ],
                )),
            )
        }
        "auto_retry_end" => {
            let cancelled = flag("cancelled") || flag("cancelledBeforeRetry");
            let success = flag("success");
            let failed = !cancelled && !success;
            let text = if cancelled {
                "Retry cancelled".to_owned()
            } else if success {
                "Retry succeeded".to_owned()
            } else {
                let error = str_at(event, "finalError")
                    .filter(|text| !text.is_empty())
                    .unwrap_or("Unknown error");
                let attempt = &event["attempt"];
                let unit = if attempt.as_f64() == Some(1.0) {
                    "attempt"
                } else {
                    "attempts"
                };
                format!("Retry failed after {} {unit}: {error}", plain(attempt))
            };
            let mut activity = data(
                kind,
                text,
                Some(pick(
                    event,
                    &[
                        "success",
                        "attempt",
                        "finalError",
                        "offlineMs",
                        "cancelled",
                        "cancelledBeforeRetry",
                    ],
                )),
            );
            activity.failed = failed;
            activity
        }
        "summarization_retry_attempt_start" => data(
            kind,
            "Summary retry started",
            Some(pick(event, &["source", "reason"])),
        ),
        "summarization_retry_finished" => data(kind, "Summary retry finished", None),
        _ => return Ok(None),
    };
    Ok(Some(activity))
}

/// A number or string as a JS template literal writes it.
fn plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "undefined".to_owned(),
        other => other.to_string(),
    }
}

/// A user command that runs now (`Shell`).
struct Shell {
    command: String,
    exclude_from_context: bool,
}

/// Whether `text` has more than `limit` UTF-16 units, checked in `O(limit)` time.
fn utf16_exceeds(text: &str, limit: usize) -> bool {
    if text.len() <= limit {
        return false;
    }
    if text.len() > limit.saturating_mul(4) {
        return true;
    }
    let mut count = 0_usize;
    for ch in text.chars() {
        count += ch.len_utf16();
        if count > limit {
            return true;
        }
    }
    false
}

/// `text` cut to its start (or, with `tail`, its end) so that its JSON form fits `max` characters.
fn bounded_json(text: &str, max: usize, tail: bool) -> String {
    let mut kept = Vec::with_capacity(max.min(text.len()));
    if tail {
        for ch in text.chars().rev() {
            if kept.len() >= max {
                break;
            }
            let mut buf = [0u16; 2];
            for &unit in ch.encode_utf16(&mut buf).iter().rev() {
                if kept.len() == max {
                    break;
                }
                kept.push(unit);
            }
        }
        kept.reverse();
    } else {
        kept.extend(text.encode_utf16().take(max));
    }
    let mut slice: &[u16] = &kept;
    let json_len =
        |units: &[u16]| utf16_len(&to_js_json(&Value::String(String::from_utf16_lossy(units))));
    while !slice.is_empty() && json_len(slice) > max {
        let cut = slice.len().div_ceil(2);
        if tail {
            slice = &slice[cut..];
        } else {
            slice = &slice[..slice.len() - cut];
        }
    }
    String::from_utf16_lossy(slice)
}

const SHELL_COMMAND_JSON: usize = 1200;
const SHELL_TAIL_JSON: usize = 2000;

fn shell_data(shell: &Shell, output: &str) -> Value {
    let mut data = Map::new();
    data.insert(
        "command".to_owned(),
        json!(bounded_json(&shell.command, SHELL_COMMAND_JSON, false)),
    );
    if shell.exclude_from_context {
        data.insert("excludeFromContext".to_owned(), json!(true));
    }
    if utf16_exceeds(output, ACTIVITY_TEXT_CHARS) {
        data.insert(
            "tail".to_owned(),
            json!(bounded_json(output, SHELL_TAIL_JSON, true)),
        );
    }
    Value::Object(data)
}

/// Activities in the order they were first seen.
pub struct Activities {
    order: Vec<String>,
    values: HashMap<String, Value>,
    shell_id: String,
    shells: HashMap<String, Shell>,
    /// When each notice (level and text) was last sent, so a repeat within `NOTICE_REPEAT_MS` is not.
    noticed: HashMap<String, u64>,
}

/// An identical notice is sent at most once in this long (`APPLICATION_NOTICE_REPEAT_MS`).
const NOTICE_REPEAT_MS: u64 = 10_000;

/// A history page's size: 50 by default, 1 to 100.
pub(crate) fn page_limit(limit: Option<u64>) -> usize {
    usize::try_from(limit.unwrap_or(50).clamp(1, 100)).unwrap_or(50)
}

impl Default for Activities {
    fn default() -> Self {
        Self {
            order: Vec::new(),
            values: HashMap::new(),
            shell_id: uuid::Uuid::new_v4().to_string(),
            shells: HashMap::new(),
            noticed: HashMap::new(),
        }
    }
}

impl Activities {
    fn set(&mut self, activity: Value) {
        let id = str_at(&activity, "id").unwrap_or("").to_owned();
        if self.values.insert(id.clone(), activity).is_none() {
            self.order.push(id);
        }
    }

    /// `put`: the activity `input` says, under `identity`'s id, time and source.
    fn put(
        &mut self,
        input: &ActivityData,
        identity: Vec<(&str, Value)>,
        slot: Option<&str>,
        assets: &mut dyn Assets,
    ) -> Result<Value, AssetError> {
        let mut activity = Map::new();
        for (key, value) in identity {
            activity.insert(key.to_owned(), value);
        }
        activity.insert("kind".to_owned(), json!(input.kind));
        activity.insert(
            "text".to_owned(),
            json!(utf16_prefix(&input.text, ACTIVITY_TEXT_CHARS)),
        );
        if input.failed {
            activity.insert("outcome".to_owned(), json!("failed"));
        }
        if let Some(shown) = &input.data {
            let text = to_js_json(shown);
            if utf16_exceeds(&text, ACTIVITY_TEXT_CHARS) {
                let full = assets.put(&text, "application/json", "utf8", None, slot)?;
                activity.insert("full".to_owned(), full);
            } else {
                activity.insert("data".to_owned(), shown.clone());
            }
        }
        if utf16_exceeds(&input.text, ACTIVITY_TEXT_CHARS) {
            let has_full = activity.contains_key("full");
            let text = assets.put(
                &input.text,
                "text/plain",
                "utf8",
                None,
                if has_full { None } else { slot },
            )?;
            activity.insert(if has_full { "fullText" } else { "full" }.to_owned(), text);
        }
        let activity = Value::Object(activity);
        self.set(activity.clone());
        Ok(activity)
    }

    /// `entry`: the activity a session entry makes.
    pub(crate) fn entry(
        &mut self,
        entry: &Value,
        assets: &mut dyn Assets,
    ) -> Result<Option<Value>, Unported> {
        let Some(activity) = entry_data(entry) else {
            return Ok(None);
        };
        let id = str_at(entry, "id").unwrap_or("");
        let identity = vec![
            ("id", json!(format!("entry:{id}"))),
            ("entryId", entry.get("id").cloned().unwrap_or(Value::Null)),
            (
                "at",
                json!(parse_iso_ms(str_at(entry, "timestamp").unwrap_or(""))),
            ),
            ("source", json!("session")),
        ];
        Ok(Some(self.put(&activity, identity, None, assets)?))
    }

    /// `project`: the activity an engine event makes, when it makes one.
    pub fn project(
        &mut self,
        event: &Value,
        now: u64,
        assets: &mut dyn Assets,
    ) -> Result<Option<Value>, Unported> {
        let kind = str_at(event, "type").unwrap_or("");
        if kind == "message_end" && str_at(&event["message"], "role") == Some("bashExecution") {
            self.shell_id = uuid::Uuid::new_v4().to_string();
        }
        match kind {
            "entry_appended" => return self.entry(&event["entry"], assets),
            "bash_execution_update" => return Ok(Some(self.shell_update(event, now, assets)?)),
            _ => {}
        }
        let Some(activity) = native_activity(event)? else {
            return Ok(None);
        };
        let identity = vec![
            ("id", json!(format!("activity:{}", uuid::Uuid::new_v4()))),
            ("at", json!(now)),
            ("source", json!("live")),
        ];
        Ok(Some(self.put(&activity, identity, None, assets)?))
    }

    fn shell_update(
        &mut self,
        event: &Value,
        now: u64,
        assets: &mut dyn Assets,
    ) -> Result<Value, AssetError> {
        let given = str_at(event, "id");
        let id = format!("bash:{}", given.unwrap_or(&self.shell_id));
        let delta = str_at(event, "delta").unwrap_or("");
        let shell = given.and_then(|given| self.shells.get(given));
        let previous = self.values.get(&id).cloned();
        let previous_full = previous.as_ref().and_then(|p| p.get("full")).cloned();
        if let (Some(previous), Some(_)) = (&previous, &previous_full)
            && let Some(appended) = assets.append(&id, delta)?
        {
            let mut activity = previous.as_object().cloned().unwrap_or_default();
            activity.insert("full".to_owned(), appended.clone());
            if let Some(shell) = shell {
                let asset_id = appended["id"].as_str().unwrap_or("");
                let data = if let Some(output) = assets.text_ref(asset_id) {
                    shell_data(shell, output)
                } else if let Some(output) = assets.text(asset_id) {
                    shell_data(shell, &output)
                } else {
                    shell_data(shell, "")
                };
                activity.insert("data".to_owned(), data);
            }
            let activity = Value::Object(activity);
            self.set(activity.clone());
            return Ok(activity);
        }
        let before = match &previous_full {
            Some(full) => assets
                .text(full["id"].as_str().unwrap_or(""))
                .unwrap_or_default(),
            None => previous
                .as_ref()
                .and_then(|p| str_at(p, "text"))
                .unwrap_or("")
                .to_owned(),
        };
        let text = format!("{before}{delta}");
        let input = ActivityData {
            kind: "bash_execution_update".to_owned(),
            data: shell.map(|shell| shell_data(shell, &text)),
            text,
            failed: false,
        };
        let at = previous
            .as_ref()
            .and_then(|p| p.get("at"))
            .cloned()
            .unwrap_or(json!(now));
        let identity = vec![("id", json!(id)), ("at", at), ("source", json!("live"))];
        self.put(&input, identity, Some(&id), assets)
    }

    /// A notice the session's UI showed, as a live activity (`topic`: what a client that treats it apart keys on);
    /// nothing when the same notice was sent just before.
    pub fn notice(
        &mut self,
        text: &str,
        level: &str,
        topic: Option<&str>,
        now: u64,
        assets: &mut dyn Assets,
    ) -> Result<Option<Value>, AssetError> {
        let key = format!("{level}\n{}\n{text}", topic.unwrap_or(""));
        if self
            .noticed
            .get(&key)
            .is_some_and(|last| now.saturating_sub(*last) < NOTICE_REPEAT_MS)
        {
            return Ok(None);
        }
        self.noticed
            .retain(|_, at| now.saturating_sub(*at) < NOTICE_REPEAT_MS);
        self.noticed.insert(key, now);
        let input = ActivityData {
            kind: "notice".to_owned(),
            text: text.to_owned(),
            data: Some(match topic {
                Some(topic) => json!({ "level": level, "topic": topic }),
                None => json!({ "level": level }),
            }),
            failed: level == "error",
        };
        let identity = vec![
            ("id", json!(format!("notice:{}", uuid::Uuid::new_v4()))),
            ("at", json!(now)),
            ("source", json!("live")),
        ];
        self.put(&input, identity, None, assets).map(Some)
    }

    /// The one live activity that says the warnings list moved to `revision`; each call replaces the last.
    pub fn warnings_changed(
        &mut self,
        revision: u64,
        now: u64,
        assets: &mut dyn Assets,
    ) -> Result<Value, AssetError> {
        let input = ActivityData {
            kind: "warnings".to_owned(),
            text: "Warnings changed".to_owned(),
            data: Some(json!({ "revision": revision })),
            failed: false,
        };
        let identity = vec![
            ("id", json!("warnings")),
            ("at", json!(now)),
            ("source", json!("live")),
        ];
        self.put(&input, identity, None, assets)
    }

    /// Forgets every activity and notice.
    pub fn clear(&mut self) {
        self.order.clear();
        self.values.clear();
        self.noticed.clear();
    }

    /// A user command starts under execution id `id`.
    pub fn shell_started(&mut self, id: &str, command: &str, exclude_from_context: bool) {
        self.shells.insert(
            id.to_owned(),
            Shell {
                command: command.to_owned(),
                exclude_from_context,
            },
        );
    }

    /// User command `id` ended, with its exit code and whether it was cancelled when it produced a result.
    pub fn shell_ended(&mut self, id: &str, result: Option<(Option<i64>, bool)>) -> Option<Value> {
        let known = self.shells.remove(id).is_some();
        let key = format!("bash:{id}");
        let previous = self.values.get(&key)?.clone();
        let mut data = previous.get("data").and_then(Value::as_object).cloned()?;
        if !known {
            return None;
        }
        data.insert("ended".to_owned(), json!(true));
        if let Some((Some(code), _)) = result {
            data.insert("exitCode".to_owned(), json!(code));
        }
        if result.is_some_and(|(_, cancelled)| cancelled) {
            data.insert("cancelled".to_owned(), json!(true));
        }
        let mut activity = previous.as_object().cloned()?;
        activity.insert("data".to_owned(), Value::Object(data));
        let activity = Value::Object(activity);
        self.set(activity.clone());
        Some(activity)
    }

    /// `history`: the page of activities before `before` (newest last), as `ApplicationActivities.history` pages.
    pub fn history(&self, before: Option<&str>, limit: Option<u64>) -> Result<Value, String> {
        let all: Vec<&Value> = self
            .order
            .iter()
            .filter_map(|id| self.values.get(id))
            .collect();
        let end = match before {
            None => all.len(),
            Some(id) => all
                .iter()
                .position(|item| item["id"] == id)
                .ok_or_else(|| "Activity cursor is not in this session".to_owned())?,
        };
        let page = &all[end.saturating_sub(page_limit(limit))..end];
        let mut result = Map::new();
        result.insert("activities".to_owned(), json!(page));
        if let Some(first) = page.first() {
            result.insert("activityBefore".to_owned(), first["id"].clone());
        }
        result.insert("hasMoreActivities".to_owned(), json!(end > page.len()));
        Ok(Value::Object(result))
    }

    /// `window`: the activities a snapshot carries, with whether older ones exist.
    pub fn window(&self) -> (Vec<Value>, bool) {
        let all: Vec<&Value> = self
            .order
            .iter()
            .filter_map(|id| self.values.get(id))
            .collect();
        let skip = all.len().saturating_sub(WINDOW_ACTIVITIES);
        let mut shown: Vec<Value> = all[skip..].iter().map(|v| (*v).clone()).collect();
        while shown.len() > 1 && utf16_len(&to_js_json(&Value::Array(shown.clone()))) > WINDOW_BYTES
        {
            shown.remove(0);
        }
        let more = all.len() > shown.len();
        (shown, more)
    }
}

#[cfg(test)]
mod tests {
    use super::{bounded_json, native_activity, parse_iso_ms};
    use octocode_core_session::js_json::{to_js_json, utf16_len};
    use serde_json::{Value, json};

    /// Values `Date.parse` gives in Node.
    #[test]
    fn an_entry_time_reads_as_date_parse_reads_it() {
        for (text, ms) in [
            ("2026-12-05T10:00:01.250Z", 1_796_464_801_250),
            ("2024-02-29T23:59:59Z", 1_709_251_199_000),
            ("1970-01-01T00:00:00.000Z", 0),
            ("2026-12-05T10:00:01.5+02:00", 1_796_457_601_500),
            ("2026-12-05T10:00:01-05:30", 1_796_484_601_000),
            ("not a date", 0),
            ("2026-13-05T10:00:01Z", 0),
        ] {
            assert_eq!(parse_iso_ms(text), ms, "{text}");
        }
    }

    #[test]
    fn auto_retry_end_pluralizes_attempt_and_treats_cancelled_as_non_failure() {
        let in_flight_cancel = native_activity(&json!({
            "type": "auto_retry_end",
            "success": false,
            "attempt": 1,
            "finalError": "Retry cancelled",
            "cancelled": true,
        }))
        .unwrap()
        .unwrap();
        assert!(!in_flight_cancel.failed);
        assert_eq!(in_flight_cancel.text, "Retry cancelled");
        assert_eq!(in_flight_cancel.data.unwrap()["cancelled"], json!(true));

        let single_failure = native_activity(&json!({
            "type": "auto_retry_end",
            "success": false,
            "attempt": 1,
            "finalError": "503 Service Unavailable",
        }))
        .unwrap()
        .unwrap();
        assert!(single_failure.failed);
        assert_eq!(
            single_failure.text,
            "Retry failed after 1 attempt: 503 Service Unavailable"
        );
    }

    fn reference_bounded_json(text: &str, max: usize, tail: bool) -> String {
        let mut kept: Vec<u16> = text.encode_utf16().collect();
        if tail {
            let from = kept.len().saturating_sub(max);
            kept = kept[from..].to_vec();
        } else {
            kept.truncate(max);
        }
        let json_len =
            |units: &[u16]| utf16_len(&Value::String(String::from_utf16_lossy(units)).to_string());
        while !kept.is_empty() && json_len(&kept) > max {
            let cut = kept.len().div_ceil(2);
            if tail {
                kept = kept[cut..].to_vec();
            } else {
                kept.truncate(kept.len() - cut);
            }
        }
        String::from_utf16_lossy(&kept)
    }

    #[test]
    fn bounded_json_matches_reference_at_head_tail_and_surrogate_boundaries() {
        let cases = [
            "",
            "plain ascii output",
            "ab😀cd😀ef",
            "😀ab😀",
            "line1\nline2\t\"quoted\"\x00\x1f😀tail",
        ];
        for sample in cases {
            for max in [0, 1, 2, 3, 4, 5, 6, 10, 20, 100] {
                for tail in [false, true] {
                    let got = bounded_json(sample, max, tail);
                    let expected = reference_bounded_json(sample, max, tail);
                    assert_eq!(got, expected, "sample={sample:?} max={max} tail={tail}");
                    if max >= 2 {
                        assert!(utf16_len(&to_js_json(&Value::String(got))) <= max);
                    }
                }
            }
        }
    }
}
