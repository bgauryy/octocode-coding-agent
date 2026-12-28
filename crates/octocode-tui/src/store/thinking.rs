//! How long each thinking block took: the reducer times a block while its message streams, and the thinking cell
//! reads the total for its header (`Thought for 4s`). After `observeThinking` / `thinkingMs` in
//! `assistant-message.ts`.
//!
//! A block is timed only when it is first seen streaming: one first seen complete (a snapshot after a resume) has no
//! time. The table keeps the newest `MAX_SPANS` blocks.

use std::collections::{HashMap, VecDeque};
use std::sync::OnceLock;
use std::time::Instant;

use crate::protocol::{Asset, ContentBlock, Message, MessageStatus};

/// `MIN_SHOWN_MS`: reasoning shorter than this leaves its time out.
pub const MIN_SHOWN_MS: f64 = 1_000.0;
/// `MAX_SPANS`.
pub const MAX_SPANS: usize = 500;

/// One timed thinking block: when it began, when its text last grew, and when the next block appeared.
#[derive(Debug, Clone, Copy, Default)]
struct Timing {
    chars: usize,
    first: Option<f64>,
    last: Option<f64>,
    end: Option<f64>,
}

/// The timings of the thinking blocks seen so far, by block id, oldest first in `order`.
#[derive(Debug, Clone, Default)]
pub struct ThinkingSpans {
    by_id: HashMap<String, Timing>,
    order: VecDeque<String>,
    pub last_update: Option<Instant>,
}

impl ThinkingSpans {
    /// Notes that block `id` has `chars` of text at `now_ms`. Only a block first seen while `streaming` is timed;
    /// `followed` is true once another block follows it (`observeThinking`).
    pub fn observe(
        &mut self,
        id: &str,
        chars: usize,
        followed: bool,
        now_ms: f64,
        streaming: bool,
    ) {
        if !self.by_id.contains_key(id) {
            let span = Timing {
                chars: 0,
                first: streaming.then_some(now_ms),
                last: streaming.then_some(now_ms),
                end: None,
            };
            self.by_id.insert(id.to_string(), span);
            self.order.push_back(id.to_string());
            if self.order.len() > MAX_SPANS
                && let Some(oldest) = self.order.pop_front()
            {
                self.by_id.remove(&oldest);
            }
        }
        if let Some(span) = self.by_id.get_mut(id) {
            if chars > span.chars && span.first.is_some() {
                span.last = Some(now_ms);
            }
            span.chars = chars;
            if followed && span.end.is_none() && span.last.is_some() {
                span.end = Some(now_ms);
            }
        }
    }

    /// Observes every thinking block of `message` at `now` (`updateMessage` calls `observeThinking` on each
    /// update). The reducer calls it for every message it receives, so a reply that streams off screen is still
    /// timed.
    pub fn observe_message(&mut self, message: &Message, now: Instant) {
        if message.role == "assistant" && !message.complete {
            self.last_update = Some(now);
        }
        let Some(content) = &message.content else {
            return;
        };
        let streaming = message.status == Some(MessageStatus::Streaming) || !message.complete;
        let now_ms = clock_ms(now);
        for (index, block) in content.iter().enumerate() {
            if let ContentBlock::Thinking(thought) = block
                && thought.redacted != Some(true)
            {
                let chars = block_chars(&thought.text, thought.full.as_ref());
                self.observe(
                    &thought.id,
                    chars,
                    index + 1 < content.len(),
                    now_ms,
                    streaming,
                );
            }
        }
    }

    /// How long a run of blocks took, or `None` when unknown (resumed) or under a second (`thinkingMs`).
    pub fn total_ms(&self, ids: &[&str]) -> Option<f64> {
        let total = ids
            .iter()
            .filter_map(|id| self.by_id.get(*id))
            .filter_map(|span| {
                let first = span.first?;
                Some(span.end.or(span.last).unwrap_or(first) - first)
            })
            .sum::<f64>();
        (total >= MIN_SHOWN_MS).then_some(total)
    }

    /// Forgets every block (the session was replaced).
    pub fn clear(&mut self) {
        self.by_id.clear();
        self.order.clear();
        self.last_update = None;
    }
}

/// Reconcile the display copy only. A closed run cannot keep a streaming
/// status, even when the provider never produced a final message.
pub fn finish_reply(
    message: &mut Message,
    aborted: bool,
    outcome: Option<&crate::protocol::RunOutcome>,
) {
    use crate::protocol::RunOutcomeStatus;
    message.complete = true;
    if !matches!(message.status, None | Some(MessageStatus::Streaming)) {
        return;
    }
    let state = outcome.map(|o| &o.status);
    let (status, reason) = if aborted || state == Some(&RunOutcomeStatus::Aborted) {
        (MessageStatus::Aborted, Some("aborted"))
    } else if state == Some(&RunOutcomeStatus::Failed) {
        message.error_message = message
            .error_message
            .take()
            .or_else(|| outcome.and_then(|o| o.error_message.clone()));
        (MessageStatus::Failed, Some("error"))
    } else if state == Some(&RunOutcomeStatus::Truncated) {
        (MessageStatus::Interrupted, Some("length"))
    } else {
        (MessageStatus::Interrupted, Some("interrupted"))
    };
    message.status = Some(status);
    if message.stop_reason.is_none() {
        message.stop_reason = reason.map(str::to_owned);
    }
}

