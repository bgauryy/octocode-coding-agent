//! The transcript of a session: its messages in their displayed form and the events that change them. Ports the
//! message half of `ApplicationTranscript` (`packages/coding-agent/src/core/application/transcript.ts`).

use crate::assets::AssetStore;
use crate::follow::{
    Extended, Hint, ToolCallStream, TranscriptStream, message_delta, unchanged_display,
};
use crate::identity::message_id;
use crate::normalize::{Unported, normalize_message, str_at};
use octocode_core_session::js_json::{to_js_json, utf16_len};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};

/// An event the transcript sends on.
pub enum Out {
    /// For every listener and view.
    Publish(Value, Option<Hint>),
    /// An unchanged update that ends a streamed block: only views that serialize the stream need it.
    Release(Value, Hint),
}

/// Messages by id in transcript order, with the streams that follow them.
#[derive(Default)]
pub struct Transcript {
    order: Vec<String>,
    messages: HashMap<String, Value>,
    /// Ids of announced messages not yet ended, by `[role, timestamp, toolCallId]`: the runtime sends one message
    /// from its start to its end.
    open: HashMap<String, String>,
    active: Option<String>,
    next_message: u64,
    pub(crate) next_order: u64,
    pub(crate) tools: HashMap<String, Value>,
    pub(crate) tool_order: Vec<String>,
    pub(crate) tool_sources: crate::tools::Sources,
    stream: TranscriptStream,
    tool_calls: ToolCallStream,
    pub assets: AssetStore,
    /// The raw message the host last sent for the streamed assistant message, for slim updates to extend.
    raw: Option<Raw>,
    /// The ids of messages shown whole, by the digest of their content, so showing one again names it the same
    /// (`ApplicationTranscript.identities`, keyed by content where TypeScript keys by object).
    shown: VecDeque<(String, String)>,
    /// Whether an output projector is registered: results are asked for their projection and every source is kept.
    pub(crate) projecting: bool,
    /// The finished messages the display can be rebuilt from, the oldest dropped past 64 unless projecting.
    sources: HashMap<String, Value>,
    source_order: VecDeque<String>,
}

/// Finished messages kept for display rebuilds with no output projector (`putBounded`).
const SOURCES_KEPT: usize = 64;

/// Whole messages remembered by content.
const SHOWN_KEPT: usize = 512;

/// The source of a message still streaming: the whole message with a pending stop reason.
fn pending_source(source: &Value) -> Value {
    let mut pending = source.clone();
    if let Some(map) = pending.as_object_mut() {
        map.insert("stopReason".to_owned(), json!("pending"));
    }
    pending
}

fn digest(source: &Value) -> String {
    hex::encode(Sha256::digest(to_js_json(source).as_bytes()))
}

/// A streamed assistant message as the host sent it, with the raw length of each block's text.
struct Raw {
    source: Value,
    lengths: Vec<Option<usize>>,
}

fn block_key(block: &Value) -> &'static str {
    if str_at(block, "type") == Some("thinking") {
        "thinking"
    } else {
        "text"
    }
}

impl Transcript {
    /// Forgets every message, tool and stream; the asset store is emptied and kept (memory or disk).
    pub fn clear(&mut self) {
        let mut assets = std::mem::take(&mut self.assets);
        assets.clear();
        *self = Self {
            assets,
            ..Self::default()
        };
    }
}

impl Raw {
    fn of(source: &Value) -> Self {
        let lengths =
            source
                .get("content")
                .and_then(Value::as_array)
                .map_or_else(Vec::new, |blocks| {
                    blocks
                        .iter()
                        .map(|block| str_at(block, block_key(block)).map(utf16_len))
                        .collect()
                });
        Self {
            source: source.clone(),
            lengths,
        }
    }

