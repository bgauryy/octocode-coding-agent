//! A reply's blocks around its tool calls. Tool calls draw as their own rows, placed by the wire order of the call, so
//! what a reply says after a call (`thinking → call → thinking → call → text`) is its own cell, placed after that
//! call's row: the reply cell draws the blocks before its first call, and one segment cell per later run of blocks
//! draws the rest. A segment is a copy of the reply named `<reply id>#after:<tool call id>`.

use std::ops::Range;
use std::sync::Arc;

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
        ContentBlock::Thinking(thought) => {
            thought.redacted != Some(true) && !thought.text.trim().is_empty()
        }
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

/// One segment's slice of a split assistant reply's `ContentBlock`s.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SegmentPlan {
    pub call_id: String,
    pub segment_id: String,
    pub range: Range<usize>,
    pub is_last: bool,
}

/// Shared `ContentBlock` view owned by a segment cell so `MessageDelta` after tool calls performs zero full
/// `Message` clones and leaves earlier settled segments untouched.
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentView {
    pub blocks: Arc<Vec<ContentBlock>>,
    pub range: Range<usize>,
    pub is_last: bool,
}

impl SegmentView {
    pub fn slice(&self) -> &[ContentBlock] {
        self.blocks.get(self.range.clone()).unwrap_or(&[])
    }
}

/// Plans the segments of an assistant `message` without cloning `Message` or `ContentBlock`s: each range covers
/// the blocks after a run of tool calls that contain at least one drawing block.
pub fn plan(message: &Message) -> Vec<SegmentPlan> {
    if message.role != "assistant" || head_len(message).is_none() {
        return Vec::new();
    }
    let Some(content) = message.content.as_ref() else {
        return Vec::new();
    };
    let mut runs: Vec<(String, Range<usize>)> = Vec::new();
    let mut call: Option<String> = None;
    for (idx, block) in content.iter().enumerate() {
        match block {
            ContentBlock::ToolCall(tool) => {
                call = Some(tool.tool_call_id.clone());
                if runs
                    .last()
                    .is_some_and(|(_, range)| range.start == range.end)
                {
                    runs.pop();
                }
                runs.push((tool.tool_call_id.clone(), idx + 1..idx + 1));
            }
            _ => {
                if let (Some(_), Some((_, range))) = (&call, runs.last_mut()) {
                    if range.start == range.end {
                        *range = idx..idx + 1;
                    } else {
                        range.end = idx + 1;
                    }
                }
            }
        }
    }
    runs.retain(|(_, range)| content[range.clone()].iter().any(draws));
    let last = runs.len().saturating_sub(1);
    runs.into_iter()
        .enumerate()
        .map(|(index, (call_id, range))| SegmentPlan {
            segment_id: segment_id(&message.id, &call_id),
            call_id,
            is_last: index == last && range.end == content.len(),
            range,
        })
        .collect()
}

/// Builds a lightweight `Message` metadata stub for a segment cell without cloning the parent's `content` or `text`.
pub fn segment_stub(message: &Message, plan: &SegmentPlan, blocks: &[ContentBlock]) -> Message {
    let text = blocks
        .iter()
        .map(ContentBlock::plain_text)
        .collect::<Vec<_>>()
        .join("\n");
    Message {
        id: plan.segment_id.clone(),
        role: message.role.clone(),
        text,
        complete: if plan.is_last { message.complete } else { true },
        order: message.order,
        content: None,
        full: None,
        status: if plan.is_last {
            message.status.clone()
        } else {
            Some(MessageStatus::Completed)
        },
        timestamp: message.timestamp,
        duration_ms: None,
        provider: None,
        model: None,
        response_id: None,
        stop_reason: if plan.is_last {
            message.stop_reason.clone()
        } else {
            None
        },
        error_message: if plan.is_last {
            message.error_message.clone()
        } else {
            None
        },
        error_kind: if plan.is_last {
            message.error_kind.clone()
        } else {
            None
        },
        retried: message.retried,
        usage: None,
        tool_call_id: None,
        custom_type: None,
        display: message.display,
        details: None,
        origin: None,
        label: None,
        collapse: None,
        tone: None,
        cards: None,
    }
}
