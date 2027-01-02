//! Following a streamed message: what an update adds to the message a view already has. Ports `StreamHint`
//! (`service/wire.ts`), `TranscriptStream` and `messageDelta` (`transcript-stream.ts`) and `ToolCallStream`
//! (`transcript-toolcalls.ts`).

use crate::normalize::{Assets, annotations, apply_message_fields, inline_limit, str_at};
use crate::text::{OUTPUT_CHARS, append_preview_text, message_text, utf16, view_delta};
use octocode_core_session::js_json::{same_json, to_js_json, utf16_len};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// What one provider update did to a streamed message's raw blocks.
pub struct Hint {
    /// The block the update appends `delta` to.
    pub append: Option<(usize, String)>,
    /// The block the update opened.
    pub started: Option<usize>,
    /// The block the update closed.
    pub ended: Option<usize>,
    /// The raw text length of each block, in UTF-16 units.
    lengths: Vec<Option<usize>>,
    /// The raw text of the block `append` names, when the update came with the whole message.
    block: Option<Vec<u16>>,
    /// The update's delta was just appended to the end of its block (a slim update): no text to compare.
    at_end: bool,
}

impl Hint {
    /// The hint of `update` on the message `source` as the update left it.
    #[must_use]
    pub fn new(source: &Value, update: &Value) -> Self {
        let blocks = source.get("content").and_then(Value::as_array);
        let lengths = blocks.map_or_else(Vec::new, |blocks| {
            blocks
                .iter()
                .map(|block| raw_block_text(block).map(utf16_len))
                .collect()
        });
        let mut hint = Self::of(lengths, update, blocks.is_some(), false);
        if let Some((index, _)) = &hint.append {
            hint.block = blocks
                .and_then(|blocks| blocks.get(*index))
                .and_then(raw_block_text)
                .map(utf16);
        }
        hint
    }

    /// The hint of a slim update: `lengths` are the raw block lengths with the delta already appended.
    #[must_use]
    pub fn slim(lengths: Vec<Option<usize>>, update: &Value) -> Self {
        Self::of(lengths, update, true, true)
    }

    fn of(lengths: Vec<Option<usize>>, update: &Value, has_blocks: bool, at_end: bool) -> Self {
        let mut hint = Self {
            append: None,
            started: None,
            ended: None,
            lengths,
            block: None,
            at_end,
        };
        let Some(index) = update.get("contentIndex").and_then(Value::as_u64) else {
            return hint;
        };
        let Ok(index) = usize::try_from(index) else {
            return hint;
        };
        match (
            str_at(update, "type").unwrap_or(""),
            str_at(update, "delta"),
        ) {
            ("text_delta" | "thinking_delta", Some(delta)) if has_blocks => {
                hint.append = Some((index, delta.to_owned()));
            }
            ("text_start" | "thinking_start", _) => hint.started = Some(index),
            ("text_end" | "thinking_end", _) => hint.ended = Some(index),
            _ => {}
        }
        hint
    }

    /// The raw text length of block `index`, in UTF-16 units.
    #[must_use]
    pub fn raw_length(&self, index: usize) -> Option<usize> {
        self.lengths.get(index).copied().flatten()
    }

    /// Whether the appended delta sits at `offset` of its raw block.
    #[must_use]
    pub fn appends_at(&self, offset: usize) -> bool {
        let Some((index, delta)) = &self.append else {
            return false;
        };
        if self.at_end {
            let Some(Some(length)) = self.lengths.get(*index) else {
                return false;
            };
            return offset + utf16_len(delta) == *length;
        }
        let Some(text) = &self.block else {
            return false;
        };
        let delta = utf16(delta);
        offset + delta.len() <= text.len() && text[offset..offset + delta.len()] == delta[..]
    }
}

/// The first `end` UTF-16 units of the text of `block`.
fn raw_prefix(block: &Value, end: usize) -> String {
    let units = raw_block_text(block).map(utf16).unwrap_or_default();
    String::from_utf16_lossy(&units[..end.min(units.len())])
}

