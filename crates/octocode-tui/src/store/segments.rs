//! A reply's blocks around its tool calls. Tool calls draw as their own rows, placed by the wire order of the call, so
//! what a reply says after a call (`thinking → call → thinking → call → text`) is its own cell, placed after that
//! call's row: the reply cell draws the blocks before its first call, and one segment cell per later run of blocks
//! draws the rest. A segment is a copy of the reply named `<reply id>#after:<tool call id>`.

use crate::protocol::{ContentBlock, Message, MessageStatus};

const MARK: &str = "#after:";

/// The id of the segment that follows tool call `call_id` of reply `message_id`.
pub fn segment_id(message_id: &str, call_id: &str) -> String {
    format!("{message_id}{MARK}{call_id}")
}

/// The id of the reply a cell's message belongs to: a segment's reply, else `id` itself. Marks that belong to the reply
/// (retried after an error) are kept under this id.
pub fn base_id(id: &str) -> &str {
    id.split_once(MARK).map_or(id, |(reply, _)| reply)
}

/// Whether `id` names a segment, and the tool call it follows.
pub fn segment_call(id: &str) -> Option<&str> {
    id.split_once(MARK).map(|(_, call)| call)
}

/// Whether `block` draws something in the reply (a tool call draws as its own row; blank text draws nothing).
fn draws(block: &ContentBlock) -> bool {
    match block {
        ContentBlock::ToolCall(_) => false,
        ContentBlock::Text(text) => !text.text.trim().is_empty(),
        ContentBlock::Thinking(thought) => !thought.text.trim().is_empty(),
        _ => true,
    }
}

/// How many blocks the reply cell itself draws when something draws after one of its tool calls: the blocks before
/// the first call that has such content after it. `None` when the reply is not split.
pub fn head_len(message: &Message) -> Option<usize> {
    if message.full.is_some() {
        return None;
    }
    let content = message.content.as_ref()?;
    let mut first_call = None;
    for (index, block) in content.iter().enumerate() {
        if matches!(block, ContentBlock::ToolCall(_)) {
            first_call.get_or_insert(index);
        } else if draws(block) && first_call.is_some() {
            return first_call;
        }
    }
    None
}

/// The segments of an assistant `message`, in order: the blocks after each run of tool calls, with the id of that
/// run's last call. Only the last segment keeps the reply's streaming state and how it ended.
pub fn split(message: &Message) -> Vec<(String, Message)> {
    if message.role != "assistant" || head_len(message).is_none() {
        return Vec::new();
    }
    let mut runs: Vec<(String, Vec<ContentBlock>)> = Vec::new();
    let mut call: Option<String> = None;
    for block in message.content.iter().flatten() {
        match block {
            ContentBlock::ToolCall(tool) => {
                call = Some(tool.tool_call_id.clone());
                if runs.last().is_some_and(|(_, blocks)| blocks.is_empty()) {
                    runs.pop();
                }
                runs.push((tool.tool_call_id.clone(), Vec::new()));
            }
            other => {
                if let (Some(_), Some((_, blocks))) = (&call, runs.last_mut()) {
                    blocks.push(other.clone());
                }
            }
        }
    }
    runs.retain(|(_, blocks)| blocks.iter().any(draws));
    let last = runs.len().saturating_sub(1);
    runs.into_iter()
        .enumerate()
        .map(|(index, (call, blocks))| {
            let mut segment = message.clone();
            segment.id = segment_id(&message.id, &call);
            segment.text = blocks
                .iter()
                .map(ContentBlock::plain_text)
                .collect::<Vec<_>>()
                .join("\n");
            segment.content = Some(blocks);
            if index != last {
                segment.complete = true;
                segment.status = Some(MessageStatus::Completed);
                segment.stop_reason = None;
                segment.error_message = None;
                segment.error_kind = None;
            }
            (call, segment)
        })
        .collect()
}
