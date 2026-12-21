//! The events views read: redacted, and a streamed text block sent as appends while the view can follow it. Ports
//! `ApplicationWire` (`packages/coding-agent/src/core/application/service/wire.ts`).

use crate::follow::Hint;
use crate::normalize::str_at;
use crate::redact::redact_value;
use crate::text::{PREVIEW_CHARS, append_preview_text, message_text};
use octocode_core_session::js_json::utf16_len;
use octocode_core_session::secret_stream;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};

/// The text a block holds back while it might still be a credential (`SecretStream`'s default).
const HOLD_LIMIT: usize = 4096;

struct WireBlock {
    pending: String,
    /// Raw text length the view has, in UTF-16 units.
    raw: usize,
    text: String,
    text_utf16_len: usize,
    previewed: bool,
}

impl WireBlock {
    const fn new() -> Self {
        Self {
            pending: String::new(),
            raw: 0,
            text: String::new(),
            text_utf16_len: 0,
            previewed: false,
        }
    }

    fn release(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if !self.previewed {
            let added = utf16_len(text);
            if self.text_utf16_len + added <= PREVIEW_CHARS {
                self.text.push_str(text);
                self.text_utf16_len += added;
                return;
            }
        }
        if let Some((next, previewed)) = append_preview_text(&self.text, self.previewed, text) {
            self.text_utf16_len = if next.is_ascii() {
                next.len()
            } else {
                utf16_len(&next)
            };
            self.text = next;
            self.previewed = previewed;
        }
    }
}

type Blocks = BTreeMap<usize, WireBlock>;

fn streamable(block: Option<&Value>) -> bool {
    match block.and_then(|block| str_at(block, "type")) {
        Some("text") => true,
        Some("thinking") => {
            block.and_then(|block| block.get("redacted")) != Some(&Value::Bool(true))
        }
        _ => false,
    }
}

enum Append {
    /// Send the whole display instead.
    Whole,
    /// The delta is held: nothing to send.
    Held,
    Frame(Value),
}

/// Per message, the blocks a view follows by appends.
#[derive(Default)]
pub struct Wire {
    messages: HashMap<String, Blocks>,
}

impl Wire {
    /// Forgets every message a view followed.
    pub fn clear(&mut self) {
        self.messages.clear();
    }

    /// The event a view gets for `event`, `None` when it gets nothing.
    pub fn event(&mut self, event: &Value, hint: Option<&Hint>) -> Option<Value> {
        match str_at(event, "type").unwrap_or("") {
            "message.completed" => {
                if let Some(id) = event["message"]["id"].as_str() {
                    self.messages.remove(id);
                }
                Some(redact_value(event))
            }
            "message.started" => {
                let message = &event["message"];
                if message.get("complete") == Some(&Value::Bool(true)) {
                    return Some(redact_value(event));
                }
                let id = str_at(message, "id").unwrap_or("").to_owned();
                let blocks = self.messages.entry(id).or_default();
                sync(
                    blocks,
                    message.get("content"),
                    message.get("full").is_some(),
                    None,
                );
                let shown = show(redact_value(message), blocks);
                Some(json!({ "type": "message.started", "message": shown }))
            }
            "message.delta" => {
                let id = str_at(event, "messageId").unwrap_or("").to_owned();
                let blocks = self.messages.entry(id).or_default();
                if let Some(hint) =
                    hint.filter(|hint| hint.append.is_some() && event.get("full").is_none())
                {
                    match append(event, blocks, hint) {
                        Append::Held => return None,
                        Append::Frame(frame) => return Some(frame),
                        Append::Whole => {}
                    }
                }
                if let Some(block) = hint
                    .and_then(|hint| hint.ended)
                    .and_then(|index| blocks.get_mut(&index))
                {
                    let rest = secret_stream::flush(&block.pending);
                    block.pending.clear();
                    block.release(&rest);
                }
                sync(
                    blocks,
                    event.get("content"),
                    event.get("full").is_some(),
                    hint,
                );
                let mut safe = redact_value(event);
                safe["delta"] = json!("");
                if blocks.is_empty() || safe.get("content").is_none() {
                    return Some(safe);
                }
                let shown = show(
                    json!({ "id": event["messageId"], "text": safe.get("text").cloned().unwrap_or(json!("")), "content": safe["content"] }),
                    blocks,
                );
                safe["text"] = shown["text"].clone();
                safe["content"] = shown["content"].clone();
                Some(safe)
            }
            _ => Some(redact_value(event)),
        }
    }