/// Only the actual last block can own live motion. A tool or a new
/// (still empty) text block immediately ends the preceding preview.
pub fn active_run_in(streaming: bool, content: &[ContentBlock]) -> Option<usize> {
    if !streaming
        || !matches!(content.last(), Some(ContentBlock::Thinking(b)) if b.redacted != Some(true) && !b.text.trim().is_empty())
    {
        return None;
    }
    content.split(|b| !matches!(b,ContentBlock::Thinking(_)))
        .filter(|group| group.iter().any(|b| matches!(b,ContentBlock::Thinking(t) if t.redacted != Some(true) && !t.text.trim().is_empty())))
        .count().checked_sub(1)
}

/// The index (among runs with text) of the thinking run `message` is still streaming: the message streams and its
/// last blocks are thinking with text. Runs are consecutive thinking blocks, as the thinking cell counts them.
#[cfg(test)]
pub fn active_run(message: &Message) -> Option<usize> {
    let streaming = (message.status == Some(MessageStatus::Streaming) || !message.complete)
        && super::segments::head_len(message).is_none();
    let content = message.content.as_deref()?;
    active_run_in(streaming, content)
}

/// A tool call ends the writing phase even before the tool starts.
pub fn writing_in(streaming: bool, content: &[ContentBlock]) -> bool {
    streaming && matches!(content.last(), Some(ContentBlock::Text(t)) if !t.text.trim().is_empty())
}

/// Whether `message` is streaming text now: it streams whole (not split around tool calls) and its live end, the last
/// block that is not a tool call or blank text, is text.
#[cfg(test)]
pub fn writing(message: &Message) -> bool {
    let streaming = (message.status == Some(MessageStatus::Streaming) || !message.complete)
        && super::segments::head_len(message).is_none();
    let Some(content) = message.content.as_deref() else {
        return false;
    };
    writing_in(streaming, content)
}

/// The span clock: monotonic milliseconds since the first reading.
fn clock_ms(now: Instant) -> f64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    let epoch = *EPOCH.get_or_init(Instant::now);
    now.saturating_duration_since(epoch).as_secs_f64() * 1_000.0
}

/// The growth measure of a block: its asset size when the preview is shortened, else its trimmed text length.
fn block_chars(text: &str, full: Option<&Asset>) -> usize {
    full.map_or_else(
        || text.trim().len(),
        |asset| usize::try_from(asset.size).unwrap_or(usize::MAX),
    )
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn times_a_block_first_seen_streaming_and_omits_short_ones() {
        let mut spans = ThinkingSpans::default();
        spans.observe("t-time-a", 0, false, 1_000.0, true);
        spans.observe("t-time-a", 40, false, 2_000.0, true);
        spans.observe("t-time-a", 40, true, 5_500.0, false);
        assert_eq!(spans.total_ms(&["t-time-a"]), Some(4_500.0));
        spans.observe("t-time-b", 10, false, 1_000.0, true);
        spans.observe("t-time-b", 20, true, 1_400.0, true);
        assert_eq!(spans.total_ms(&["t-time-b"]), None);
        // Seen complete (resume): no time.
        spans.observe("t-time-c", 99, false, 10.0, false);
        spans.observe("t-time-c", 99, true, 90_000.0, false);
        assert_eq!(spans.total_ms(&["t-time-c"]), None);
    }

    #[test]
    fn the_store_observation_times_a_run_that_is_never_laid_out() {
        let mut spans = ThinkingSpans::default();
        let start = Instant::now();
        let streaming: Message = serde_json::from_value(serde_json::json!({
            "id": "m-off", "role": "assistant", "text": "", "complete": false, "status": "streaming",
            "content": [{"type": "thinking", "id": "t-off", "text": "a"}]
        }))
        .expect("message json");
        spans.observe_message(&streaming, start);
        let grown: Message = serde_json::from_value(serde_json::json!({
            "id": "m-off", "role": "assistant", "text": "", "complete": false, "status": "streaming",
            "content": [
                {"type": "thinking", "id": "t-off", "text": "a longer thought"},
                {"type": "text", "id": "x-off", "text": "answer"}
            ]
        }))
        .expect("message json");
        spans.observe_message(&grown, start + Duration::from_secs(3));
        // Seen much later, the run keeps the time it ended at.
        spans.observe_message(&grown, start + Duration::from_secs(60));
        let ms = spans.total_ms(&["t-off"]).unwrap_or(0.0);
        assert!((ms - 3_000.0).abs() < 50.0, "{ms}");
    }

    #[test]
    fn span_table_is_bounded() {
        let mut spans = ThinkingSpans::default();
        for index in 0..(MAX_SPANS + 20) {
            spans.observe(&format!("t-cap-{index}"), 1, false, 0.0, true);
        }
        assert!(spans.by_id.len() <= MAX_SPANS);
        spans.clear();
        assert!(spans.by_id.is_empty() && spans.order.is_empty());
    }
}