/// The text a text or thinking block holds, `None` for any other block.
fn raw_block_text(block: &Value) -> Option<&str> {
    let key = if str_at(block, "type") == Some("thinking") {
        "thinking"
    } else {
        "text"
    };
    str_at(block, key)
}

/// An upper bound of the UTF-16 length of the JSON of `value`: a string takes at most six units a unit it holds.
fn json_bound(value: &Value) -> usize {
    match value {
        Value::String(text) => 2 + 6 * text.len(),
        Value::Array(items) => 2 + items.iter().map(|item| json_bound(item) + 1).sum::<usize>(),
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(key, item)| 4 + 6 * key.len() + json_bound(item))
                .sum::<usize>()
        }
        _ => 25,
    }
}

struct Lengths {
    shown: Vec<Option<usize>>,
    read: Vec<Option<usize>>,
}

fn slot<T: Clone + Default>(items: &mut Vec<T>, index: usize) -> &mut T {
    if items.len() <= index {
        items.resize(index + 1, T::default());
    }
    &mut items[index]
}

/// `TranscriptStream`: extends a streamed text or thinking block by its delta instead of normalizing the message.
#[derive(Default)]
pub struct TranscriptStream {
    lengths: HashMap<String, Lengths>,
}

impl TranscriptStream {
    /// Notes how much of each raw block `message` shows.
    pub fn record(&mut self, message: &Value, hint: &Hint) {
        let id = str_at(message, "id").unwrap_or("").to_owned();
        let blocks = message
            .get("content")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let shown: Vec<Option<usize>> = (0..blocks).map(|index| hint.raw_length(index)).collect();
        let previous = self.lengths.get(&id).map(|lengths| &lengths.read);
        let read = shown
            .iter()
            .enumerate()
            .map(|(index, length)| {
                if hint.started == Some(index) {
                    Some(0)
                } else {
                    previous
                        .and_then(|read| read.get(index).copied().flatten())
                        .or(*length)
                }
            })
            .collect();
        self.lengths.insert(id, Lengths { shown, read });
    }

    pub fn forget(&mut self, id: &str) {
        self.lengths.remove(id);
    }

