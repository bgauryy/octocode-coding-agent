//! The lifecycle facts a snapshot carries: `acceptApplicationEvent` (`application/state.ts`) and
//! `SessionStatusTracker` and the run and queue events of `service/lifecycle.ts`.

use crate::normalize::str_at;
use crate::text::utf16_prefix;
use octocode_core_session::js_json::utf16_len;
use serde_json::{Map, Value, json};

/// Host-owned interface data a snapshot reads besides the transcript.
#[derive(Default)]
pub struct RuntimeState {
    pub run_id: Option<String>,
    pub streaming: bool,
    /// `status`, `statusDetail`, `statusUntil`, `statusRetry` and `statusCompaction`, as published.
    pub status: Status,
    pub steering: Vec<Value>,
    pub follow_up: Vec<Value>,
    pub errors: Vec<Value>,
    /// The session's model, spend, quota and model list, as the host last published them.
    pub model: Option<Value>,
    pub usage: Option<Value>,
    pub quota: Option<Value>,
    pub models: Option<Value>,
    pub startup_model: Option<Value>,
    /// What the session waits for, and the phase of the running job.
    pub awaiting: Option<Value>,
    pub phase: Option<Value>,
    pub job_started_at: Option<Value>,
    /// Command receipts by command id, oldest first (`ApplicationRuntimeState.receipts`).
    pub receipts: Vec<(String, Value)>,
}

/// The session's status as last published.
#[derive(Clone, PartialEq)]
pub struct Status {
    pub status: String,
    pub detail: Option<String>,
    pub until: Option<u64>,
    pub retry: Option<Value>,
    pub compaction: Option<Value>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            status: "idle".to_owned(),
            detail: None,
            until: None,
            retry: None,
            compaction: None,
        }
    }
}

impl Status {
    /// The `session.status` event for this status.
    fn event(&self) -> Value {
        let mut event = Map::new();
        event.insert("type".to_owned(), json!("session.status"));
        event.insert("status".to_owned(), json!(self.status));
        if let Some(detail) = &self.detail {
            event.insert("detail".to_owned(), json!(detail));
        }
        if let Some(until) = self.until {
            event.insert("until".to_owned(), json!(until));
        }
        if let Some(retry) = &self.retry {
            event.insert("retry".to_owned(), retry.clone());
        }
        if let Some(compaction) = &self.compaction {
            event.insert("compaction".to_owned(), compaction.clone());
        }
        Value::Object(event)
    }
}

const ERRORS_KEPT: usize = 10;
const RECEIPT_LIMIT: usize = 1000;
const RECEIPT_KEEP: usize = 500;
/// A snapshot lists this many of the newest receipts.
const SNAPSHOT_RECEIPTS: usize = 20;
const RECEIPT_MESSAGE_CHARS: usize = 1000;

fn present(event: &Value, key: &str) -> Option<Value> {
    event.get(key).filter(|value| !value.is_null()).cloned()
}

/// Whether an event of this type changes the runtime state the host mirrors (`RuntimeState::accept`).
#[must_use]
pub fn shapes_state(event_type: &str) -> bool {
    matches!(
        event_type,
        "run.started"
            | "run.settled"
            | "session.status"
            | "queue.changed"
            | "session.model"
            | "session.usage"
            | "session.quota"
            | "session.models"
            | "session.awaiting"
            | "session.phase"
            | "command.receipt"
            | "application.error"
    )
}

