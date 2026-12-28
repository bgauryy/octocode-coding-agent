//! Terminal input: the bytes read from the terminal (`reader`) become keys, mouse reports, focus changes, pastes and
//! terminal replies (`Decoder`). A port of `packages/tui/src/stdin-buffer.ts` (with `stdin-buffer/dropped-mouse.ts`
//! and the reply reassembly of `terminal/keyboard-protocol.ts`), replacing crossterm's `EventStream`, whose parser
//! has no timeouts and whose reader loops forever once the terminal is gone.
//!
//! Rules, as in Node:
//! - A lone ESC waits `escape` (`interaction.escTimeoutMs`), any other cut sequence `SEQUENCE_TIMEOUT`; a recognized
//!   reply header waits for its terminator, so a late reply never turns into keys.
//! - A bracketed paste is one `Event::Paste`. A cut start marker waits `paste` (`interaction.pasteTimeoutMs`); a paste
//!   whose end marker never comes is emitted after `PASTE_LOST_END_IDLE_TIMEOUTS` quiet paste timeouts, so a lost
//!   `ESC[201~` cannot capture later typing.
//! - Two Escape presses in one read are two Escapes (`splitDoubleEscape`).
//! - A cut SGR mouse report is dropped, and its tail is not typed when it arrives later.
//! - Replies (DA1, kitty flags, DECRPM, OSC colours, kitty graphics, XTVERSION) come out as `Input::Reply`.

pub mod keys;
pub mod reader;
mod split;

use std::time::{Duration, Instant};

use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};

pub use keys::{ColorTarget, KeyMode, Reply};
use split::{ESC, extract, has_reply_header, is_control_string, is_partial_reply_header};

/// How long an incomplete keyboard or mouse sequence waits for its rest (`DEFAULT_SEQUENCE_TIMEOUT_MS`).
pub const SEQUENCE_TIMEOUT: Duration = Duration::from_millis(50);
/// A stalled paste is emitted without its end marker after this many quiet paste timeouts.
pub const PASTE_LOST_END_IDLE_TIMEOUTS: u32 = 5;
/// How long after a cut mouse report its rest may still arrive (`MOUSE_TAIL_WINDOW_MS`).
const MOUSE_TAIL_WINDOW: Duration = Duration::from_millis(250);
/// How long a split keyboard-protocol reply waits for its rest (`KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS`).
const REPLY_FRAGMENT_TIMEOUT: Duration = Duration::from_millis(150);
const PASTE_START: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";

/// The decoder's timeouts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    /// A lone ESC becomes Escape after this long.
    pub escape: Duration,
    /// A paste stalls after this long without input.
    pub paste: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            escape: Duration::from_millis(10),
            paste: Duration::from_millis(1000),
        }
    }
}

/// One decoded input.
#[derive(Debug, Clone, PartialEq)]
pub enum Input {
    Event(Event),
    Reply(Reply),
}

/// What the pending input timer does when it fires.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pending {
    /// Emit the incomplete buffer as it is.
    Flush,
    /// Drop a cut SGR mouse report and watch for its tail.
    PartialMouse,
    /// Emit a paste whose end marker never came.
    LostPasteEnd,
}

/// An SGR mouse report body after `<`: whole (its length), still being written, or not a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Report {
    Complete(usize),
    Partial,
    Not,
}

/// `\d+;\d+;\d+[Mm]` at the start of `body`, or a prefix of it that ends with `body`.
fn report(body: &str) -> Report {
    let bytes = body.as_bytes();
    let mut at = 0;
    let mut group = 0;
    loop {
        let start = at;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at == bytes.len() {
            return Report::Partial;
        }
        if at == start {
            return Report::Not;
        }
        match bytes[at] {
            b';' if group < 2 => {
                group += 1;
                at += 1;
            }
            b'M' | b'm' if group == 2 => return Report::Complete(at + 1),
            _ => return Report::Not,
        }
    }
}

/// The tail of an SGR mouse report whose head was dropped (`DroppedMouseReport`).
#[derive(Debug, Default)]
struct DroppedMouse {
    head: Option<String>,
    held: String,
    dropped_at: Option<Instant>,
    /// Held text is released as typed at this time.
    release_at: Option<Instant>,
}

/// What a chunk did to a dropped report.
enum Fed {
    /// It finished the report; what followed.
    Consumed(String),
    /// It may still finish it.
    Held,
    /// Not a report tail: typed text.
    Typed(String),
}

impl DroppedMouse {
    fn active(&self) -> bool {
        self.head.is_some()
    }

    fn begin(&mut self, head: String, now: Instant) {
        self.clear();
        self.head = Some(head);
        self.dropped_at = Some(now);
    }

    /// Ends a window that ran out; returns the text held in it, which was typed.
    fn expire(&mut self, now: Instant) -> String {
        match self.dropped_at {
            Some(at)
                if self.head.is_some() && now.saturating_duration_since(at) > MOUSE_TAIL_WINDOW =>
            {
                let held = std::mem::take(&mut self.held);
                self.clear();
                held
            }
            _ => String::new(),
        }
    }