    /// A snapshot as a view reads it: redacted, streaming blocks as far as the view follows them.
    #[must_use]
    pub fn snapshot(&self, snapshot: &Value) -> Value {
        let mut safe = redact_value(snapshot);
        if let Some(messages) = safe.get_mut("messages").and_then(Value::as_array_mut) {
            for message in messages.iter_mut() {
                let id = str_at(message, "id").unwrap_or("");
                let open = message.get("complete") != Some(&Value::Bool(true))
                    && message.get("full").is_none();
                if let Some(blocks) = self
                    .messages
                    .get(id)
                    .filter(|blocks| open && !blocks.is_empty())
                {
                    *message = show(message.take(), blocks);
                }
            }
        }
        safe
    }
}

fn append(event: &Value, blocks: &mut Blocks, hint: &Hint) -> Append {
    let Some((index, delta)) = &hint.append else {
        return Append::Whole;
    };
    let display = event.get("content").and_then(|content| content.get(*index));
    let Some(block) = blocks.get_mut(index) else {
        return Append::Whole;
    };
    if !streamable(display) {
        return Append::Whole;
    }
    if !hint.appends_at(block.raw) {
        blocks.remove(index);
        return Append::Whole;
    }
    block.raw += utf16_len(delta);
    let step = secret_stream::push(&block.pending, delta, HOLD_LIMIT);
    block.pending = step.pending;
    let Some(released) = step.released else {
        return Append::Whole;
    };
    if released.is_empty() {
        return Append::Held;
    }
    let length = block.text_utf16_len;
    block.release(&released);
    let full = display.and_then(|display| display.get("full"));
    if block.previewed && full.is_none() {
        return Append::Whole;
    }
    let mut append = Map::new();
    append.insert("index".to_owned(), json!(index));
    append.insert("length".to_owned(), json!(length));
    if let (true, Some(full)) = (block.previewed, full) {
        append.insert("full".to_owned(), redact_value(full));
    }
    Append::Frame(json!({
        "type": "message.delta",
        "messageId": event["messageId"],
        "delta": released,
        "block": Value::Object(append),
    }))
}

fn sync(blocks: &mut Blocks, content: Option<&Value>, placeholder: bool, hint: Option<&Hint>) {
    let items = content
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    blocks.retain(|index, block| {
        let lost = hint.is_some_and(|hint| {
            let raw = hint.raw_length(*index);
            raw.is_none_or(|raw| {
                raw < block.raw || (hint.ended == Some(*index) && raw != block.raw)
            })
        });
        !(placeholder || !streamable(items.get(*index)) || lost)
    });
    if placeholder {
        return;
    }
    for (index, item) in items.iter().enumerate() {
        let fresh = str_at(item, "text") == Some("") && item.get("full").is_none();
        let started = hint.and_then(|hint| hint.started) == Some(index);
        if !blocks.contains_key(&index) && streamable(Some(item)) && (fresh || started) {
            blocks.insert(index, WireBlock::new());
        }
    }
}

/// `message` with each followed block showing what the view has: its text, and its whole-text asset once previewed.
fn show(mut message: Value, blocks: &Blocks) -> Value {
    let Some(items) = message.get("content").and_then(Value::as_array) else {
        return message;
    };
    if blocks.is_empty() {
        return message;
    }
    let content: Vec<Value> = items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let Some(block) = blocks.get(&index).filter(|_| streamable(Some(item))) else {
                return item.clone();
            };
            let mut shown = item.as_object().cloned().unwrap_or_default();
            let full = shown.remove("full");
            shown.insert("text".to_owned(), json!(block.text));
            if let (true, Some(full)) = (block.previewed, full) {
                shown.insert("full".to_owned(), full);
            }
            Value::Object(shown)
        })
        .collect();
    let text = message_text(&content);
    message["content"] = Value::Array(content);
    message["text"] = json!(text);
    message
}