    /// Appends the delta of a slim update to its block, in place.
    fn append(&mut self, update: &Value) -> Result<(), Unported> {
        let refuse = |why: &str| Unported(format!("slim update: {why}").into());
        let delta = str_at(update, "delta").ok_or_else(|| refuse("no delta"))?;
        let kind = str_at(update, "type").unwrap_or("");
        if !matches!(kind, "text_delta" | "thinking_delta") {
            return Err(refuse("only a text or thinking delta is slim"));
        }
        let index = update
            .get("contentIndex")
            .and_then(Value::as_u64)
            .and_then(|index| usize::try_from(index).ok())
            .ok_or_else(|| refuse("no content index"))?;
        let block = self
            .source
            .get_mut("content")
            .and_then(Value::as_array_mut)
            .and_then(|blocks| blocks.get_mut(index))
            .ok_or_else(|| refuse("the block is not held"))?;
        let key = block_key(block);
        let Some(Value::String(text)) = block.get_mut(key) else {
            return Err(refuse("the block holds no text"));
        };
        text.push_str(delta);
        if let Some(Some(length)) = self.lengths.get_mut(index) {
            *length += utf16_len(delta);
        }
        Ok(())
    }
}

fn open_key(source: &Value) -> String {
    let field = |key: &str| source.get(key).cloned().unwrap_or(Value::Null);
    json!([field("role"), field("timestamp"), field("toolCallId")]).to_string()
}

impl Transcript {
    /// The messages in transcript order.
    pub fn messages(&self) -> impl DoubleEndedIterator<Item = &Value> {
        self.order.iter().filter_map(|id| self.messages.get(id))
    }

    /// `transcriptHistory`: the page of messages before `before` (newest last), with the tools that belong to them.
    pub fn history(&self, before: Option<&str>, limit: Option<u64>) -> Result<Value, String> {
        let end = match before {
            None => self.order.len(),
            Some(id) => self
                .order
                .iter()
                .rposition(|key| key == id)
                .ok_or_else(|| "History cursor is not in this session".to_owned())?,
        };
        let start = end.saturating_sub(crate::activities::page_limit(limit));
        let page: Vec<&Value> = self.order[start..end]
            .iter()
            .map(|id| &self.messages[id])
            .collect();
        let order = |value: &Value| value["order"].as_f64();
        let first_order = page
            .first()
            .and_then(|message| order(message))
            .unwrap_or(0.0);
        let end_order = self
            .order
            .get(end)
            .and_then(|id| order(&self.messages[id]))
            .unwrap_or(f64::INFINITY);
        let ids: HashSet<_> = page
            .iter()
            .filter_map(|message| str_at(message, "id"))
            .collect();
        let calls: HashSet<_> = page
            .iter()
            .filter_map(|message| str_at(message, "toolCallId"))
            .filter(|call| !call.is_empty())
            .collect();
        let tools: Vec<Value> = self
            .tool_rows()
            .filter(|tool| {
                let at = order(tool).unwrap_or(-1.0);
                (at >= first_order && at < end_order)
                    || str_at(tool, "messageId").is_some_and(|id| ids.contains(id))
                    || str_at(tool, "toolCallId").is_some_and(|id| calls.contains(id))
            })
            .map(crate::tools::public_tool)
            .collect();
        let mut result = Map::new();
        result.insert("messages".to_owned(), json!(page));
        result.insert("tools".to_owned(), Value::Array(tools));
        if let Some(first) = page.first() {
            result.insert("before".to_owned(), first["id"].clone());
        }
        result.insert("hasMore".to_owned(), json!(start > 0));
        Ok(Value::Object(result))
    }

    fn put(&mut self, id: &str, message: Value) {
        if self.messages.insert(id.to_owned(), message).is_none() {
            self.order.push(id.to_owned());
        }
    }

    /// `normalize(value, knownId)`: `source` as a message, named `id`, else as the same content was named before, else
    /// by the next ordinal. Equal content shares one id; content that differs gets its own, even under one role,
    /// timestamp and tool call.
    pub fn normalize(
        &mut self,
        source: &Value,
        id: Option<&str>,
        displays: &dyn crate::tools::ToolDisplays,
    ) -> Result<Value, Unported> {
        let id = match id {
            Some(id) => id.to_owned(),
            None => {
                let key = digest(source);
                match self.shown.iter().find(|(known, _)| *known == key) {
                    Some((_, id)) => id.clone(),
                    None => {
                        let id = self.mint(source);
                        self.remember(key, &id);
                        id
                    }
                }
            }
        };
        self.normalize_projected(source, &id, displays)
    }

