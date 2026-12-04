//! How a bash result is stored in a session file (`stored-result.ts`): the copies of its output become references.
//! `details.output` and `structuredContent.output` that are spans of the content text become `outputAt: [start, length]`
//! (UTF-16 units), and `structuredContent.output` that is what the saved full output file reads back as becomes
//! `outputFile: <path>`.

use crate::js_json::utf16_len;
use serde_json::{Map, Value, json};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

/// Most bytes of `structuredContent.output` that programmatic callers receive.
const STRUCTURED_OUTPUT_MAX_BYTES: u64 = 1024 * 1024;
/// Outputs shorter than this stay inline: a reference would save little.
const MIN_OUTPUT_CHARS: usize = 64;

fn decode(bytes: &[u8], strip_bom: bool) -> String {
    let text = String::from_utf8_lossy(bytes);
    if strip_bom {
        text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned()
    } else {
        text.into_owned()
    }
}

/// The saved full output as callers that take more than the display receive it (`readSavedOutput`): the whole file, or
/// past `max_bytes` its first and last half around an omission marker. None when the file cannot be read.
fn saved_output(path: &str) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size <= STRUCTURED_OUTPUT_MAX_BYTES {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        return Some(decode(&bytes, true));
    }
    let head_bytes = STRUCTURED_OUTPUT_MAX_BYTES / 2;
    let tail_bytes = STRUCTURED_OUTPUT_MAX_BYTES - head_bytes;
    let mut head = vec![0; usize::try_from(head_bytes).ok()?];
    file.read_exact(&mut head).ok()?;
    file.seek(SeekFrom::Start(size - tail_bytes)).ok()?;
    let mut tail = vec![0; usize::try_from(tail_bytes).ok()?];
    file.read_exact(&mut tail).ok()?;
    // A streaming decode holds back an incomplete trailing sequence of the head.
    let held = match std::str::from_utf8(&head) {
        Err(error) if error.error_len().is_none() => head.len() - error.valid_up_to(),
        _ => 0,
    };
    head.truncate(head.len() - held);
    let skip = tail
        .iter()
        .take_while(|byte| (**byte & 0xc0) == 0x80)
        .count();
    let omitted = size - head_bytes - tail_bytes;
    Some(format!(
        "{}\n\n[... {omitted} bytes omitted ...]\n\n{}",
        decode(&head, true),
        decode(&tail[skip..], false)
    ))
}

/// The one text block of a result's content, which every bash result has.
fn content_text(message: &Map<String, Value>) -> Option<&str> {
    let content = message.get("content")?.as_array()?;
    let [block] = content.as_slice() else {
        return None;
    };
    if block.get("type")?.as_str()? != "text" {
        return None;
    }
    block.get("text")?.as_str()
}

fn span_of(text: Option<&str>, output: Option<&Value>) -> Option<Value> {
    let text = text?;
    let output = output?.as_str()?;
    let length = utf16_len(output);
    if length < MIN_OUTPUT_CHARS {
        return None;
    }
    let at = text.find(output)?;
    Some(json!([utf16_len(&text[..at]), length]))
}

/// `record` with the key `from` renamed to `to` and given `value`, in the same place.
fn replace_key(record: &Map<String, Value>, from: &str, to: &str, value: Value) -> Value {
    Value::Object(
        record
            .iter()
            .map(|(key, kept)| {
                if key == from {
                    (to.to_owned(), value.clone())
                } else {
                    (key.clone(), kept.clone())
                }
            })
            .collect(),
    )
}

fn stored_structured(
    structured: &Map<String, Value>,
    text: Option<&str>,
    full_output_path: Option<&Value>,
) -> Option<Value> {
    let output = structured.get("output");
    // The file first: a result the bash tool built from it refers to it, whether or not its text is also in the content.
    if let (Some(path), Some(Value::String(text_out))) =
        (full_output_path.and_then(Value::as_str), output)
        && saved_output(path).as_deref() == Some(text_out.as_str())
    {
        return Some(replace_key(structured, "output", "outputFile", json!(path)));
    }
    span_of(text, output).map(|span| replace_key(structured, "output", "outputAt", span))
}

/// The stored form of a bash tool result message; the message itself when nothing in it is stored by reference.
#[must_use]
pub fn store_bash_result(message: &Value) -> Value {
    let Some(record) = message.as_object() else {
        return message.clone();
    };
    let text = content_text(record);
    let details = record.get("details").and_then(Value::as_object);
    let structured = record.get("structuredContent").and_then(Value::as_object);
    let mut stored = record.clone();
    if let Some(details) = details
        && let Some(span) = span_of(text, details.get("output"))
    {
        stored.insert(
            "details".to_owned(),
            replace_key(details, "output", "outputAt", span),
        );
    }
    if let Some(structured) = structured
        && structured.contains_key("output")
        && let Some(kept) = stored_structured(
            structured,
            text,
            details.and_then(|each| each.get("fullOutputPath")),
        )
    {
        stored.insert("structuredContent".to_owned(), kept);
    }
    Value::Object(stored)
}