    fn feed(&mut self, chunk: &str, now: Instant, hold: Duration) -> Fed {
        let candidate = format!("{}{}{chunk}", self.head.as_deref().unwrap_or(""), self.held);
        match candidate.strip_prefix("\x1b[<").map(report) {
            Some(Report::Complete(length)) => {
                self.clear();
                Fed::Consumed(candidate[3 + length..].to_string())
            }
            Some(Report::Partial) => {
                self.held.push_str(chunk);
                self.release_at = Some(now + hold);
                Fed::Held
            }
            _ => {
                let text = format!("{}{chunk}", self.held);
                self.clear();
                Fed::Typed(text)
            }
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }
}

/// Bytes in, inputs out; timeouts fire through `expire` at `deadline`.
#[derive(Debug)]
pub struct Decoder {
    timing: Timing,
    mode: KeyMode,
    /// An incomplete UTF-8 character at the end of the last read.
    utf8: Vec<u8>,
    buffer: String,
    pending: Option<(Instant, Pending)>,
    /// Inside a bracketed paste: the text so far, and a tail that may hold a cut end marker.
    paste: Option<(String, String)>,
    /// The code point of the last unmodified kitty printable key: its raw copy is dropped.
    kitty_printable: Option<u32>,
    after_lone_escape: bool,
    lone_escape_at: Option<Instant>,
    /// What a flush already emitted after the ESC: "" for a lone ESC, "[" for `ESC [`.
    orphan_lead: String,
    orphan_mouse: Option<String>,
    orphan_at: Option<Instant>,
    dropped: DroppedMouse,
    /// The start of a keyboard-protocol reply cut across reads, and when it is given up as typed input.
    reply_join: Option<(String, Instant)>,
}

impl Default for Decoder {
    /// The default timeouts and legacy keys: the startup queries, before the host's settings and the keyboard
    /// protocol are known.
    fn default() -> Self {
        Self::new(Timing::default(), KeyMode::default())
    }
}

impl Decoder {
    pub fn new(timing: Timing, mode: KeyMode) -> Self {
        Self {
            timing,
            mode,
            utf8: Vec::new(),
            buffer: String::new(),
            pending: None,
            paste: None,
            kitty_printable: None,
            after_lone_escape: false,
            lone_escape_at: None,
            orphan_lead: String::new(),
            orphan_mouse: None,
            orphan_at: None,
            dropped: DroppedMouse::default(),
            reply_join: None,
        }
    }

    /// The host's timeouts (`interaction.escTimeoutMs`, `pasteTimeoutMs`) from the next input on.
    pub fn set_timing(&mut self, timing: Timing) {
        self.timing = timing;
    }

    /// The kitty keyboard protocol was turned on or off.
    pub fn set_mode(&mut self, mode: KeyMode) {
        self.mode = mode;
    }

    /// Inside a bracketed paste.
    pub fn pasting(&self) -> bool {
        self.paste.is_some()
    }

    /// Forgets everything held (the terminal goes to another program).
    pub fn clear(&mut self) {
        *self = Self::new(self.timing, self.mode);
    }