    /// `ApplicationTranscript.normalize` once the id is known: a tool result or custom message the output projector
    /// claims shows the projection, with the whole message one asset away (`full`).
    fn normalize_projected(
        &mut self,
        source: &Value,
        id: &str,
        displays: &dyn crate::tools::ToolDisplays,
    ) -> Result<Value, Unported> {
        let owner = match str_at(source, "role") {
            Some("toolResult") => str_at(source, "toolName"),
            Some("custom") => str_at(source, "customType"),
            _ => None,
        };
        let projected = owner.and_then(|owner| self.projected(owner, source, displays));
        let normalized = normalize_message(source, id, &mut self.assets)?;
        let Some(text) = projected else {
            return Ok(normalized);
        };
        let mut replaced = source.clone();
        if let Some(map) = replaced.as_object_mut() {
            map.insert("content".to_owned(), json!(text));
        }
        let mut shown = normalize_message(&replaced, id, &mut self.assets)?;
        let slot =
            (str_at(source, "stopReason") == Some("pending")).then(|| format!("{id}:projection"));
        let full = crate::normalize::Assets::put(
            &mut self.assets,
            &to_js_json(&normalized),
            "application/json",
            "utf8",
            None,
            slot.as_deref(),
        )?;
        if let Some(map) = shown.as_object_mut() {
            map.insert("full".to_owned(), full);
        }
        Ok(shown)
    }

    /// Keeps a finished message for display rebuilds.
    fn keep_source(&mut self, id: &str, source: &Value) {
        if self.sources.insert(id.to_owned(), source.clone()).is_some() {
            self.source_order.retain(|known| known != id);
        }
        self.source_order.push_back(id.to_owned());
        while !self.projecting && self.source_order.len() > SOURCES_KEPT {
            if let Some(oldest) = self.source_order.pop_front() {
                self.sources.remove(&oldest);
            }
        }
    }

    /// The finished messages the transcript can rebuild a display from, oldest first, by id.
    #[must_use]
    pub fn finished_sources(&self) -> Vec<(String, &Value)> {
        self.source_order
            .iter()
            .filter_map(|id| self.sources.get(id).map(|source| (id.clone(), source)))
            .collect()
    }

    /// An output projector was registered or removed: results are shown through it from now on.
    pub fn set_projecting(&mut self, projecting: bool) {
        self.projecting = projecting;
    }

    /// `reproject`: every message and tool the projection can rebuild is shown again, in place, with the projector
    /// as it is now. The message streaming now is rebuilt from the message the host last sent.
    pub fn reproject(&mut self, displays: &dyn crate::tools::ToolDisplays) -> Result<(), Unported> {
        let streaming = self
            .active
            .clone()
            .zip(self.raw.as_ref().map(|raw| raw.source.clone()));
        let ids: Vec<String> = self
            .order
            .iter()
            .filter(|id| {
                self.sources.contains_key(*id)
                    || streaming.as_ref().is_some_and(|(active, _)| active == *id)
            })
            .cloned()
            .collect();
        for id in ids {
            let Some(previous) = self.messages.get(&id).cloned() else {
                continue;
            };
            let source = match &streaming {
                Some((active, raw)) if *active == id => raw.clone(),
                _ => self.sources[&id].clone(),
            };
            let complete = previous.get("complete") == Some(&Value::Bool(true));
            let value = if complete {
                source
            } else {
                pending_source(&source)
            };
            let mut message = self.normalize_projected(&value, &id, displays)?;
            if let Some(map) = message.as_object_mut() {
                map.insert("complete".to_owned(), json!(complete));
                for key in ["status", "order"] {
                    match previous.get(key) {
                        Some(kept) => map.insert(key.to_owned(), kept.clone()),
                        None => map.shift_remove(key),
                    };
                }
            }
            self.put(&id, message);
        }
        self.reproject_tools(displays)
    }