    /// `previous` with the hint's delta appended in place, `None` when the message must be normalized whole (then
    /// `previous` is as it was). The blocks the delta leaves alone move to the new message, not copy.
    pub fn extend(
        &mut self,
        previous: Option<&mut Value>,
        source: &Value,
        hint: &Hint,
        assets: &mut dyn Assets,
    ) -> Option<Extended> {
        let (index, delta) = hint
            .append
            .as_ref()
            .filter(|(_, delta)| !delta.is_empty())?;
        let (index, previous) = (*index, previous?);
        let lengths = self.lengths.get_mut(str_at(previous, "id")?)?;
        let read = lengths.read.get(index).copied().flatten();
        let next = read
            .filter(|read| hint.appends_at(*read))
            .map(|read| read + utf16_len(delta));
        *slot(&mut lengths.read, index) = next;
        let shown = lengths.shown.get(index).copied().flatten();
        let content = previous.get("content").and_then(Value::as_array);
        let complete = previous.get("complete") == Some(&Value::Bool(true));
        let (Some(next), Some(shown), Some(content)) = (next, shown, content) else {
            return None;
        };
        if previous.get("full").is_some() || complete {
            return None;
        }
        if next <= shown {
            return Some(Extended::Unchanged);
        }
        if read != Some(shown) {
            return None;
        }
        let raw_blocks = source.get("content").and_then(Value::as_array)?;
        if str_at(source, "role") != Some("assistant") || raw_blocks.len() != content.len() {
            return None;
        }
        let block = &content[index];
        let raw_block = &raw_blocks[index];
        let kind = str_at(block, "type")?;
        if !matches!(kind, "text" | "thinking")
            || crate::normalize::displayed_block_type(raw_blocks, index) != Some(kind)
        {
            return None;
        }
        let redacted = |value: &Value| value.get("redacted") == Some(&Value::Bool(true));
        if kind == "thinking" && (redacted(block) || redacted(raw_block)) {
            return None;
        }
        let block_id = str_at(block, "id")?;
        let (text, previewed) =
            append_preview_text(str_at(block, "text")?, block.get("full").is_some(), delta)?;
        let mut updated = Map::new();
        updated.insert("id".to_owned(), json!(block_id));
        updated.insert("type".to_owned(), json!(kind));
        // Keeps the key's place; the text moves in below, once `block_text` has read it.
        updated.insert("text".to_owned(), Value::Null);
        if previewed {
            // A refused asset ends the fast path: the whole normalization raises it.
            let appended = if block.get("full").is_some() {
                assets.append(block_id, delta).ok()?
            } else {
                None
            };
            let full = match appended {
                Some(full) => full,
                None => {
                    let whole = raw_prefix(raw_block, next);
                    assets
                        .put(&whole, "text/plain", "utf8", None, Some(block_id))
                        .ok()?
                }
            };
            updated.insert("full".to_owned(), full);
        }
        if kind == "text"
            && let Some(marks) = annotations(raw_block.get("annotations"))
        {
            updated.insert("annotations".to_owned(), marks);
        }
        // Everything that can refuse comes before the previous message gives up its blocks.
        let appended = block_text(block, &text, previewed, content.len(), index, previous);
        updated.insert("text".to_owned(), Value::String(text));
        let mut message = Map::new();
        message.insert("id".to_owned(), previous["id"].clone());
        message.insert(
            "role".to_owned(),
            previous.get("role").cloned().unwrap_or(Value::Null),
        );
        message.insert("content".to_owned(), Value::Null);
        message.insert("text".to_owned(), Value::Null);
        message.insert("complete".to_owned(), json!(false));
        message.insert("status".to_owned(), json!("streaming"));
        // The fields apply to the message, not its blocks: leave the (possibly long) blocks out of the copy.
        let mut pending: Map<String, Value> = source
            .as_object()?
            .iter()
            .filter(|(key, _)| key.as_str() != "content")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        pending.insert("stopReason".to_owned(), json!("pending"));
        let pending = Value::Object(pending);
        apply_message_fields(&pending, &mut message).ok()?;
        let mut content = std::mem::take(previous.get_mut("content")?.as_array_mut()?);
        let replaced = std::mem::replace(&mut content[index], Value::Object(updated));
        let text = appended.unwrap_or_else(|| message_text(&content));
        message.insert("text".to_owned(), Value::String(text));
        let limit = inline_limit(&content, false);
        message.insert("content".to_owned(), Value::Array(content));
        let mut message = Value::Object(message);
        if json_bound(&message) > limit && utf16_len(&to_js_json(&message)) > limit {
            // The message is normalized whole: the previous one stays as it was.
            if let Some(Value::Array(mut content)) = message.get_mut("content").map(Value::take) {
                content[index] = replaced;
                previous["content"] = Value::Array(content);
            }
            return None;
        }
        if let Some(order) = previous.get("order") {
            message
                .as_object_mut()?
                .insert("order".to_owned(), order.clone());
        }
        *slot(&mut lengths.shown, index) = Some(next);
        Some(Extended::Message(message))
    }
}

/// The message text after block `index` of `previous` shows `text`, without reading the other blocks: `None` unless
/// it is the last block, shown whole, and the message text was not cut to its bound.
fn block_text(
    block: &Value,
    text: &str,
    previewed: bool,
    blocks: usize,
    index: usize,
    previous: &Value,
) -> Option<String> {
    let shown = str_at(block, "text")?;
    let whole = str_at(previous, "text")?;
    if previewed || index + 1 != blocks || !whole.ends_with(shown) {
        return None;
    }
    let kept = whole.len() - shown.len();
    // Bytes bound units: a message at its bound is cut, and growing it by a delta passes the bound again.
    (kept + text.len() <= OUTPUT_CHARS).then(|| format!("{}{text}", &whole[..kept]))
}

