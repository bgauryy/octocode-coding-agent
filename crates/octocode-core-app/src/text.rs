//! Display text bounds from `packages/contracts/src/stream.ts` and `content.ts`. Lengths are UTF-16 code units, as
//! JavaScript string lengths and slices are.

use serde_json::Value;

/// Message text keeps this many characters, start and end (`OUTPUT_CHARS`).
pub const OUTPUT_CHARS: usize = 16_000;
const HEAD_CHARS: usize = 4_000;
pub(crate) const PREVIEW_CHARS: usize = 4_000;
const PREVIEW_HEAD: usize = 2_000;
const PREVIEW_TAIL: usize = 1_900;
const PREVIEW_MARKER: &str = "\n… [Full content available]\n";

/// The UTF-16 length of `text`; an ASCII text needs no counting.
pub(crate) fn units(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

pub(crate) fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// A slice of UTF-16 units back as text; a surrogate split by the cut becomes U+FFFD, where JS keeps the lone half.
pub(crate) fn from_utf16(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `previewText`: the text whole up to the preview size, else its start and end around a marker.
#[must_use]
pub fn preview_text(text: &str) -> (String, bool) {
    if units(text) <= PREVIEW_CHARS {
        return (text.to_owned(), false);
    }
    let units = utf16(text);
    let head = from_utf16(&units[..PREVIEW_HEAD]);
    let tail = from_utf16(&units[units.len() - PREVIEW_TAIL..]);
    (format!("{head}{PREVIEW_MARKER}{tail}"), true)
}

/// `appendPreviewText`: the displayed text after `delta` is appended to the text `current` shows. `None` when
/// `current` is a preview whose shape the sender did not keep.
#[must_use]
pub fn append_preview_text(current: &str, previewed: bool, delta: &str) -> Option<(String, bool)> {
    if !previewed {
        return Some(preview_text(&format!("{current}{delta}")));
    }
    // The head and the tail are ASCII, as is the delta: one byte of them is one UTF-16 unit, so the cut needs no
    // transcoding of the preview for every delta.
    let marker_end = PREVIEW_HEAD + PREVIEW_MARKER.len();
    if current.len() == marker_end + PREVIEW_TAIL
        && delta.is_ascii()
        && current.is_char_boundary(PREVIEW_HEAD)
        && current[..PREVIEW_HEAD].is_ascii()
        && current[marker_end..].is_ascii()
        && current[PREVIEW_HEAD..marker_end] == *PREVIEW_MARKER
    {
        let tail = &current[marker_end..];
        let mut text = String::with_capacity(current.len());
        text.push_str(&current[..marker_end]);
        if delta.len() < PREVIEW_TAIL {
            text.push_str(&tail[delta.len()..]);
            text.push_str(delta);
        } else {
            text.push_str(&delta[delta.len() - PREVIEW_TAIL..]);
        }
        return Some((text, true));
    }
    let units = utf16(current);
    let marker = utf16(PREVIEW_MARKER);
    let tail_start = PREVIEW_HEAD + marker.len();
    if units.len() != tail_start + PREVIEW_TAIL || units[PREVIEW_HEAD..tail_start] != marker[..] {
        return None;
    }
    let mut tail = units[tail_start..].to_vec();
    tail.extend(delta.encode_utf16());
    let keep = tail.len().saturating_sub(PREVIEW_TAIL);
    let mut text = units[..tail_start].to_vec();
    text.extend_from_slice(&tail[keep..]);
    Some((from_utf16(&text), true))
}

/// The first `count` UTF-16 units of `text` (`text.slice(0, count)`).
#[must_use]
pub fn utf16_prefix(text: &str, count: usize) -> String {
    if text.len() <= count {
        return text.to_owned();
    }
    let units: Vec<u16> = text.encode_utf16().take(count).collect();
    if units.len() < count {
        return text.to_owned();
    }
    from_utf16(&units)
}

const VIEW_DELTA_CHARS: usize = 64_000;

/// `viewDelta`: a delta as a view shows it, its end when it is very long.
#[must_use]
pub fn view_delta(delta: &str) -> String {
    let units = utf16(delta);
    if units.len() <= VIEW_DELTA_CHARS {
        return delta.to_owned();
    }
    format!(
        "[{} characters not shown here; the transcript has them]\n{}",
        units.len() - VIEW_DELTA_CHARS,
        from_utf16(&units[units.len() - VIEW_DELTA_CHARS..])
    )
}

/// `keepEnds`: the text whole up to `max`, else its start and end around a marker that counts what was left out.
#[must_use]
pub fn keep_ends(text: &str, max: usize) -> String {
    if units(text) <= max {
        return text.to_owned();
    }
    let units = utf16(text);
    let marker = |omitted: usize| format!("\n… [{omitted} characters omitted] …\n");
    let tail = max.saturating_sub(HEAD_CHARS + utf16(&marker(units.len())).len());
    let omitted = units.len() - HEAD_CHARS - tail;
    format!(
        "{}{}{}",
        from_utf16(&units[..HEAD_CHARS]),
        marker(omitted),
        from_utf16(&units[units.len() - tail..])
    )
}

fn string_at<'a>(block: &'a Value, key: &str) -> Option<&'a str> {
    block.get(key).and_then(Value::as_str)
}

/// `applicationContentText`: the displayed blocks' text, one per line.
#[must_use]
pub fn content_text(content: &[Value]) -> String {
    let line = |block: &Value| -> String {
        let text = string_at(block, "text").unwrap_or("");
        let or = |fallback: String| {
            if text.is_empty() {
                fallback
            } else {
                text.to_owned()
            }
        };
        match string_at(block, "type").unwrap_or("") {
            "text" => text.to_owned(),
            "thinking" if block.get("redacted") == Some(&Value::Bool(true)) => {
                "[Reasoning redacted]".to_owned()
            }
            "thinking" => text.to_owned(),
            "image" => {
                let asset = block.get("asset").unwrap_or(&Value::Null);
                let name = string_at(asset, "name")
                    .or_else(|| string_at(asset, "mimeType"))
                    .unwrap_or("");
                format!("[Image: {name}]")
            }
            "media" => format!(
                "[Media: {}]",
                string_at(block, "name")
                    .or_else(|| string_at(block, "mimeType"))
                    .unwrap_or("")
            ),
            "resource" => or(format!(
                "[Resource: {}]",
                string_at(block, "name")
                    .or_else(|| string_at(block, "uri"))
                    .unwrap_or("")
            )),
            "toolCall" => format!("[Tool call: {}]", string_at(block, "name").unwrap_or("")),
            "unsupported" => or(format!(
                "[Unsupported content: {}]",
                string_at(block, "providerType").unwrap_or("")
            )),
            _ => String::new(),
        }
    };
    content.iter().map(line).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
thread_local! {
    /// How many times `message_text` rebuilt a message's text on this thread.
    pub static REBUILDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// `applicationMessageText`: a message's display text, bounded to `OUTPUT_CHARS`.
#[must_use]
pub fn message_text(content: &[Value]) -> String {
    #[cfg(test)]
    REBUILDS.with(|count| count.set(count.get() + 1));
    keep_ends(&content_text(content), OUTPUT_CHARS)
}
