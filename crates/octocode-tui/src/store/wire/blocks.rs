//! Append-only deltas (`stream.ts`), measured in UTF-16 code units like JavaScript.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Append-only deltas (`stream.ts`), measured in UTF-16 code units like JavaScript
// ---------------------------------------------------------------------------------------------------------------

/// `applicationMessageText`.
pub(super) fn message_text(content: &[ContentBlock]) -> String {
    let joined = content
        .iter()
        .map(ContentBlock::plain_text)
        .collect::<Vec<_>>()
        .join("\n");
    keep_ends(&joined, OUTPUT_CHARS)
}

/// `appendApplicationMessage`, in place: `None` (and the message untouched) when it does not hold the block in the
/// state the sender assumed. The work is the delta plus the one block's preview bound, never the message's history.
pub(super) fn append_block(message: &mut Message, append: &BlockAppend, delta: &str) -> Option<()> {
    if message.full.is_some() {
        return None;
    }
    let content = message.content.as_mut()?;
    let last = content.len().checked_sub(1)?;
    let block = content.get_mut(append.index)?;
    let (text, full) = match block {
        ContentBlock::Text(block) => (&mut block.text, &mut block.full),
        ContentBlock::Thinking(block) if block.redacted != Some(true) => {
            (&mut block.text, &mut block.full)
        }
        _ => return None,
    };
    if text_units(text) != append.length {
        return None;
    }
    let was_previewed = full.is_some();
    let old_len = text.len();
    // Only a message text that is the blocks' join (as the host sends it) can be extended at its tail.
    let joined =
        message.text.ends_with(text.as_str()) && (last > 0 || message.text.len() == old_len);
    let fits = !was_previewed && text_units(text) + text_units(delta) <= PREVIEW_UNITS;
    let previewed = if fits {
        text.push_str(delta);
        false
    } else {
        let (next_text, previewed) = append_preview_text(text, was_previewed, delta)?;
        if previewed && append.full.is_none() {
            return None;
        }
        *text = next_text;
        previewed
    };
    *full = if previewed { append.full.clone() } else { None };
    let new_block_text = &*text;
    // The message text is the blocks' text joined by lines; while it is not cut and the changed block is the last
    // one, only that tail changes.
    let tail_only = append.index == last && message.text.len() < OUTPUT_CHARS - 1_000 && joined;
    if tail_only {
        message.text.truncate(message.text.len() - old_len);
        message.text.push_str(new_block_text);
        if message.text.len() < OUTPUT_CHARS {
            return Some(());
        }
    }
    message.text = message_text(content);
    Some(())
}

/// A displayed block's longest whole text, in UTF-16 units (`previewText`).
pub(super) const PREVIEW_UNITS: usize = 4_000;

/// The UTF-16 length of `text`; an ASCII text needs no counting.
fn text_units(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        js_length(text)
    }
}