impl RuntimeState {
    /// Applies the lifecycle fact `event` carries.
    pub fn accept(&mut self, event: &Value) {
        match str_at(event, "type").unwrap_or("") {
            "run.started" => {
                self.run_id = str_at(event, "runId").map(str::to_owned);
                self.streaming = true;
            }
            "run.settled" => {
                self.run_id = None;
                self.streaming = false;
            }
            "session.status" => {
                self.status = Status {
                    status: str_at(event, "status").unwrap_or("idle").to_owned(),
                    detail: str_at(event, "detail").map(str::to_owned),
                    until: event.get("until").and_then(Value::as_u64),
                    retry: event.get("retry").filter(|v| !v.is_null()).cloned(),
                    compaction: event.get("compaction").filter(|v| !v.is_null()).cloned(),
                };
            }
            "queue.changed" => {
                let list = |key: &str| {
                    event
                        .get(key)
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                };
                self.steering = list("steering");
                self.follow_up = list("followUp");
            }
            "session.model" => self.model = present(event, "model"),
            "session.usage" => self.usage = present(event, "usage"),
            "session.quota" => self.quota = present(event, "quota"),
            "session.models" => {
                self.models = present(event, "models");
                self.startup_model = present(event, "startupModel");
            }
            "session.awaiting" => self.awaiting = present(event, "awaiting"),
            "session.phase" => {
                self.phase = present(event, "phase");
                self.job_started_at = present(event, "jobStartedAt");
            }
            "command.receipt" => self.receipt(event.get("receipt")),
            "application.error" => {
                let id = event.get("id");
                self.errors.retain(|error| error.get("id") != id);
                self.errors.push(event.clone());
                let extra = self.errors.len().saturating_sub(ERRORS_KEPT);
                self.errors.drain(..extra);
            }
            _ => {}
        }
    }
}

impl RuntimeState {
    /// A command's receipt: the first one of an id takes a place (the host admits a command before it publishes the
    /// receipt), a later one replaces it in that place. At the limit the oldest settled receipts go first.
    fn receipt(&mut self, receipt: Option<&Value>) {
        let Some(receipt) = receipt.filter(|receipt| receipt.is_object()) else {
            return;
        };
        let id = str_at(receipt, "id").unwrap_or("").to_owned();
        if let Some(entry) = self.receipts.iter_mut().find(|(known, _)| *known == id) {
            entry.1 = receipt.clone();
            return;
        }
        if self.receipts.len() >= RECEIPT_LIMIT {
            let mut excess = self.receipts.len() - RECEIPT_KEEP;
            self.receipts.retain(|(_, kept)| {
                let settled = str_at(kept, "status") != Some("accepted");
                if settled && excess > 0 {
                    excess -= 1;
                    return false;
                }
                true
            });
        }
        self.receipts.push((id, receipt.clone()));
    }

    /// The newest receipts a snapshot lists, each message cut to 1000 characters.
    #[must_use]
    pub fn snapshot_receipts(&self) -> Vec<Value> {
        let skip = self.receipts.len().saturating_sub(SNAPSHOT_RECEIPTS);
        self.receipts[skip..]
            .iter()
            .map(|(_, receipt)| {
                let mut receipt = receipt.clone();
                if let Some(message) = str_at(&receipt, "message").filter(|text| !text.is_empty()) {
                    let cut = utf16_prefix(message, RECEIPT_MESSAGE_CHARS);
                    receipt["message"] = json!(cut);
                }
                receipt
            })
            .collect()
    }
}

/// `queuePreview`: the last ten queued texts, each cut to 1000 characters.
#[must_use]
pub fn queue_preview(values: &[Value]) -> Vec<Value> {
    let start = values.len().saturating_sub(10);
    values[start..]
        .iter()
        .map(|value| {
            let text = value.as_str().unwrap_or("");
            if utf16_len(text) > 1000 {
                json!(format!(
                    "{} [Queue preview shortened]",
                    utf16_prefix(text, 1000)
                ))
            } else {
                json!(text)
            }
        })
        .collect()
}

