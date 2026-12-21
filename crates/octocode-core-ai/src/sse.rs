//! A bounded incremental decoder for `text/event-stream` bodies (WHATWG HTML, "Server-sent events").
//!
//! Bytes go in as the network delivers them, split anywhere (inside a line, a multi-byte character or a `\r\n`);
//! complete events come out. Lines end with LF, CR or CRLF. A line starting with `:` is a comment. `data` lines of one
//! event are joined with `\n`; `event`, `id` and `retry` set that event's fields (unlike a browser `EventSource`, `id` is per event, not carried forward as a last event ID: no provider stream reconnects with it). A blank line dispatches the event when
//! it holds `data`; a block of only `event`, `id`, `retry` or comments dispatches nothing.
//!
//! Two departures from the specification, both for endpoints that omit the closing blank line: [`SseDecoder::finish`]
//! dispatches an unterminated final event instead of discarding it, and the text held for the current event is bounded
//! by [`MAX_BUFFER_BYTES`] so a body that never ends a line or event cannot grow without limit.

use std::fmt;

/// The most bytes the decoder holds for one unfinished line plus the event it belongs to.
pub const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;

/// One dispatched event.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SseEvent {
    /// The `event` field; absent when never set or empty (the specification's default type, `message`).
    pub event: Option<String>,
    /// The `data` lines joined with `\n`.
    pub data: String,
    /// The last `id` field of the event, when it set one without a NUL.
    pub id: Option<String>,
    /// The last valid `retry` field (milliseconds), when the event set one.
    pub retry: Option<u64>,
}

/// The decoder held more than its bound.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseBufferExceeded {
    pub limit: usize,
}

impl fmt::Display for SseBufferExceeded {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "SSE event exceeded the max buffer size of {} bytes",
            self.limit
        )
    }
}

impl std::error::Error for SseBufferExceeded {}

#[derive(Debug)]
pub struct SseDecoder {
    limit: usize,
    /// Bytes of the line being read.
    line: Vec<u8>,
    /// The last byte consumed was a CR, so an LF that follows belongs to it.
    after_cr: bool,
    at_start: bool,
    event: Option<String>,
    data: String,
    has_data: bool,
    id: Option<String>,
    retry: Option<u64>,
    failed: bool,
}

impl Default for SseDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl SseDecoder {
    #[must_use]
    pub fn new() -> Self {
        Self::with_limit(MAX_BUFFER_BYTES)
    }

    #[must_use]
    pub fn with_limit(limit: usize) -> Self {
        Self {
            limit,
            line: Vec::new(),
            after_cr: false,
            at_start: true,
            event: None,
            data: String::new(),
            has_data: false,
            id: None,
            retry: None,
            failed: false,
        }
    }

    /// Feeds `bytes` and returns the events they completed.
    ///
    /// # Errors
    /// [`SseBufferExceeded`] when the unfinished line and event hold more than the limit; the decoder then refuses
    /// further input.
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<SseEvent>, SseBufferExceeded> {
        if self.failed {
            return Err(SseBufferExceeded { limit: self.limit });
        }
        let mut events = Vec::new();
        let mut rest = bytes;
        while !rest.is_empty() {
            if self.after_cr {
                self.after_cr = false;
                if rest[0] == b'\n' {
                    rest = &rest[1..];
                    continue;
                }
            }
            let end = rest.iter().position(|b| matches!(b, b'\n' | b'\r'));
            let (head, terminator) = match end {
                Some(i) => (&rest[..i], Some(rest[i])),
                None => (rest, None),
            };
            if self.held() + head.len() > self.limit {
                self.failed = true;
                return Err(SseBufferExceeded { limit: self.limit });
            }
            let Some(terminator) = terminator else {
                self.line.extend_from_slice(head);
                break;
            };
            rest = &rest[head.len() + 1..];
            self.after_cr = terminator == b'\r';
            // Borrow complete lines directly. Only join bytes when a line spans chunks.
            let event = if self.line.is_empty() {
                self.read_line(head)
            } else {
                let mut line = std::mem::take(&mut self.line);
                line.extend_from_slice(head);
                self.read_line(&line)
            };
            if let Some(event) = event {
                events.push(event);
            }
            if self.held() > self.limit {
                self.failed = true;
                return Err(SseBufferExceeded { limit: self.limit });
            }
        }
        Ok(events)
    }

    /// Ends the stream: finishes an unterminated last line and dispatches the event it leaves, if it holds data.
    pub fn finish(&mut self) -> Option<SseEvent> {
        if self.failed {
            return None;
        }
        let mut dispatched = None;
        if !self.line.is_empty() {
            let line = std::mem::take(&mut self.line);
            dispatched = self.read_line(&line);
        }
        let last = self.dispatch();
        self.after_cr = false;
        dispatched.or(last)
    }

    fn held(&self) -> usize {
        self.line.len()
            + self.data.len()
            + self.event.as_ref().map_or(0, String::len)
            + self.id.as_ref().map_or(0, String::len)
    }