    /// When `expire` has work to do next.
    pub fn deadline(&self) -> Option<Instant> {
        [
            self.pending.map(|(at, _)| at),
            self.orphan_at,
            self.dropped.release_at,
            self.reply_join.as_ref().map(|(_, at)| *at),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    /// Decodes `bytes` read at `now`.
    pub fn feed(&mut self, bytes: &[u8], now: Instant) -> Vec<Input> {
        let text = self.decode_utf8(bytes);
        let mut out = Vec::new();
        if !text.is_empty() {
            self.process(text, now, &mut out);
        }
        out
    }

    /// Fires every timeout due at `now`.
    pub fn expire(&mut self, now: Instant) -> Vec<Input> {
        let mut out = Vec::new();
        // Each step clears the timer it fires, so this ends.
        while let Some(at) = self.deadline()
            && at <= now
        {
            if self.pending.is_some_and(|(at, _)| at <= now) {
                if let Some((_, kind)) = self.pending.take() {
                    self.fire(kind, now, &mut out);
                }
            } else if self.orphan_at.is_some_and(|at| at <= now) {
                self.orphan_at = None;
                self.orphan_lead.clear();
                if let Some(held) = self.orphan_mouse.take()
                    && !held.is_empty()
                {
                    self.process(held, now, &mut out);
                }
            } else if self.dropped.release_at.is_some_and(|at| at <= now) {
                let held = std::mem::take(&mut self.dropped.held);
                self.dropped.clear();
                if !held.is_empty() {
                    self.process(held, now, &mut out);
                }
            } else if let Some((held, _)) = self.reply_join.take() {
                self.parsed(&held, &mut out);
            }
        }
        out
    }

    fn decode_utf8(&mut self, bytes: &[u8]) -> String {
        let mut data = std::mem::take(&mut self.utf8);
        data.extend_from_slice(bytes);
        let mut out = String::new();
        let mut rest: &[u8] = &data;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&rest[..valid]));
                    match error.error_len() {
                        // A character cut by the read: its rest comes with the next one.
                        None => {
                            self.utf8 = rest[valid..].to_vec();
                            break;
                        }
                        Some(length) => {
                            out.push(char::REPLACEMENT_CHARACTER);
                            rest = &rest[valid + length..];
                        }
                    }
                }
            }
        }
        out
    }

    /// `StdinBuffer.process`.
    fn process(&mut self, text: String, now: Instant, out: &mut Vec<Input>) {
        self.pending = None;
        if self.after_lone_escape
            && self
                .lone_escape_at
                .is_some_and(|at| now.saturating_duration_since(at) > MOUSE_TAIL_WINDOW)
        {
            self.after_lone_escape = false;
        }
        let mut text = self.dropped.expire(now) + &text;
        if self.orphan_mouse.is_some() || self.after_lone_escape || self.dropped.active() {
            text = self.filter_orphan_mouse(text, now);
            if text.is_empty() {
                return;
            }
        }
        self.buffer.push_str(&text);

        if self.paste.is_some() {
            let chunk = std::mem::take(&mut self.buffer);
            self.continue_paste(chunk, now, out);
            return;
        }
        if let Some(start) = self.buffer.find(PASTE_START) {
            if start > 0 {
                // The marker ends whatever came before it; an incomplete tail (a lone Escape) is emitted as it is.
                let (sequences, rest) = extract(&self.buffer[..start]);
                for sequence in sequences {
                    self.emit(&sequence, now, out);
                }
                if !rest.is_empty() {
                    self.emit(&rest, now, out);
                }
            }
            self.kitty_printable = None;
            self.paste = Some((String::new(), String::new()));
            let chunk = self.buffer[start + PASTE_START.len()..].to_string();
            self.buffer.clear();
            self.continue_paste(chunk, now, out);
            return;
        }

        let (sequences, rest) = extract(&self.buffer);
        self.buffer = rest;
        for sequence in sequences {
            self.emit(&sequence, now, out);
        }
        if self.buffer.is_empty() || has_reply_header(&self.buffer) {
            // A recognized reply waits for its terminator: flushed, its tail would be typed.
            return;
        }
        if self.buffer.strip_prefix("\x1b[<").is_some_and(|body| {
            body.bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b';')
        }) {
            self.pending = Some((now + SEQUENCE_TIMEOUT, Pending::PartialMouse));
            return;
        }
        let paste_prefix = self.buffer.len() >= 3
            && self.buffer.len() < PASTE_START.len()
            && PASTE_START.starts_with(self.buffer.as_str());
        // A lone ESC, or two from one read (the next byte decides whether the second starts a sequence).
        let wait = if self.buffer == "\x1b" || self.buffer == "\x1b\x1b" {
            self.timing.escape
        } else if paste_prefix {
            self.timing.paste
        } else if is_partial_reply_header(&self.buffer) {
            REPLY_FRAGMENT_TIMEOUT
        } else {
            SEQUENCE_TIMEOUT
        };
        self.pending = Some((now + wait, Pending::Flush));
    }

    fn fire(&mut self, kind: Pending, now: Instant, out: &mut Vec<Input>) {
        match kind {
            Pending::Flush => {
                let flushed = std::mem::take(&mut self.buffer);
                self.kitty_printable = None;
                if flushed.is_empty() {
                    return;
                }
                self.after_lone_escape = flushed == "\x1b" || flushed == "\x1b[";
                self.orphan_lead = flushed.strip_prefix(ESC).unwrap_or_default().to_string();
                self.lone_escape_at = Some(now);
                if flushed.chars().count() > 2 && is_control_string(&flushed) {
                    // The Alt key of `ESC ]`, `ESC P` or `ESC _`, then its tail parsed again, so batched text, Enter
                    // and control keys are not swallowed as one event.
                    let split = flushed
                        .char_indices()
                        .nth(2)
                        .map_or(flushed.len(), |(index, _)| index);
                    self.emit(&flushed[..split], now, out);
                    self.process(flushed[split..].to_string(), now, out);
                } else {
                    self.emit(&flushed, now, out);
                }
            }
            Pending::PartialMouse => {
                let head = std::mem::take(&mut self.buffer);
                self.dropped.begin(head, now);
            }
            Pending::LostPasteEnd => {
                let tail = self
                    .paste
                    .as_mut()
                    .map(|(_, tail)| std::mem::take(tail))
                    .unwrap_or_default();
                self.end_paste(&tail, String::new(), now, out);
            }
        }
    }

    /// A mouse report whose ESC was flushed alone arrives as `[<b;x;yM`: drop it, also when it is cut again, so it
    /// never becomes typed text. Held text that turns out not to be a report is released unchanged.
    fn filter_orphan_mouse(&mut self, text: String, now: Instant) -> String {
        let mut chunk = text;
        if self.dropped.active() {
            match self.dropped.feed(&chunk, now, SEQUENCE_TIMEOUT) {
                Fed::Consumed(rest) => return rest,
                Fed::Held => return String::new(),
                Fed::Typed(text) => chunk = text,
            }
        }
        let pending = self.orphan_mouse.take().unwrap_or_default() + &chunk;
        self.orphan_at = None;
        self.after_lone_escape = false;
        let lead = std::mem::take(&mut self.orphan_lead);
        let probe = format!("{lead}{pending}");
        match probe.strip_prefix("[<").map(report) {
            Some(Report::Complete(length)) => {
                let consumed = (2 + length).saturating_sub(lead.len());
                return pending.get(consumed..).unwrap_or_default().to_string();
            }
            Some(Report::Partial) => {}
            Some(Report::Not) => return pending,
            None if probe == "[" => {}
            None => return pending,
        }
        self.orphan_lead = lead;
        self.orphan_mouse = Some(pending);
        self.orphan_at = Some(now + SEQUENCE_TIMEOUT);
        String::new()
    }

    /// Emits the paste once its end marker arrived, then processes what followed; otherwise waits for more of it.
    fn continue_paste(&mut self, chunk: String, now: Instant, out: &mut Vec<Input>) {
        let Some((_, tail)) = self.paste.as_mut() else {
            return;
        };
        let pending = std::mem::take(tail) + &chunk;
        if let Some(end) = pending.find(PASTE_END) {
            let rest = pending[end + PASTE_END.len()..].to_string();
            self.end_paste(&pending[..end], rest, now, out);
            return;
        }
        // Keep what may be a cut end marker.
        let mut safe = pending.len().saturating_sub(PASTE_END.len() - 1);
        while !pending.is_char_boundary(safe) {
            safe -= 1;
        }
        if let Some((text, tail)) = self.paste.as_mut() {
            text.push_str(&pending[..safe]);
            *tail = pending[safe..].to_string();
        }
        // Past a stall the paste goes on: only a long quiet ends it without its marker.
        self.pending = Some((
            now + self.timing.paste * PASTE_LOST_END_IDLE_TIMEOUTS,
            Pending::LostPasteEnd,
        ));
    }

    fn end_paste(&mut self, content: &str, rest: String, now: Instant, out: &mut Vec<Input>) {
        let mut text = self.paste.take().map(|(text, _)| text).unwrap_or_default();
        text.push_str(content);
        self.pending = None;
        self.kitty_printable = None;
        out.push(Input::Event(Event::Paste(text)));
        if !rest.is_empty() {
            self.process(rest, now, out);
        }
    }

    /// `emitDataSequence`: drops the raw copy of a key a kitty terminal already sent as CSI-u, then delivers.
    fn emit(&mut self, sequence: &str, now: Instant, out: &mut Vec<Input>) {
        let mut chars = sequence.chars();
        let single = match (chars.next(), chars.next()) {
            (Some(ch), None) => Some(u32::from(ch)),
            _ => None,
        };
        if single.is_some() && single == self.kitty_printable {
            self.kitty_printable = None;
            return;
        }
        self.kitty_printable = unmodified_kitty_printable(sequence);
        self.deliver(sequence, now, out);
    }

    /// Reassembles a keyboard-protocol reply cut across reads (`KeyboardProtocol.read`), then parses.
    fn deliver(&mut self, sequence: &str, now: Instant, out: &mut Vec<Input>) {
        if let Some((held, _)) = self.reply_join.take() {
            let joined = format!("{held}{sequence}");
            if is_protocol_reply(&joined) {
                self.parsed(&joined, out);
                return;
            }
            if is_protocol_reply_prefix(&joined) {
                self.reply_join = Some((joined, now + REPLY_FRAGMENT_TIMEOUT));
                return;
            }
            self.parsed(&held, out);
        }
        if !is_protocol_reply(sequence) && is_protocol_reply_prefix(sequence) {
            self.reply_join = Some((sequence.to_string(), now + REPLY_FRAGMENT_TIMEOUT));
            return;
        }
        self.parsed(sequence, out);
    }

    fn parsed(&self, sequence: &str, out: &mut Vec<Input>) {
        // Two Escape presses that arrived in one read are two Escapes, not Ctrl+Alt+[.
        if sequence == "\x1b\x1b" {
            let escape = Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
            out.push(Input::Event(escape.clone()));
            out.push(Input::Event(escape));
            return;
        }
        match keys::parse(sequence, self.mode) {
            Some(keys::Parsed::Events(events)) => out.extend(events.into_iter().map(Input::Event)),
            Some(keys::Parsed::Reply(reply)) => out.push(Input::Reply(reply)),
            None => {}
        }
    }
}