/// What `TranscriptStream::extend` made of an update.
pub enum Extended {
    /// The message the view has already shows the delta.
    Unchanged,
    /// The message with the delta appended.
    Message(Value),
}

const EVERY_DELTA_UNTIL: usize = 8192;
const MIN_GROWTH: usize = 2048;

struct Seen {
    streamed: Vec<usize>,
    shown: Vec<usize>,
}

/// `ToolCallStream`: past the first 8 KiB of a tool call's arguments, shows them only as they grow by an eighth.
#[derive(Default)]
pub struct ToolCallStream {
    seen: HashMap<String, Seen>,
}

impl ToolCallStream {
    /// Whether the `toolcall_delta` of `delta` on block `index` can leave the display as it is. Every update brings
    /// its own copy of the message, so the TypeScript's same-blocks check never holds here.
    pub fn skip(&mut self, id: &str, source: &Value, index: usize, delta: &str) -> bool {
        let Some(seen) = self.seen.get_mut(id) else {
            return false;
        };
        if !source.get("content").is_some_and(Value::is_array) {
            return false;
        }
        let streamed = *slot(&mut seen.streamed, index) + utf16_len(delta);
        *slot(&mut seen.streamed, index) = streamed;
        let shown = seen.shown.get(index).copied().unwrap_or(0);
        #[allow(clippy::cast_precision_loss)]
        let floor = (MIN_GROWTH as f64).max(shown as f64 / 8.0);
        #[allow(clippy::cast_precision_loss)]
        let grown = streamed.saturating_sub(shown) as f64;
        streamed > EVERY_DELTA_UNTIL && grown < floor
    }

    pub fn record(&mut self, id: &str, source: &Value) {
        if !source.get("content").is_some_and(Value::is_array) {
            self.seen.remove(id);
            return;
        }
        let streamed = self
            .seen
            .get(id)
            .map(|seen| seen.streamed.clone())
            .unwrap_or_default();
        let shown = streamed.clone();
        self.seen.insert(id.to_owned(), Seen { streamed, shown });
    }

    pub fn forget(&mut self, id: &str) {
        self.seen.remove(id);
    }
}

fn is_displayed_text_delta(message: Option<&Value>, update: &Value) -> bool {
    match str_at(update, "type") {
        Some("text_delta") => true,
        Some("thinking_delta") => update
            .get("contentIndex")
            .and_then(Value::as_u64)
            .and_then(|idx| usize::try_from(idx).ok())
            .and_then(|idx| message?.get("content")?.as_array()?.get(idx))
            .is_some_and(|block| str_at(block, "type") == Some("text")),
        _ => false,
    }
}

/// `messageDelta`: the event that shows `message` after `update`.
#[must_use]
pub fn message_delta(message: &Value, update: &Value) -> Value {
    let mut event = Map::new();
    event.insert("type".to_owned(), json!("message.delta"));
    event.insert("messageId".to_owned(), message["id"].clone());
    let delta = match (
        is_displayed_text_delta(Some(message), update),
        str_at(update, "delta"),
    ) {
        (true, Some(delta)) => view_delta(delta),
        _ => String::new(),
    };
    event.insert("delta".to_owned(), json!(delta));
    for key in ["text", "content", "full"] {
        if let Some(value) = message.get(key) {
            event.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(event)
}

/// `unchangedDisplay`: whether `update` left the displayed message as it was.
#[must_use]
pub fn unchanged_display(previous: Option<&Value>, message: &Value, update: &Value) -> bool {
    let same_opt = |left: Option<&Value>, right: Option<&Value>| match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => same_json(a, b),
        _ => false,
    };
    !is_displayed_text_delta(Some(message), update)
        && previous.is_some()
        && previous.and_then(|p| p.get("text")) == message.get("text")
        && same_opt(previous.and_then(|p| p.get("full")), message.get("full"))
        && same_opt(
            previous.and_then(|p| p.get("content")),
            message.get("content"),
        )
}