    fn read_line(&mut self, bytes: &[u8]) -> Option<SseEvent> {
        let mut text = String::from_utf8_lossy(bytes);
        if self.at_start {
            self.at_start = false;
            if let Some(stripped) = text.strip_prefix('\u{feff}') {
                text = stripped.to_owned().into();
            }
        }
        if text.is_empty() {
            return self.dispatch();
        }
        if text.starts_with(':') {
            return None;
        }
        let (name, value) = match text.split_once(':') {
            Some((name, value)) => (name, value.strip_prefix(' ').unwrap_or(value)),
            None => (&*text, ""),
        };
        match name {
            "event" => self.event = Some(value.to_owned()),
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
                self.has_data = true;
            }
            "id" if !value.contains('\0') => self.id = Some(value.to_owned()),
            "retry" if value.bytes().all(|b| b.is_ascii_digit()) => {
                if let Ok(delay) = value.parse() {
                    self.retry = Some(delay);
                }
            }
            _ => {}
        }
        None
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        let event = self.event.take().filter(|name| !name.is_empty());
        let id = self.id.take();
        let retry = self.retry.take();
        let mut data = std::mem::take(&mut self.data);
        let has_data = std::mem::take(&mut self.has_data);
        if !has_data {
            return None;
        }
        data.pop();
        Some(SseEvent {
            event,
            data,
            id,
            retry,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_split(text: &str, split: usize) -> Vec<SseEvent> {
        let bytes = text.as_bytes();
        let mut decoder = SseDecoder::new();
        let mut events = decoder.push(&bytes[..split]).unwrap();
        events.extend(decoder.push(&bytes[split..]).unwrap());
        events.extend(decoder.finish());
        events
    }

    #[test]
    fn multiline_events_survive_every_byte_split_with_each_newline_style() {
        for newline in ["\n", "\r", "\r\n"] {
            let text = [
                ": heartbeat",
                "",
                "event: delta",
                "data: שלום",
                "data: world",
                "",
                "data: tail",
            ]
            .join(newline);
            for split in 0..=text.len() {
                let events = decode_split(&text, split);
                let seen: Vec<_> = events
                    .iter()
                    .map(|e| (e.event.as_deref(), e.data.as_str()))
                    .collect();
                assert_eq!(
                    seen,
                    vec![(Some("delta"), "שלום\nworld"), (None, "tail")],
                    "split {split} newline {newline:?}"
                );
            }
        }
    }

    #[test]
    fn event_only_and_comment_only_blocks_dispatch_nothing() {
        let events = decode_split("event: ignored\n\n: ping\n\ndata: ok\n\n", 10);
        assert_eq!(
            events,
            vec![SseEvent {
                data: "ok".into(),
                ..SseEvent::default()
            }]
        );
    }

    #[test]
    fn carries_id_and_valid_retry_and_drops_invalid_ones() {
        let events = decode_split(
            "id: 7\nretry: 1500\ndata: a\n\nid: bad\0\nretry: soon\ndata: b\n\n",
            3,
        );
        assert_eq!(events[0].id.as_deref(), Some("7"));
        assert_eq!(events[0].retry, Some(1500));
        assert_eq!(events[1].id, None);
        assert_eq!(events[1].retry, None);
    }

    #[test]
    fn an_overflowing_retry_does_not_erase_the_last_valid_delay() {
        let text = "retry: 500\nretry: 18446744073709551616\nretry:\ndata: ok\n\n";
        for split in 0..=text.len() {
            assert_eq!(decode_split(text, split)[0].retry, Some(500));
        }
    }

    #[test]
    fn field_without_colon_and_single_leading_space_rules() {
        let events = decode_split("data\ndata:  two\n\n", 0);
        assert_eq!(events[0].data, "\n two");
    }

    #[test]
    fn an_empty_data_line_still_dispatches() {
        let events = decode_split("data:\n\n", 2);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "");
    }

    #[test]
    fn crlf_split_between_chunks_is_one_line_end() {
        let mut decoder = SseDecoder::new();
        let mut events = decoder.push(b"data: a\r").unwrap();
        events.extend(decoder.push(b"\n\r\ndata: b\r\n\r\n").unwrap());
        assert_eq!(events.len(), 2);
    }

    #[test]
    fn an_unterminated_frame_is_flushed_at_the_end() {
        let mut decoder = SseDecoder::new();
        assert!(decoder.push(b"event: x\ndata: tail").unwrap().is_empty());
        let last = decoder.finish().unwrap();
        assert_eq!(
            (last.event.as_deref(), last.data.as_str()),
            (Some("x"), "tail")
        );
        assert!(decoder.finish().is_none());
    }

    #[test]
    fn a_leading_byte_order_mark_is_ignored() {
        let events = decode_split("\u{feff}data: a\n\n", 1);
        assert_eq!(events[0].data, "a");
    }

    #[test]
    fn invalid_utf8_becomes_replacement_characters() {
        let mut decoder = SseDecoder::new();
        let events = decoder.push(b"data: a\xffb\n\n").unwrap();
        assert_eq!(events[0].data, "a\u{fffd}b");
    }

    #[test]
    fn an_unterminated_event_past_the_limit_fails() {
        let mut decoder = SseDecoder::new();
        let mut text = b"data: ".to_vec();
        text.resize(6 + MAX_BUFFER_BYTES + 1, b'x');
        assert!(decoder.push(&text[..1024]).is_ok());
        let error = decoder.push(&text[1024..]).unwrap_err();
        assert!(error.to_string().contains("max buffer size"));
        assert!(decoder.push(b"data: ok\n\n").is_err());
    }

    #[test]
    fn many_data_lines_count_toward_the_limit() {
        let mut decoder = SseDecoder::with_limit(64);
        let mut failed = false;
        for _ in 0..100 {
            if decoder.push(b"data: 0123456789\n").is_err() {
                failed = true;
                break;
            }
        }
        assert!(failed);
    }

    #[test]
    fn a_large_complete_event_under_the_limit_decodes() {
        let mut decoder = SseDecoder::new();
        let mut text = b"data: ".to_vec();
        text.resize(6 + 8 * 1024 * 1024, b'x');
        text.extend_from_slice(b"\n\n");
        let events = decoder.push(&text).unwrap();
        assert_eq!(events[0].data.len(), 8 * 1024 * 1024);
    }
}