    fn remember(&mut self, key: String, id: &str) {
        self.shown.retain(|(known, _)| *known != key);
        self.shown.push_back((key, id.to_owned()));
        if self.shown.len() > SHOWN_KEPT {
            self.shown.pop_front();
        }
    }

    fn mint(&mut self, source: &Value) -> String {
        let id = message_id(source, self.next_message);
        self.next_message += 1;
        id
    }

    fn identify(&mut self, kind: &str, source: &Value) -> String {
        let key = open_key(source);
        let assistant = str_at(source, "role") == Some("assistant");
        let known = if assistant {
            self.active.clone()
        } else {
            self.open.get(&key).cloned()
        };
        let id = known.unwrap_or_else(|| self.mint(source));
        match kind {
            "message_end" if !assistant => {
                self.open.remove(&key);
            }
            "message_start" if !assistant => {
                self.open.insert(key, id.clone());
            }
            _ => {}
        }
        id
    }

    /// The whole message as `event` leaves it.
    fn display(
        &mut self,
        complete: bool,
        source: &Value,
        id: &str,
        displays: &dyn crate::tools::ToolDisplays,
    ) -> Result<Value, Unported> {
        let mut message = if complete {
            self.normalize_projected(source, id, displays)?
        } else {
            let pending = pending_source(source);
            self.normalize_projected(&pending, id, displays)?
        };
        let order = match self
            .messages
            .get(id)
            .and_then(|message| message.get("order"))
        {
            Some(order) => order.clone(),
            None => {
                self.next_order += 1;
                json!(self.next_order - 1)
            }
        };
        if let Some(map) = message.as_object_mut() {
            map.insert("complete".to_owned(), json!(complete));
            if !complete {
                map.insert("status".to_owned(), json!("streaming"));
            }
            map.insert("order".to_owned(), order);
        }
        Ok(message)
    }

    /// `ApplicationTranscript.message` for a `message_start`, `message_update` or `message_end` session event.
    ///
    /// A `message_update` without `message` is slim: a text or thinking delta of the streamed message the host last
    /// sent whole, so a long message does not cross the host port again for each delta.
    pub fn message(
        &mut self,
        event: &Value,
        displays: &dyn crate::tools::ToolDisplays,
    ) -> Result<Vec<Out>, Unported> {
        let kind = str_at(event, "type").unwrap_or("");
        if kind == "message_update" && event.get("message").is_none() {
            let mut raw = self
                .raw
                .take()
                .ok_or_else(|| Unported("slim update: no streamed message".into()))?;
            let update = &event["assistantMessageEvent"];
            if str_at(update, "type") == Some("toolcall_delta") {
                // The host judged this delta not worth the whole message: it only counts toward the call's growth,
                // and the next update that carries the message shows it.
                let id = self.active.clone();
                let index = update
                    .get("contentIndex")
                    .and_then(Value::as_u64)
                    .and_then(|i| usize::try_from(i).ok())
                    .ok_or_else(|| Unported("slim update: no content index".into()))?;
                if let Some(id) = id {
                    let delta = str_at(update, "delta").unwrap_or("");
                    self.tool_calls.skip(&id, &raw.source, index, delta);
                }
                self.raw = Some(raw);
                return Ok(Vec::new());
            }
            raw.append(update)?;
            let hint = Hint::slim(raw.lengths.clone(), &event["assistantMessageEvent"]);
            let result = self.follow(event, &raw.source, Some(hint), displays);
            self.raw = Some(raw);
            return result;
        }
        let source = &event["message"];
        let result = self.follow(event, source, None, displays);
        let assistant = str_at(source, "role") == Some("assistant");
        self.raw = (assistant && kind != "message_end").then(|| Raw::of(source));
        result
    }