/// `parseUnmodifiedKittyPrintableCodepoint`: `ESC [ cp [:…] u` with no modifiers, for a printable code point.
fn unmodified_kitty_printable(sequence: &str) -> Option<u32> {
    let body = sequence.strip_prefix("\x1b[")?.strip_suffix('u')?;
    let mut parts = body.split(':');
    let codepoint = parts.next()?;
    if codepoint.is_empty() || !codepoint.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let rest: Vec<&str> = parts.collect();
    if rest.len() > 2
        || rest
            .iter()
            .any(|part| !part.bytes().all(|byte| byte.is_ascii_digit()))
        || rest.get(1).is_some_and(|base| base.is_empty())
    {
        return None;
    }
    codepoint.parse::<u32>().ok().filter(|code| *code >= 32)
}

/// A kitty flags reply (`CSI ? n u`), DA1 (`CSI ? … c`), DECRPM (`CSI ? mode ; state $ y`), or window/cell-size
/// report (`CSI digits ; … t`).
fn is_protocol_reply(sequence: &str) -> bool {
    if let Some(body) = sequence.strip_prefix("\x1b[?") {
        if let Some(flags) = body.strip_suffix('u') {
            return !flags.is_empty() && flags.bytes().all(|byte| byte.is_ascii_digit());
        }
        if let Some(attrs) = body.strip_suffix('c') {
            return attrs
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b';');
        }
        if let Some(mode_state) = body.strip_suffix("$y") {
            return mode_state.split_once(';').is_some_and(|(m, s)| {
                !m.is_empty()
                    && !s.is_empty()
                    && m.bytes().all(|b| b.is_ascii_digit())
                    && s.bytes().all(|b| b.is_ascii_digit())
            });
        }
        return false;
    }
    sequence
        .strip_prefix("\x1b[")
        .and_then(|body| body.strip_suffix('t'))
        .is_some_and(|params| {
            !params.is_empty()
                && params
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b';')
        })
}