/// `lifecycleEvent`'s run events: `run.started` (with `run_id`), `run.settled` and `queue.changed`.
#[must_use]
pub fn lifecycle_event(event: &Value, run_id: Option<&str>, new_run_id: &str) -> Option<Value> {
    match str_at(event, "type")? {
        "agent_start" => Some(json!({ "type": "run.started", "runId": new_run_id })),
        "agent_settled" => {
            let mut settled = Map::new();
            settled.insert("type".to_owned(), json!("run.settled"));
            settled.insert("runId".to_owned(), json!(run_id.unwrap_or("unknown")));
            settled.insert(
                "aborted".to_owned(),
                event.get("aborted").cloned().unwrap_or(Value::Null),
            );
            if let Some(outcome) = event.get("outcome").filter(|outcome| outcome.is_object()) {
                settled.insert("outcome".to_owned(), run_outcome(outcome));
            }
            Some(Value::Object(settled))
        }
        "queue_update" => {
            let list = |key: &str| {
                event
                    .get(key)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
            };
            Some(json!({
                "type": "queue.changed",
                "steering": queue_preview(&list("steering")),
                "followUp": queue_preview(&list("followUp")),
            }))
        }
        _ => None,
    }
}

/// `runOutcome`: status, why it failed and a warning, each text cut to 1000 characters.
fn run_outcome(outcome: &Value) -> Value {
    let mut shown = Map::new();
    shown.insert(
        "status".to_owned(),
        outcome.get("status").cloned().unwrap_or(Value::Null),
    );
    for (from, to) in [("errorMessage", "errorMessage"), ("warning", "warning")] {
        if let Some(text) = str_at(outcome, from).filter(|text| !text.is_empty()) {
            shown.insert(to.to_owned(), json!(utf16_prefix(text, 1000)));
        }
    }
    Value::Object(shown)
}

fn seconds(ms: f64) -> String {
    let total = (ms / 1000.0).round() as i64;
    if total < 60 {
        format!("{total}s")
    } else {
        format!("{}m {}s", total / 60, total % 60)
    }
}

fn short_failure(message: &str) -> String {
    let first = message.trim().split('\n').next().unwrap_or("");
    let clause = first.split(": ").next().unwrap_or(first);
    let clause = clause.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let head = if utf16_len(clause) > 60 {
        format!("{}…", utf16_prefix(clause, 59).trim_end())
    } else {
        clause.to_owned()
    };
    let code = system_error_code(message);
    if head.is_empty() {
        return code.unwrap_or_else(|| "Unknown error".to_owned());
    }
    match code {
        Some(code) if !head.contains(&code) => format!("{head} ({code})"),
        _ => head,
    }
}

/// `/\b(E[A-Z]{2,}(?:_[A-Z]+)*)\b/`.
fn system_error_code(text: &str) -> Option<String> {
    use std::sync::LazyLock;
    static PATTERN: LazyLock<Option<fancy_regex::Regex>> =
        LazyLock::new(|| fancy_regex::Regex::new(r"\b(E[A-Z]{2,}(?:_[A-Z]+)*)\b").ok());
    let found = PATTERN.as_ref()?.captures(text).ok().flatten()?;
    found.get(1).map(|m| m.as_str().to_owned())
}

fn offline_retry_text(failed: i64, message: &str) -> String {
    format!(
        "Retry failed after {failed} attempt{}: {}",
        if failed == 1 { "" } else { "s" },
        short_failure(message)
    )
}

fn retry_label(attempt: i64, max: i64) -> String {
    if max > 0 {
        format!("Retrying ({attempt}/{max})")
    } else {
        format!("Retrying ({attempt})")
    }
}

fn retry_text(attempt: i64, max: i64) -> String {
    if max > 0 {
        format!("Retry {attempt} of {max}")
    } else {
        format!("Retry {attempt}")
    }
}

struct Retry {
    detail: String,
    until: u64,
    kind: Value,
}

/// `SessionStatusTracker`: the status from the causes that overlap.
#[derive(Default)]
pub struct StatusTracker {
    compaction: Option<Value>,
    retry: Option<Retry>,
    quiet: Option<String>,
    cooldown: Option<(String, u64)>,
}

