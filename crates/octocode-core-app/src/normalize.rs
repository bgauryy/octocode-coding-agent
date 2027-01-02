//! A session message in its displayed form: `normalizeApplicationMessage`, `normalizeApplicationContent` and
//! `applyMessageFields` (`packages/coding-agent/src/core/application/normalize.ts`, `normalize-fields.ts`). Keys are
//! inserted in the order the TypeScript builds them, so the encoded value is the same text.

use crate::assets::AssetError;
use crate::credential::is_credential_error;
use crate::summary::compaction_summary_text;
use crate::text::{message_text, preview_text};
use octocode_core_session::js_json::{to_js_json, utf16_len};
use serde_json::{Map, Value, json};

/// The largest serialized settled message kept inline (`MESSAGE_CHARS`).
const MESSAGE_CHARS: usize = 60_000;
/// A streaming text or thinking message keeps previews inline up to this (`STREAM_MESSAGE_CHARS`).
const STREAM_MESSAGE_CHARS: usize = 240_000;

/// The display asset store (`ApplicationAssets.put`): keeps `data` and returns its asset descriptor.
pub trait Assets {
    /// `encoding` is `utf8` or `base64`; `slot` names a streaming value replaced in place.
    fn put(
        &mut self,
        data: &str,
        mime_type: &str,
        encoding: &str,
        name: Option<&str>,
        slot: Option<&str>,
    ) -> Result<Value, AssetError>;

    /// `ApplicationAssets.append`: extends the text `put` stored under `slot`, the result equal to putting the whole
    /// text. `None` when the slot holds no text to extend: put the whole text then.
    fn append(&mut self, _slot: &str, _data: &str) -> Result<Option<Value>, AssetError> {
        Ok(None)
    }

    /// A completed output file of the host (`ApplicationAssets.putOutputFile`): the host reads it when asked.
    fn put_output_file(
        &mut self,
        _path: &str,
        _size: u64,
        _slot: &str,
    ) -> Result<Value, AssetError> {
        Err(AssetError("The store holds no host files".to_owned()))
    }

    /// The text of the utf8 asset stored under `id`.
    fn text(&self, _id: &str) -> Option<String> {
        None
    }

    /// Borrows the resident utf8 text stored under `id` without cloning when kept in memory.
    fn text_ref(&self, _id: &str) -> Option<&str> {
        None
    }
}

/// A message this port cannot display yet: the caller must not show a guess.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unported(pub std::borrow::Cow<'static, str>);

impl Unported {
    #[must_use]
    pub const fn new(what: &'static str) -> Self {
        Self(std::borrow::Cow::Borrowed(what))
    }
}

/// A refused asset stops the projection of the message that needs it.
impl From<AssetError> for Unported {
    fn from(error: AssetError) -> Self {
        Self(std::borrow::Cow::Owned(error.0))
    }
}

