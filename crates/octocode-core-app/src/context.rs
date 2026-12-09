//! How the projection keeps up with the session it serves (`SessionSync`, `ContextSource`, `adoptContext`): the
//! messages a view should see from the session's context and branch, and whether a rebuilt context is the same one.

use crate::activities::parse_iso_ms;
use crate::normalize::str_at;
use octocode_core_session::js_json::to_js_json;
use serde_json::{Value, json};
use std::collections::HashSet;

/// The custom entry that says a retry was cancelled before it ran (`RETRY_CANCELLED_ENTRY`).
const RETRY_CANCELLED_ENTRY: &str = "octocode-retry-cancelled";

fn stamp(message: &Value) -> Option<i64> {
    let at = message.get("timestamp")?;
    at.as_i64()
        .or_else(|| at.as_f64().map(|float| float as i64))
}

/// A message's identity across copies: the session file and the context may hold equal objects.
fn identity(message: &Value) -> String {
    format!(
        "{}:{}:{}",
        str_at(message, "role").unwrap_or("undefined"),
        stamp(message).map_or_else(|| "undefined".to_owned(), |at| at.to_string()),
        message
            .get("content")
            .map_or_else(|| "undefined".to_owned(), to_js_json)
    )
}

/// The ids of the branch's entries, in order.
#[must_use]
pub fn branch_ids(branch: &[Value]) -> Vec<String> {
    branch
        .iter()
        .map(|entry| str_at(entry, "id").unwrap_or("").to_owned())
        .collect()
}

/// `SessionSync.shown`: the session's messages plus the failed attempts a context edit set aside from the model
/// context (a retry, a fallback or a recovery omits the failed reply and its tool results). They stay in the
/// transcript with their error, each before the first message younger than its entry; other omitted messages stay out.
#[must_use]
pub fn shown(messages: &[Value], branch: &[Value]) -> Vec<Value> {
    let mut omitted: HashSet<&str> = HashSet::new();
    let mut cancelled: HashSet<&str> = HashSet::new();
    for entry in branch {
        match str_at(entry, "type") {
            Some("context_edit") if entry.get("replacement") == Some(&Value::Null) => {
                if let Some(target) = str_at(entry, "targetId") {
                    omitted.insert(target);
                }
            }
            Some("custom") if str_at(entry, "customType") == Some(RETRY_CANCELLED_ENTRY) => {
                if let Some(data) = entry.get("data").and_then(Value::as_str) {
                    cancelled.insert(data);
                }
            }
            _ => {}
        }
    }
    let mut failed_calls: HashSet<String> = HashSet::new();
    let mut dropped: Vec<(Value, i64)> = Vec::new();
    for entry in branch {
        if str_at(entry, "type") != Some("message")
            || !str_at(entry, "id").is_some_and(|id| omitted.contains(id))
        {
            continue;
        }
        let message = &entry["message"];
        let role = str_at(message, "role");
        if role == Some("assistant") && str_at(message, "stopReason") == Some("error") {
            for block in message["content"].as_array().into_iter().flatten() {
                if str_at(block, "type") == Some("toolCall")
                    && let Some(id) = str_at(block, "id")
                {
                    failed_calls.insert(id.to_owned());
                }
            }
        } else if !(role == Some("toolResult")
            && str_at(message, "toolCallId").is_some_and(|id| failed_calls.contains(id)))
        {
            continue;
        }
        // A retry cancelled before it ran leaves its attempt as the failure it was; otherwise it reads as retried.
        let mut kept = message.clone();
        if !str_at(entry, "id").is_some_and(|id| cancelled.contains(id))
            && let Some(map) = kept.as_object_mut()
        {
            map.insert("retried".to_owned(), json!(true));
        }
        let at = stamp(message).unwrap_or_else(|| {
            i64::try_from(parse_iso_ms(str_at(entry, "timestamp").unwrap_or(""))).unwrap_or(0)
        });
        dropped.push((kept, at));
    }
    if dropped.is_empty() {
        return messages.to_vec();
    }
    let seen: HashSet<String> = messages.iter().map(identity).collect();
    let mut result = messages.to_vec();
    for (message, at) in dropped {
        if seen.contains(&identity(&message)) {
            continue;
        }
        let index = result
            .iter()
            .position(|other| stamp(other).unwrap_or(0) > at)
            .unwrap_or(result.len());
        result.insert(index, message);
    }
    result
}

/// `sameMessage`: the same message, or an equal copy of it.
fn same_message(left: &Value, right: &Value) -> bool {
    let (role, other) = (str_at(left, "role"), str_at(right, "role"));
    if role.is_some() && other.is_some() && role != other {
        return false;
    }
    if let (Some(at), Some(also)) = (
        left.get("timestamp").and_then(Value::as_f64),
        right.get("timestamp").and_then(Value::as_f64),
    ) && at.is_finite()
        && also.is_finite()
        && (at - also).abs() > f64::EPSILON
    {
        return false;
    }
    to_js_json(left) == to_js_json(right)
}

/// What a rebuilt context adds to the one the projection was built from.
pub struct Adopted {
    /// The added messages no view has seen, for the caller to show.
    pub unseen: Vec<Value>,
    /// For each added message already shown, the id the transcript holds for it.
    pub shown_sources: Vec<String>,
}

/// `adoptContext`: the rebuilt context `next` equals `previous` or extends it. `sources` are the finished messages
/// the transcript shows, by id, oldest first. `None` when a message differs, or a shown message follows an unseen
/// one: the views must be rebuilt.
#[must_use]
pub fn adopt(previous: &[Value], next: &[Value], sources: &[(String, &Value)]) -> Option<Adopted> {
    if next.len() < previous.len()
        || !previous
            .iter()
            .zip(next)
            .all(|(old, new)| same_message(old, new))
    {
        return None;
    }
    let mut taken: HashSet<&str> = HashSet::new();
    for message in previous {
        if let Some((id, _)) = sources
            .iter()
            .find(|(id, source)| !taken.contains(id.as_str()) && same_message(source, message))
        {
            taken.insert(id.as_str());
        }
    }
    let mut result = Adopted {
        unseen: Vec::new(),
        shown_sources: Vec::new(),
    };
    for message in &next[previous.len()..] {
        let found = sources
            .iter()
            .find(|(id, source)| !taken.contains(id.as_str()) && same_message(source, message));
        match found {
            None => result.unseen.push(message.clone()),
            Some(_) if !result.unseen.is_empty() => return None,
            Some((id, _)) => {
                taken.insert(id.as_str());
                result.shown_sources.push(id.clone());
            }
        }
    }
    if taken.len() != sources.len() {
        return None;
    }
    Some(result)
}