fn int(event: &Value, key: &str) -> i64 {
    event
        .get(key)
        .and_then(Value::as_f64)
        .map_or(0, |n| n as i64)
}

impl StatusTracker {
    /// Takes the status causes `event` changes; the status event when what `shown` says must change.
    pub fn next(&mut self, event: &Value, shown: &Status, now: u64) -> Option<Value> {
        match str_at(event, "type")? {
            "compaction_start" => {
                self.quiet = None;
                self.compaction =
                    Some(json!({ "reason": event.get("reason").cloned().unwrap_or(Value::Null) }));
            }
            "compaction_progress" => {
                let elapsed = event
                    .get("elapsedMs")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    .max(0.0);
                let received = event
                    .get("receivedChars")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    .floor()
                    .max(0.0);
                self.compaction = Some(json!({
                    "reason": event.get("reason").cloned().unwrap_or(Value::Null),
                    "elapsedMs": elapsed as u64,
                    "receivedChars": received as u64,
                }));
            }
            "compaction_end" => self.compaction = None,
            "auto_retry_start" => {
                self.quiet = None;
                let attempt = int(event, "attempt");
                let max = int(event, "maxAttempts");
                let message = str_at(event, "errorMessage").unwrap_or("");
                let offline = event.get("offlineSince").is_some_and(|v| !v.is_null());
                let delay = event.get("delayMs").and_then(Value::as_u64).unwrap_or(0);
                self.retry = Some(if offline {
                    Retry {
                        detail: offline_retry_text(attempt, message),
                        until: now + delay,
                        kind: json!({ "kind": "offline", "attempt": attempt, "label": offline_retry_text(attempt, message) }),
                    }
                } else {
                    Retry {
                        detail: retry_text(attempt, max),
                        until: now + delay,
                        kind: json!({ "kind": "attempt", "attempt": attempt, "max": max.max(0), "label": retry_label(attempt, max) }),
                    }
                });
            }
            "auto_retry_end" => self.retry = None,
            "model_wait" => {
                let idle = event.get("idleMs").and_then(Value::as_f64).unwrap_or(0.0);
                self.quiet =
                    (idle > 0.0).then(|| format!("Model not answering for {}", seconds(idle)));
                self.cooldown = event
                    .get("cooldown")
                    .filter(|cooldown| cooldown.is_object())
                    .map(|cooldown| {
                        (
                            format!(
                                "Waiting out {} rate limit",
                                str_at(cooldown, "provider").unwrap_or("")
                            ),
                            cooldown.get("until").and_then(Value::as_u64).unwrap_or(0),
                        )
                    });
            }
            _ => return None,
        }
        let next = self.current(now);
        (next != *shown).then(|| next.event())
    }

    fn current(&self, now: u64) -> Status {
        if let Some(compaction) = &self.compaction {
            return Status {
                status: "compacting".to_owned(),
                compaction: Some(compaction.clone()),
                ..Status::default()
            };
        }
        let retry = self.retry.as_ref().map(|retry| Status {
            status: "retrying".to_owned(),
            detail: Some(retry.detail.clone()),
            until: Some(retry.until),
            retry: Some(retry.kind.clone()),
            compaction: None,
        });
        if let Some(retry) = retry
            .clone()
            .filter(|_| self.retry.as_ref().is_some_and(|r| r.until > now))
        {
            return retry;
        }
        if let Some((detail, until)) = &self.cooldown {
            return Status {
                status: "retrying".to_owned(),
                detail: Some(detail.clone()),
                until: Some(*until),
                retry: Some(json!({ "kind": "cooldown", "label": detail })),
                compaction: None,
            };
        }
        if let Some(quiet) = &self.quiet {
            return Status {
                status: "stalled".to_owned(),
                detail: Some(quiet.clone()),
                ..Status::default()
            };
        }
        retry.unwrap_or_default()
    }
}