/// `ESC [`, `ESC [ ? digits;… [$]`, or `ESC [ digits;…` (partial protocol/DECRPM/window-size reply).
fn is_protocol_reply_prefix(sequence: &str) -> bool {
    if sequence == "\x1b[" {
        return true;
    }
    if let Some(body) = sequence.strip_prefix("\x1b[?") {
        let core = body.strip_suffix('$').unwrap_or(body);
        return core
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b';');
    }
    if let Some(body) = sequence.strip_prefix("\x1b[") {
        // Only hold window-size reply prefixes (`CSI 4;...`, `CSI 6;...`, `CSI 8;...`) so ordinary typing is untouched.
        return (body.starts_with("4;") || body.starts_with("6;") || body.starts_with("8;"))
            && body
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b';');
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::crossterm::event::{KeyEventKind, MouseEventKind};

    fn decoder() -> Decoder {
        Decoder::new(Timing::default(), KeyMode::default())
    }

    fn events(inputs: Vec<Input>) -> Vec<Event> {
        inputs
            .into_iter()
            .filter_map(|input| match input {
                Input::Event(event) => Some(event),
                Input::Reply(_) => None,
            })
            .collect()
    }

    fn keys(inputs: Vec<Input>) -> Vec<(KeyCode, KeyModifiers)> {
        events(inputs)
            .into_iter()
            .filter_map(|event| match event {
                Event::Key(key) if key.kind != KeyEventKind::Release => {
                    Some((key.code, key.modifiers))
                }
                _ => None,
            })
            .collect()
    }

    fn ms(t0: Instant, millis: u64) -> Instant {
        t0 + Duration::from_millis(millis)
    }

    #[test]
    fn a_lone_escape_waits_for_the_escape_timeout() {
        let t0 = Instant::now();
        let mut decoder = Decoder::new(
            Timing {
                escape: Duration::from_millis(30),
                paste: Duration::from_secs(1),
            },
            KeyMode::default(),
        );
        assert!(decoder.feed(b"\x1b", t0).is_empty());
        assert_eq!(decoder.deadline(), Some(ms(t0, 30)));
        assert!(decoder.expire(ms(t0, 29)).is_empty());
        assert_eq!(
            keys(decoder.expire(ms(t0, 30))),
            vec![(KeyCode::Esc, KeyModifiers::NONE)]
        );
        assert_eq!(decoder.deadline(), None);
        // The rest of an Alt key inside the timeout joins it.
        decoder.feed(b"\x1b", t0);
        assert_eq!(
            keys(decoder.feed(b"x", ms(t0, 5))),
            vec![(KeyCode::Char('x'), KeyModifiers::ALT)]
        );
    }

    #[test]
    fn two_escapes_in_one_read_are_two_escape_presses() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        // The next byte could still make the second ESC a sequence's start: it waits the escape timeout.
        assert!(decoder.feed(b"\x1b\x1b", t0).is_empty());
        assert_eq!(
            keys(decoder.expire(ms(t0, 10))),
            vec![
                (KeyCode::Esc, KeyModifiers::NONE),
                (KeyCode::Esc, KeyModifiers::NONE)
            ]
        );
        // With a key after them in the same read they go at once.
        assert_eq!(
            keys(decoder.feed(b"\x1b\x1bx", t0)),
            vec![
                (KeyCode::Esc, KeyModifiers::NONE),
                (KeyCode::Esc, KeyModifiers::NONE),
                (KeyCode::Char('x'), KeyModifiers::NONE)
            ]
        );
    }

    #[test]
    fn a_paste_is_one_event_even_when_cut_and_its_newlines_never_submit() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        assert_eq!(
            keys(decoder.feed(b"a\x1b[20", t0)),
            vec![(KeyCode::Char('a'), KeyModifiers::NONE)]
        );
        // A cut start marker waits as long as a paste does, not the 50 ms key timeout.
        assert_eq!(decoder.deadline(), Some(ms(t0, 1000)));
        assert!(decoder.feed(b"0~line one\nline", ms(t0, 400)).is_empty());
        assert!(decoder.pasting());
        // A stall past the idle timeout does not end it.
        assert!(decoder.expire(ms(t0, 2000)).is_empty());
        let out = events(decoder.feed(b" two\x1b[2", ms(t0, 2100)));
        assert!(out.is_empty());
        let out = events(decoder.feed(b"01~b", ms(t0, 2200)));
        assert_eq!(
            out,
            vec![
                Event::Paste("line one\nline two".to_string()),
                Event::Key(KeyEvent::new(KeyCode::Char('b'), KeyModifiers::NONE)),
            ]
        );
        assert!(!decoder.pasting());
    }

    #[test]
    fn a_lost_paste_end_is_recovered_after_five_quiet_paste_timeouts() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        decoder.feed(b"\x1b[200~pasted\r", t0);
        assert!(decoder.pasting());
        assert_eq!(decoder.deadline(), Some(ms(t0, 5000)));
        assert!(decoder.expire(ms(t0, 4999)).is_empty());
        assert_eq!(
            events(decoder.expire(ms(t0, 5000))),
            vec![Event::Paste("pasted\r".to_string())]
        );
        // Typing works again.
        assert_eq!(
            keys(decoder.feed(b"\r", ms(t0, 5001))),
            vec![(KeyCode::Enter, KeyModifiers::NONE)]
        );
    }

    #[test]
    fn a_late_reply_never_reaches_the_input_as_keys() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        // A colour reply cut across reads, long after any query timed out.
        assert!(decoder.feed(b"\x1b]11;rgb:1e1e/1e", t0).is_empty());
        assert_eq!(decoder.deadline(), None, "a reply waits for its terminator");
        let out = decoder.feed(b"1e/2e2e\x1b\\", ms(t0, 500));
        assert_eq!(
            out,
            vec![Input::Reply(Reply::Color {
                target: ColorTarget::Background,
                rgb: Some(crate::theme::oklab::Rgb(0x1e, 0x1e, 0x2e))
            })]
        );
        // A DA1 reply cut after `ESC [ ? 6` and flushed by the key timeout is joined, not typed as `62;22c`.
        decoder.feed(b"\x1b[?6", ms(t0, 600));
        assert!(decoder.expire(ms(t0, 660)).is_empty());
        let mut out = Vec::new();
        for (index, byte) in b"2;22c".iter().enumerate() {
            out.extend(decoder.feed(&[*byte], ms(t0, 670 + index as u64)));
        }
        assert_eq!(
            out,
            vec![Input::Reply(Reply::DeviceAttributes { sixel: false })]
        );
    }

    #[test]
    fn a_cut_mouse_report_is_dropped_and_its_tail_is_not_typed() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        assert!(decoder.feed(b"\x1b[<35;20", t0).is_empty());
        assert!(decoder.expire(ms(t0, 50)).is_empty(), "dropped, not typed");
        assert_eq!(keys(decoder.feed(b";5M", ms(t0, 80))), vec![]);
        assert_eq!(
            keys(decoder.feed(b"k", ms(t0, 90))),
            vec![(KeyCode::Char('k'), KeyModifiers::NONE)]
        );
        // A report whose ESC was flushed alone as Escape: its rest is dropped too.
        decoder.feed(b"\x1b", ms(t0, 1000));
        assert_eq!(
            keys(decoder.expire(ms(t0, 1010))),
            vec![(KeyCode::Esc, KeyModifiers::NONE)]
        );
        assert_eq!(keys(decoder.feed(b"[<0;3;4M", ms(t0, 1020))), vec![]);
        assert_eq!(
            keys(decoder.feed(b"z", ms(t0, 1030))),
            vec![(KeyCode::Char('z'), KeyModifiers::NONE)]
        );
    }

    #[test]
    fn whole_reads_decode_keys_mouse_and_focus_in_order() {
        let mut decoder = decoder();
        let out = events(decoder.feed(
            "h\u{e9}\x1b[A\x1b[<64;5;6M\x1b[I\x1b[27;2;13~".as_bytes(),
            Instant::now(),
        ));
        assert_eq!(out.len(), 6, "{out:?}");
        assert!(matches!(&out[3], Event::Mouse(mouse) if mouse.kind == MouseEventKind::ScrollUp));
        assert_eq!(out[4], Event::FocusGained);
        assert_eq!(
            out[5],
            Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT))
        );
    }

    #[test]
    fn a_character_cut_by_a_read_is_joined() {
        let mut decoder = decoder();
        let bytes = "世".as_bytes();
        assert!(decoder.feed(&bytes[..1], Instant::now()).is_empty());
        assert_eq!(
            keys(decoder.feed(&bytes[1..], Instant::now())),
            vec![(KeyCode::Char('世'), KeyModifiers::NONE)]
        );
    }

    #[test]
    fn the_raw_copy_of_a_kitty_printable_key_is_dropped() {
        let mut decoder = decoder();
        assert_eq!(
            keys(decoder.feed(b"\x1b[97ua", Instant::now())),
            vec![(KeyCode::Char('a'), KeyModifiers::NONE)]
        );
    }

    #[test]
    fn a_cut_osc_alt_key_is_recovered_with_its_tail() {
        let t0 = Instant::now();
        let mut decoder = decoder();
        // Alt+] then typed text that never ends the string.
        decoder.feed(b"\x1b]ab", t0);
        assert_eq!(
            keys(decoder.expire(ms(t0, 50))),
            vec![
                (KeyCode::Char(']'), KeyModifiers::ALT),
                (KeyCode::Char('a'), KeyModifiers::NONE),
                (KeyCode::Char('b'), KeyModifiers::NONE)
            ]
        );
    }

    /// `mulberry32`, as `packages/tui/test/helpers/key-corpus.ts` seeds its corpus.
    fn rng(seed: u32) -> impl FnMut() -> f64 {
        let mut state = seed;
        move || {
            state = state.wrapping_add(0x6d2b_79f5);
            let mut t = state;
            t = (t ^ (t >> 15)).wrapping_mul(t | 1);
            t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
            f64::from(t ^ (t >> 14)) / 4_294_967_296.0
        }
    }

    fn pick<'a>(random: &mut impl FnMut() -> f64, items: &[&'a str]) -> &'a str {
        let index = (random() * items.len() as f64) as usize;
        items[index.min(items.len() - 1)]
    }

    /// `randomStream`: keys (legacy, kitty CSI-u, modifyOtherKeys), typed text, mouse reports, terminal replies,
    /// bracketed pastes and cut sequences.
    fn random_stream(random: &mut impl FnMut() -> f64, events: usize) -> String {
        let mut out = String::new();
        for _ in 0..events {
            let kind = random();
            if kind < 0.45 {
                out.push_str(pick(
                    random,
                    &[
                        "\x1b[A",
                        "\x1bOA",
                        "\x1b[1;5C",
                        "\x1b[3~",
                        "\x1b[5;2~",
                        "\x1b[Z",
                        "\x1bOP",
                        "\x1b\r",
                        "\x1b\x7f",
                        "\x1bb",
                        "\x1b\x1b",
                        "\x1b[97;5u",
                        "\x1b[49:33;2u",
                        "\x1b[1089::99;5u",
                        "\x1b[13;2:3u",
                        "\x1b[27;5;13~",
                        "\x1b[27;6;72~",
                        "\x03",
                        "\x7f",
                        "\x00",
                        "\t",
                        "\r",
                        "é",
                    ],
                ));
            } else if kind < 0.75 {
                out.push_str(pick(
                    random,
                    &[
                        "hello world ",
                        "a",
                        "abc@src/x ",
                        "/help ",
                        "\"q t\"",
                        "世界，好",
                        "x😀y",
                        "  ",
                    ],
                ));
            } else if kind < 0.82 {
                let button = (random() * 64.0) as u32;
                let x = 1 + (random() * 80.0) as u32;
                let y = 1 + (random() * 24.0) as u32;
                let end = pick(random, &["M", "m"]);
                out.push_str(&format!("\x1b[<{button};{x};{y}{end}"));
            } else if kind < 0.88 {
                out.push_str(pick(
                    random,
                    &[
                        "\x1b[?62;22c",
                        "\x1b[?7u",
                        "\x1b]11;rgb:0000/0000/0000\x1b\\",
                        "\x1b_Gi=1;OK\x1b\\",
                        "\x1b[?2026;2$y",
                    ],
                ));
            } else if kind < 0.94 {
                let body = pick(random, &["pasted", "line\nline", "\x1b[A inside"]);
                out.push_str(&format!("\x1b[200~{body}\x1b[201~"));
            } else {
                out.push_str(pick(random, &["\x1b", "\x1b[", "\x1b[?6", "\x1b]1"]));
            }
        }
        out
    }

    /// Everything `bytes` decodes to, fed in `chunks` with no pause long enough for a timeout, then every timeout run.
    fn decode_in(bytes: &[u8], chunks: &[usize], t0: Instant) -> Vec<Input> {
        let mut decoder = decoder();
        let mut out = Vec::new();
        let mut at = 0;
        for size in chunks {
            let end = (at + size).min(bytes.len());
            out.extend(decoder.feed(&bytes[at..end], t0));
            at = end;
        }
        out.extend(decoder.feed(&bytes[at..], t0));
        // Run every timeout: lone escapes, cut sequences, a paste whose end never came.
        for step in 1..=20 {
            out.extend(decoder.expire(t0 + Duration::from_secs(step)));
        }
        out
    }

    #[test]
    fn a_seeded_corpus_decodes_the_same_however_reads_cut_it() {
        let t0 = Instant::now();
        for seed in 0..300 {
            let mut random = rng(seed);
            let stream = random_stream(&mut random, 30);
            let bytes = stream.as_bytes();
            let whole = decode_in(bytes, &[], t0);
            // Reads cut anywhere, inside escape sequences and UTF-8 characters too.
            let chunks: Vec<usize> = (0..bytes.len())
                .map(|_| 1 + (random() * 12.0) as usize)
                .collect();
            let cut = decode_in(bytes, &chunks, t0);
            assert_eq!(whole, cut, "seed {seed}: {stream:?}");
            // A terminal reply is never typed: no key carries a reply's text.
            let typed: String = events(whole)
                .into_iter()
                .filter_map(|event| match event {
                    Event::Key(KeyEvent {
                        code: KeyCode::Char(ch),
                        ..
                    }) => Some(ch),
                    _ => None,
                })
                .collect();
            assert!(!typed.contains("rgb:"), "seed {seed}: {typed:?}");
            assert!(!typed.contains("62;22c"), "seed {seed}: {typed:?}");
        }
    }

    /// The TypeScript key corpus (`fixtures/wire/input/key-corpus.ndjson`, written by `rust-tui-wire-fixtures.test.ts`
    /// from `packages/tui/test/helpers/key-corpus.ts`): each stream read in its recorded cuts decodes to what the
    /// sequences `StdinBuffer` split the whole stream into decode to. No timer runs on either side; what is left
    /// unsplit at the end is delivered whole, as `StdinBuffer.flush` returns it.
    #[test]
    fn the_typescript_key_corpus_splits_the_same_however_reads_cut_it() {
        let t0 = Instant::now();
        let corpus = include_str!("../../fixtures/wire/input/key-corpus.ndjson");
        let (mut rows, mut deviations) = (0, 0);
        for line in corpus.lines().filter(|line| !line.trim().is_empty()) {
            let row: serde_json::Value = match serde_json::from_str(line) {
                Ok(row) => row,
                Err(error) => panic!("a corpus row does not parse: {error}"),
            };
            let seed = row["seed"].as_u64().unwrap_or_default();
            let mut decoder = decoder();
            let mut decoded = Vec::new();
            for chunk in row["chunks"].as_array().into_iter().flatten() {
                decoded.extend(decoder.feed(chunk.as_str().unwrap_or_default().as_bytes(), t0));
            }
            if !decoder.pasting() {
                let rest = std::mem::take(&mut decoder.buffer);
                if !rest.is_empty() {
                    decoder.deliver(&rest, t0, &mut decoded);
                }
            }
            let mut split = self::decoder();
            let mut expected = Vec::new();
            // The one deliberate difference: an ESC inside a CSI sequence cancels it here, as a terminal's parser does,
            // where `StdinBuffer` reads on to the next final byte (`ESC [ 世 ESC [ 2 7 ;` … becomes one sequence there).
            let mut cancelled = false;
            for sequence in row["sequences"].as_array().into_iter().flatten() {
                if let Some(paste) = sequence["paste"].as_str() {
                    expected.push(Input::Event(Event::Paste(paste.to_string())));
                } else if let Some(data) = sequence["data"].as_str() {
                    cancelled |= data.starts_with("\x1b[") && data[1..].contains('\x1b');
                    split.deliver(data, t0, &mut expected);
                }
            }
            rows += 1;
            if cancelled {
                deviations += 1;
                continue;
            }
            assert_eq!(decoded, expected, "seed {seed}: {:?}", row["stream"]);
        }
        assert_eq!(rows, 300);
        // The corpus cuts a sequence in about a third of its streams; the others, most of it, compare whole.
        assert!(
            deviations * 2 < rows,
            "{deviations} of {rows} rows hold the CSI difference"
        );
    }
}