pub(crate) fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn object(entries: Vec<(&str, Value)>) -> Value {
    Value::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

/// `preview`: the displayed text, and the whole text as an asset when the preview cut it.
fn preview(
    map: &mut Map<String, Value>,
    text: &str,
    assets: &mut dyn Assets,
    slot: Option<&str>,
) -> Result<(), AssetError> {
    let (shown, previewed) = preview_text(text);
    map.insert("text".to_owned(), Value::String(shown));
    if previewed {
        map.insert(
            "full".to_owned(),
            assets.put(text, "text/plain", "utf8", None, slot)?,
        );
    }
    Ok(())
}

/// `annotations`: the citation marks of a text block, known fields only.
pub(crate) fn annotations(value: Option<&Value>) -> Option<Value> {
    let items = value?.as_array()?;
    let marks = items.iter().filter_map(|item| {
        let kind = str_at(item, "type")?;
        let mut mark = Map::new();
        mark.insert("type".to_owned(), json!(kind));
        for key in ["title", "url", "text", "fileId"] {
            if let Some(text) = str_at(item, key) {
                mark.insert(key.to_owned(), json!(text));
            }
        }
        for key in [
            "startIndex",
            "endIndex",
            "documentIndex",
            "startPage",
            "endPage",
        ] {
            if let Some(number) = item.get(key).filter(|number| number.is_number()) {
                mark.insert(key.to_owned(), number.clone());
            }
        }
        Some(Value::Object(mark))
    });
    Some(Value::Array(marks.collect()))
}

const THINKING_SIGNATURE_TAG: &[u8] = b"B\x08thinking\x12";
const NARRATION_SIGNATURE_TAG: &[u8] = b"B\x09narration\x12";

#[derive(Clone, Copy, PartialEq, Eq)]
enum SignatureChannel {
    Thinking,
    Narration,
}

fn b64_sextet(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn signature_channel(signature: Option<&str>) -> Option<SignatureChannel> {
    let sig = signature?.as_bytes();
    if sig.len() < 16 {
        return None;
    }
    let mut out = [0u8; 48];
    let mut len = 0usize;
    for chunk in sig[..sig.len().min(64)].chunks_exact(4) {
        let (Some(a), Some(b)) = (b64_sextet(chunk[0]), b64_sextet(chunk[1])) else {
            break;
        };
        out[len] = (a << 2) | (b >> 4);
        len += 1;
        if chunk[2] == b'=' {
            break;
        }
        let Some(c) = b64_sextet(chunk[2]) else {
            break;
        };
        out[len] = (b << 4) | (c >> 2);
        len += 1;
        if chunk[3] == b'=' {
            break;
        }
        let Some(d) = b64_sextet(chunk[3]) else {
            break;
        };
        out[len] = (c << 6) | d;
        len += 1;
    }
    let decoded = &out[..len];
    if decoded
        .windows(NARRATION_SIGNATURE_TAG.len())
        .any(|w| w == NARRATION_SIGNATURE_TAG)
    {
        return Some(SignatureChannel::Narration);
    }
    if decoded
        .windows(THINKING_SIGNATURE_TAG.len())
        .any(|w| w == THINKING_SIGNATURE_TAG)
    {
        return Some(SignatureChannel::Thinking);
    }
    None
}

pub(crate) fn is_narration_thinking_block(blocks: &[Value], index: usize) -> bool {
    let Some(block) = blocks.get(index) else {
        return false;
    };
    if str_at(block, "type") != Some("thinking")
        || block.get("redacted") == Some(&Value::Bool(true))
    {
        return false;
    }
    match signature_channel(str_at(block, "thinkingSignature")) {
        Some(SignatureChannel::Narration) => return true,
        Some(SignatureChannel::Thinking) => return false,
        None => {}
    }
    if index == 0 {
        return false;
    }
    let prev = &blocks[index - 1];
    str_at(prev, "type") == Some("thinking")
        && signature_channel(str_at(prev, "thinkingSignature")) == Some(SignatureChannel::Thinking)
}

pub(crate) fn displayed_block_type(blocks: &[Value], index: usize) -> Option<&str> {
    let block = blocks.get(index)?;
    let kind = str_at(block, "type")?;
    Some(if is_narration_thinking_block(blocks, index) {
        "text"
    } else {
        kind
    })
}

fn content_block(
    blocks: &[Value],
    index: usize,
    id: &str,
    assets: &mut dyn Assets,
    slot: Option<&str>,
) -> Result<Value, AssetError> {
    let block = &blocks[index];
    let mut map = Map::new();
    map.insert("id".to_owned(), json!(id));
    let text = |key: &str| str_at(block, key).unwrap_or("").to_owned();
    match str_at(block, "type").unwrap_or("") {
        "text" => {
            map.insert("type".to_owned(), json!("text"));
            preview(&mut map, &text("text"), assets, slot)?;
            if let Some(marks) = annotations(block.get("annotations")) {
                map.insert("annotations".to_owned(), marks);
            }
        }
        "thinking" => {
            if is_narration_thinking_block(blocks, index) {
                map.insert("type".to_owned(), json!("text"));
                preview(&mut map, &text("thinking"), assets, slot)?;
            } else {
                map.insert("type".to_owned(), json!("thinking"));
                preview(&mut map, &text("thinking"), assets, slot)?;
                if block.get("redacted") == Some(&Value::Bool(true)) {
                    map.insert("redacted".to_owned(), json!(true));
                }
            }
        }
        "image" => match (str_at(block, "data"), str_at(block, "mimeType")) {
            (Some(data), Some(mime)) => {
                map.insert("type".to_owned(), json!("image"));
                let asset = assets.put(data, mime, "base64", str_at(block, "name"), slot)?;
                map.insert("asset".to_owned(), asset);
            }
            _ => {
                map.insert("type".to_owned(), json!("unsupported"));
                map.insert("providerType".to_owned(), json!("image"));
                map.insert("text".to_owned(), json!("Image data unavailable"));
            }
        },
        "media" => {
            let mime = str_at(block, "mimeType").unwrap_or("application/octet-stream");
            map.insert("type".to_owned(), json!("media"));
            map.insert("mimeType".to_owned(), json!(mime));
            if let Some(data) = str_at(block, "data") {
                let asset = assets.put(data, mime, "base64", str_at(block, "name"), slot)?;
                map.insert("asset".to_owned(), asset);
            }
            for key in ["uri", "name"] {
                if let Some(value) = str_at(block, key) {
                    map.insert(key.to_owned(), json!(value));
                }
            }
        }
        "document" => {
            map.insert("type".to_owned(), json!("media"));
            map.insert(
                "mimeType".to_owned(),
                json!(str_at(block, "mimeType").unwrap_or("application/pdf")),
            );
            if let Some(name) = str_at(block, "name") {
                map.insert("name".to_owned(), json!(name));
            }
        }
        "resource" => {
            map.insert("type".to_owned(), json!("resource"));
            map.insert("uri".to_owned(), json!(text("uri")));
            for key in ["mimeType", "name"] {
                if let Some(value) = str_at(block, key) {
                    map.insert(key.to_owned(), json!(value));
                }
            }
            if let Some(body) = str_at(block, "text") {
                preview(&mut map, body, assets, slot)?;
            }
        }
        "toolCall" => {
            map.insert("type".to_owned(), json!("toolCall"));
            map.insert(
                "toolCallId".to_owned(),
                json!(str_at(block, "id").unwrap_or(id)),
            );
            map.insert(
                "name".to_owned(),
                json!(str_at(block, "name").unwrap_or("unknown")),
            );
            let arguments = block
                .get("arguments")
                .filter(|value| !value.is_null())
                .cloned();
            map.insert(
                "arguments".to_owned(),
                arguments.unwrap_or_else(|| json!({})),
            );
        }
        _ => {
            let kind = str_at(block, "type");
            let provider = str_at(block, "providerType").or(kind).unwrap_or("unknown");
            map.insert("type".to_owned(), json!("unsupported"));
            map.insert("providerType".to_owned(), json!(provider));
            let shown = str_at(block, "text").map_or_else(
                || format!("Unsupported content: {}", kind.unwrap_or("unknown")),
                str::to_owned,
            );
            preview(&mut map, &shown, assets, slot)?;
        }
    }
    Ok(Value::Object(map))
}

/// `normalizeApplicationContent`: every block in its displayed form, ids `<owner>:<index>`.
pub fn normalize_content(
    value: Option<&Value>,
    owner: &str,
    assets: &mut dyn Assets,
    streaming: bool,
) -> Result<Vec<Value>, AssetError> {
    let blocks = match value {
        Some(Value::String(text)) => vec![json!({ "type": "text", "text": text })],
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    (0..blocks.len())
        .map(|index| {
            let id = format!("{owner}:{index}");
            let slot = streaming.then_some(id.as_str());
            content_block(&blocks, index, &id, assets, slot)
        })
        .collect::<Result<_, _>>()
}

/// `applyMessageFields`: the fields a message shows besides its content and status.
pub(crate) fn apply_message_fields(
    source: &Value,
    message: &mut Map<String, Value>,
) -> Result<(), Unported> {
    for key in [
        "provider",
        "model",
        "responseId",
        "stopReason",
        "errorMessage",
        "toolCallId",
        "customType",
    ] {
        if let Some(text) = str_at(source, key) {
            message.insert(key.to_owned(), json!(text));
        }
    }
    let failed = message.get("stopReason") == Some(&json!("error"));
    if failed
        && message
            .get("errorMessage")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.is_empty())
    {
        let kind = match str_at(source, "errorKind") {
            Some("auth") => "credential",
            Some(
                kind @ ("rate_limit" | "quota" | "overloaded" | "invalid_request"
                | "context_overflow"),
            ) => kind,
            // Sessions written before kinds existed: a refused credential is still recognised from its text.
            _ if is_credential_error(
                message
                    .get("errorMessage")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            ) =>
            {
                "credential"
            }
            _ => "",
        };
        if !kind.is_empty() {
            message.insert("errorKind".to_owned(), json!(kind));
        }
    }
    if source.get("retried") == Some(&Value::Bool(true)) {
        message.insert("retried".to_owned(), json!(true));
    }
    for key in ["timestamp", "durationMs"] {
        if let Some(number) = source.get(key).filter(|number| number.is_number()) {
            message.insert(key.to_owned(), number.clone());
        }
    }
    if let Some(usage) = source.get("usage").filter(|usage| usage.is_object()) {
        message.insert("usage".to_owned(), usage.clone());
    }
    if let Some(details) = source.get("details") {
        message.insert("details".to_owned(), details.clone());
    }
    let detail_keys: &[&str] = match str_at(source, "role") {
        Some("bashExecution") => &[
            "command",
            "exitCode",
            "cancelled",
            "truncated",
            "excludeFromContext",
            "fullOutputPath",
            "fullOutputUnavailable",
            "header",
        ],
        Some("branchSummary") => &["fromId"],
        Some("compactionSummary") => &["tokensBefore"],
        _ => &[],
    };
    if !detail_keys.is_empty() {
        let mut details = Map::new();
        for key in detail_keys {
            if let Some(value) = source.get(*key).filter(|value| !value.is_null()) {
                details.insert((*key).to_owned(), value.clone());
            }
        }
        message.insert("details".to_owned(), Value::Object(details));
    }
    match str_at(source, "role") {
        Some("custom") => {
            let shown = matches!(source.get("display"), Some(Value::Bool(true)))
                || str_at(source, "display") == Some("only");
            message.insert("display".to_owned(), json!(shown));
        }
        Some("system") => {
            message.insert("display".to_owned(), json!(false));
        }
        _ => {}
    }
    Ok(())
}

/// `inlineMessageLimit`.
pub(crate) fn inline_limit(content: &[Value], complete: bool) -> usize {
    if complete {
        return MESSAGE_CHARS;
    }
    let fixed: Vec<Value> = content
        .iter()
        .filter(|block| !matches!(str_at(block, "type"), Some("text" | "thinking")))
        .cloned()
        .collect();
    if !fixed.is_empty() && utf16_len(&to_js_json(&Value::Array(fixed))) > MESSAGE_CHARS {
        MESSAGE_CHARS
    } else {
        STREAM_MESSAGE_CHARS
    }
}

/// The blocks of a user shell command: the command, its output and, when the output was cut, why the whole is missing.
/// The complete output of a cut command is read from a file only by the process that wrote it, so after a restart (and
/// here) only the recorded or trimmed output shows.
fn shell_content(source: &Value) -> Value {
    let command = str_at(source, "command").unwrap_or("");
    // The host reads its own spill files (it alone may) and hands the complete output over: `fullOutput` is the whole
    // text, `fullOutputText` the text of a long spill shown by its ends, whose file is `fullOutputFile`.
    let recorded = str_at(source, "fullOutput").or_else(|| str_at(source, "fullOutputText"));
    let output = recorded.or_else(|| str_at(source, "output")).unwrap_or("");
    let mut blocks = vec![
        json!({ "type": "text", "text": format!("$ {command}") }),
        json!({ "type": "text", "text": output }),
    ];
    if source.get("truncated") == Some(&Value::Bool(true)) && recorded.is_none() {
        let path = str_at(source, "fullOutputPath").filter(|path| !path.is_empty());
        let text = match (str_at(source, "fullOutputUnavailable"), path) {
            (Some(text), _) => text.to_owned(),
            (None, Some(path)) => {
                format!("The displayed output is truncated; the full output was saved at {path}")
            }
            (None, None) => {
                "Full shell output is unavailable; the displayed output is truncated".to_owned()
            }
        };
        blocks.push(json!({ "type": "unsupported", "providerType": "shell-output-unavailable", "text": text }));
    }
    Value::Array(blocks)
}

/// `normalizeApplicationMessage` for a message with id `id`. A message still streaming has `stopReason: "pending"`.
pub fn normalize_message(
    source: &Value,
    id: &str,
    assets: &mut dyn Assets,
) -> Result<Value, Unported> {
    let role = str_at(source, "role");
    let stop_reason = str_at(source, "stopReason");
    let complete = stop_reason != Some("pending");
    let shell = (role == Some("bashExecution")).then(|| shell_content(source));
    // A compaction summary is written for the model: the view shows what the terminal does.
    let compaction = (role == Some("compactionSummary"))
        .then(|| str_at(source, "summary"))
        .flatten()
        .map(|summary| {
            let tokens = source
                .get("tokensBefore")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            Value::String(compaction_summary_text(summary, tokens))
        });
    let body = shell.or(compaction).or_else(|| {
        ["content", "summary", "output"]
            .iter()
            .find_map(|key| source.get(*key).filter(|value| !value.is_null()).cloned())
    });
    let mut content = normalize_content(body.as_ref(), id, assets, !complete)?;
    if let Some(file) = source
        .get("fullOutputFile")
        .filter(|_| role == Some("bashExecution"))
        && let (Some(path), Some(size)) = (
            str_at(file, "path"),
            file.get("size").and_then(Value::as_u64),
        )
        && let Some(block) = content
            .get_mut(1)
            .filter(|block| str_at(block, "type") == Some("text"))
    {
        // The output block of a long spill holds the preview; the whole is read from the file when asked for.
        let full = assets.put_output_file(path, size, &format!("{id}:shell-output"))?;
        block["full"] = full;
    }
    let is_error = source.get("isError") == Some(&Value::Bool(true));
    let shell_cancelled =
        role == Some("bashExecution") && source.get("cancelled") == Some(&Value::Bool(true));
    let shell_failed = role == Some("bashExecution")
        && source
            .get("exitCode")
            .and_then(Value::as_f64)
            .is_some_and(|code| code != 0.0);
    let status = match () {
        () if !complete => "streaming",
        () if stop_reason == Some("aborted") || shell_cancelled => "aborted",
        () if stop_reason == Some("error") || is_error || shell_failed => "failed",
        () if stop_reason == Some("length") => "interrupted",
        () => "completed",
    };
    let mut message = Map::new();
    message.insert("id".to_owned(), json!(id));
    message.insert("role".to_owned(), json!(role.unwrap_or("custom")));
    let text = message_text(&content);
    message.insert("content".to_owned(), Value::Array(content));
    message.insert("text".to_owned(), json!(text));
    message.insert("complete".to_owned(), json!(complete));
    message.insert("status".to_owned(), json!(status));
    apply_message_fields(source, &mut message)?;
    if message.contains_key("retried") && message.get("status") == Some(&json!("failed")) {
        message.insert("status".to_owned(), json!("completed"));
    }
    let value = Value::Object(message);
    let serialized = to_js_json(&value);
    let blocks = value
        .get("content")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    if utf16_len(&serialized) <= inline_limit(blocks, complete) {
        return Ok(value);
    }
    // The slim form keeps the small identity fields views place and label the message by; the rest is an asset.
    let mut slim = Map::new();
    for key in ["id", "role", "complete", "status", "display"] {
        if let Some(field) = value.get(key) {
            slim.insert(key.to_owned(), field.clone());
        }
    }
    for key in [
        "provider",
        "model",
        "responseId",
        "stopReason",
        "toolCallId",
        "customType",
        "timestamp",
        "durationMs",
    ] {
        if let Some(field) = value.get(key) {
            slim.insert(key.to_owned(), field.clone());
        }
    }
    if let Some(error) = value
        .get("errorMessage")
        .filter(|error| error.as_str().is_some_and(|text| utf16_len(text) <= 1000))
    {
        slim.insert("errorMessage".to_owned(), error.clone());
    }
    for key in ["errorKind", "retried"] {
        if let Some(field) = value.get(key) {
            slim.insert(key.to_owned(), field.clone());
        }
    }
    slim.insert("text".to_owned(), json!("[Full message available]"));
    let full_id = format!("{id}:full");
    slim.insert(
        "content".to_owned(),
        json!([object(vec![
            ("id", json!(full_id)),
            ("type", json!("unsupported")),
            ("providerType", json!("large-message")),
            ("text", json!("Full message available")),
        ])]),
    );
    let slot = (stop_reason == Some("pending")).then_some(full_id.as_str());
    slim.insert(
        "full".to_owned(),
        assets.put(&serialized, "application/json", "utf8", None, slot)?,
    );
    Ok(Value::Object(slim))
}