    fn follow(
        &mut self,
        event: &Value,
        source: &Value,
        hint: Option<Hint>,
        displays: &dyn crate::tools::ToolDisplays,
    ) -> Result<Vec<Out>, Unported> {
        let kind = str_at(event, "type").unwrap_or("");
        let id = self.identify(kind, source);
        if kind == "message_end" {
            // The finished message names itself the same when the host shows it again (`normalize`).
            self.remember(digest(source), &id);
            self.keep_source(&id, source);
        }
        let had_previous = self.messages.contains_key(&id);
        let mut out = Vec::new();
        let update = (kind == "message_update").then(|| &event["assistantMessageEvent"]);
        if update.is_some() && !had_previous {
            let mut started = Map::new();
            started.insert("id".to_owned(), json!(id));
            started.insert(
                "role".to_owned(),
                source.get("role").cloned().unwrap_or(Value::Null),
            );
            started.insert("text".to_owned(), json!(""));
            started.insert("content".to_owned(), json!([]));
            started.insert("complete".to_owned(), json!(false));
            started.insert("status".to_owned(), json!("streaming"));
            started.insert("order".to_owned(), json!(self.next_order));
            self.next_order += 1;
            let started = Value::Object(started);
            self.put(&id, started.clone());
            out.push(Out::Publish(
                json!({ "type": "message.started", "message": started }),
                None,
            ));
        }
        let complete = kind == "message_end";
        let hint = update.map(|update| hint.unwrap_or_else(|| Hint::new(source, update)));
        let extended = match (&hint, had_previous) {
            // The message grows in place: the blocks the delta leaves alone are not copied.
            (Some(hint), true) => {
                self.stream
                    .extend(self.messages.get_mut(&id), source, hint, &mut self.assets)
            }
            _ => None,
        };
        if let (Some(update), true) = (update, had_previous) {
            let open = self
                .messages
                .get(&id)
                .is_some_and(|previous| previous.get("complete") != Some(&Value::Bool(true)));
            let index = update
                .get("contentIndex")
                .and_then(Value::as_u64)
                .and_then(|i| usize::try_from(i).ok());
            if str_at(update, "type") == Some("toolcall_delta") && open {
                let delta = str_at(update, "delta").unwrap_or("");
                if self.tool_calls.skip(&id, source, index.unwrap_or(0), delta) {
                    return Ok(out);
                }
            }
        }
        let from_extend = extended.is_some();
        let mut unchanged = false;
        match extended {
            Some(Extended::Unchanged) => {}
            Some(Extended::Message(message)) => self.put(&id, message),
            None => {
                let message = self.display(complete, source, &id, displays)?;
                if let (Some(update), true) = (update, had_previous) {
                    unchanged = unchanged_display(self.messages.get(&id), &message, update);
                }
                self.put(&id, message);
            }
        }
        if str_at(source, "role") == Some("assistant") {
            self.active = (!complete).then(|| id.clone());
        }
        if complete {
            self.stream.forget(&id);
            self.tool_calls.forget(&id);
        } else if !from_extend {
            if let (Some(hint), Some(message)) = (&hint, self.messages.get(&id)) {
                self.stream.record(message, hint);
            }
            self.tool_calls.record(&id, source);
        }
        if complete {
            let message = self.messages.get(&id).cloned().unwrap_or(Value::Null);
            self.restore_tools(&message, source, displays)?;
        }
        let shown = self.messages.get(&id).unwrap_or(&Value::Null);
        let (Some(update), Some(hint)) = (update, hint) else {
            let kind = if complete {
                "message.completed"
            } else {
                "message.started"
            };
            out.push(Out::Publish(
                json!({ "type": kind, "message": shown }),
                None,
            ));
            return Ok(out);
        };
        let delta = message_delta(shown, update);
        if unchanged {
            if hint.ended.is_some() {
                out.push(Out::Release(delta, hint));
            }
            return Ok(out);
        }
        out.push(Out::Publish(delta, Some(hint)));
        Ok(out)
    }
}
