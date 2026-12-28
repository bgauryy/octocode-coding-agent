//! One complete input sequence to what it means: a key, a mouse report, a focus change, or a terminal reply that
//! must never reach the editor. Keys follow `packages/tui/src/keys/{parse,sequences,tables}.ts` (kitty CSI-u with
//! alternate keys and event types, xterm modifyOtherKeys `CSI 27;m;k~`, the legacy and rxvt tables) and are delivered
//! as crossterm events the way crossterm 0.29 builds them, so the keymap and the editor read them unchanged.

use ratatui::crossterm::event::{
    Event, KeyCode, KeyEvent, KeyEventKind, KeyEventState, KeyModifiers, MediaKeyCode,
    ModifierKeyCode, MouseButton, MouseEvent, MouseEventKind,
};

use crate::theme::oklab::{Rgb, parse_osc_color};

/// A terminal's answer to a query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    /// DA1 (`CSI ? … c`): every terminal answers it, after its answers to the queries sent before it; `4` reports sixel.
    DeviceAttributes { sixel: bool },
    /// Kitty keyboard flags in effect (`CSI ? flags u`).
    KittyFlags(u16),
    /// Kitty graphics probe (`APC Gi=31;OK ST`).
    KittyGraphics,
    /// Cell pixel size (`CSI 6 ; height ; width t`).
    CellSize { width: u16, height: u16 },
    /// DECRPM (`CSI ? mode ; state $ y`).
    Mode { mode: u16, state: u8 },
    /// OSC 10 (foreground), 11 (background) or 4 (palette entry) with the colour it reported.
    Color {
        target: ColorTarget,
        rgb: Option<Rgb>,
    },
    /// Any other report (cursor position, XTVERSION, kitty graphics, secondary DA).
    Other,
}

/// What an OSC colour reply describes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorTarget {
    Foreground,
    Background,
    Palette(u8),
}

/// What one sequence means.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parsed {
    Events(Vec<Event>),
    Reply(Reply),
}

/// How ambiguous legacy bytes read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct KeyMode {
    /// The kitty keyboard protocol is on: `ESC CR` and `LF` are Shift+Enter (Kitty and Ghostty mappings).
    pub kitty: bool,
    /// Windows Terminal (not over SSH): a raw BS is Ctrl+Backspace.
    pub windows_terminal: bool,
    /// VS Code's terminal: `ESC CR` is what the usual Shift+Enter keybinding sends, whatever protocol is on.
    pub vscode: bool,
}

const SHIFT: u32 = 1;
const ALT: u32 = 2;
const CTRL: u32 = 4;
const SUPER: u32 = 8;
const HYPER: u32 = 16;
const META: u32 = 32;
const CAPS_LOCK: u32 = 64;
const NUM_LOCK: u32 = 128;

/// `SYMBOL_KEYS`: keys whose code point is authoritative whatever the physical layout.
fn is_symbol_key(ch: char) -> bool {
    "`-=[]\\;',./!@#$%^&*()_+|~{}:<>?".contains(ch)
}

/// `SHIFTED_SYMBOL_KEYS`: symbols that Shift produces.
fn is_shifted_symbol(ch: char) -> bool {
    "~!@#$%^&*()_+|{}:<>?".contains(ch)
}

/// A CSI-u modifier field (one more than the bit mask) as crossterm's modifiers and lock state.
fn modifiers(mask: u32) -> (KeyModifiers, KeyEventState) {
    let mut mods = KeyModifiers::NONE;
    for (bit, flag) in [
        (SHIFT, KeyModifiers::SHIFT),
        (ALT, KeyModifiers::ALT),
        (CTRL, KeyModifiers::CONTROL),
        (SUPER, KeyModifiers::SUPER),
        (HYPER, KeyModifiers::HYPER),
        (META, KeyModifiers::META),
    ] {
        if mask & bit != 0 {
            mods |= flag;
        }
    }
    let mut state = KeyEventState::NONE;
    if mask & CAPS_LOCK != 0 {
        state |= KeyEventState::CAPS_LOCK;
    }
    if mask & NUM_LOCK != 0 {
        state |= KeyEventState::NUM_LOCK;
    }
    (mods, state)
}

fn kind_of(code: Option<u32>) -> KeyEventKind {
    match code {
        Some(2) => KeyEventKind::Repeat,
        Some(3) => KeyEventKind::Release,
        _ => KeyEventKind::Press,
    }
}

fn key(code: KeyCode, mods: KeyModifiers) -> Event {
    Event::Key(KeyEvent::new(code, mods))
}

/// A typed character the way crossterm reports it: an uppercase letter carries Shift.
fn char_key(ch: char, mut mods: KeyModifiers) -> Event {
    if ch.is_uppercase() {
        mods |= KeyModifiers::SHIFT;
    }
    key(KeyCode::Char(ch), mods)
}

/// Kitty's functional code points (`translate_functional_key_code`): keypad keys carry the keypad state.
fn functional(codepoint: u32) -> Option<(KeyCode, KeyEventState)> {
    let keypad = |code| Some((code, KeyEventState::KEYPAD));
    let plain = |code| Some((code, KeyEventState::NONE));
    match codepoint {
        57399..=57408 => {
            char::from_digit(codepoint - 57399, 10).and_then(|d| keypad(KeyCode::Char(d)))
        }
        57409 => keypad(KeyCode::Char('.')),
        57410 => keypad(KeyCode::Char('/')),
        57411 => keypad(KeyCode::Char('*')),
        57412 => keypad(KeyCode::Char('-')),
        57413 => keypad(KeyCode::Char('+')),
        57414 => keypad(KeyCode::Enter),
        57415 => keypad(KeyCode::Char('=')),
        57416 => keypad(KeyCode::Char(',')),
        57417 => keypad(KeyCode::Left),
        57418 => keypad(KeyCode::Right),
        57419 => keypad(KeyCode::Up),
        57420 => keypad(KeyCode::Down),
        57421 => keypad(KeyCode::PageUp),
        57422 => keypad(KeyCode::PageDown),
        57423 => keypad(KeyCode::Home),
        57424 => keypad(KeyCode::End),
        57425 => keypad(KeyCode::Insert),
        57426 => keypad(KeyCode::Delete),
        57427 => keypad(KeyCode::KeypadBegin),
        57358 => plain(KeyCode::CapsLock),
        57359 => plain(KeyCode::ScrollLock),
        57360 => plain(KeyCode::NumLock),
        57361 => plain(KeyCode::PrintScreen),
        57362 => plain(KeyCode::Pause),
        57363 => plain(KeyCode::Menu),
        57376..=57398 => u8::try_from(codepoint - 57376 + 13)
            .ok()
            .and_then(|n| plain(KeyCode::F(n))),
        57428 => plain(KeyCode::Media(MediaKeyCode::Play)),
        57429 => plain(KeyCode::Media(MediaKeyCode::Pause)),
        57430 => plain(KeyCode::Media(MediaKeyCode::PlayPause)),
        57431 => plain(KeyCode::Media(MediaKeyCode::Reverse)),
        57432 => plain(KeyCode::Media(MediaKeyCode::Stop)),
        57433 => plain(KeyCode::Media(MediaKeyCode::FastForward)),
        57434 => plain(KeyCode::Media(MediaKeyCode::Rewind)),
        57435 => plain(KeyCode::Media(MediaKeyCode::TrackNext)),
        57436 => plain(KeyCode::Media(MediaKeyCode::TrackPrevious)),
        57437 => plain(KeyCode::Media(MediaKeyCode::Record)),
        57438 => plain(KeyCode::Media(MediaKeyCode::LowerVolume)),
        57439 => plain(KeyCode::Media(MediaKeyCode::RaiseVolume)),
        57440 => plain(KeyCode::Media(MediaKeyCode::MuteVolume)),
        57441 => plain(KeyCode::Modifier(ModifierKeyCode::LeftShift)),
        57442 => plain(KeyCode::Modifier(ModifierKeyCode::LeftControl)),
        57443 => plain(KeyCode::Modifier(ModifierKeyCode::LeftAlt)),
        57444 => plain(KeyCode::Modifier(ModifierKeyCode::LeftSuper)),
        57445 => plain(KeyCode::Modifier(ModifierKeyCode::LeftHyper)),
        57446 => plain(KeyCode::Modifier(ModifierKeyCode::LeftMeta)),
        57447 => plain(KeyCode::Modifier(ModifierKeyCode::RightShift)),
        57448 => plain(KeyCode::Modifier(ModifierKeyCode::RightControl)),
        57449 => plain(KeyCode::Modifier(ModifierKeyCode::RightAlt)),
        57450 => plain(KeyCode::Modifier(ModifierKeyCode::RightSuper)),
        57451 => plain(KeyCode::Modifier(ModifierKeyCode::RightHyper)),
        57452 => plain(KeyCode::Modifier(ModifierKeyCode::RightMeta)),
        57453 => plain(KeyCode::Modifier(ModifierKeyCode::IsoLevel3Shift)),
        57454 => plain(KeyCode::Modifier(ModifierKeyCode::IsoLevel5Shift)),
        _ => None,
    }
}

/// A code point that is a key of its own: Escape, Enter, Tab, Backspace, a keypad or functional key, or a character.
fn codepoint_key(codepoint: u32, mods: KeyModifiers) -> Option<(KeyCode, KeyEventState)> {
    if let Some(found) = functional(codepoint) {
        return Some(found);
    }
    let code = match char::from_u32(codepoint)? {
        '\x1b' => KeyCode::Esc,
        '\r' | '\n' => KeyCode::Enter,
        '\t' if mods.contains(KeyModifiers::SHIFT) => KeyCode::BackTab,
        '\t' => KeyCode::Tab,
        '\x7f' | '\x08' => KeyCode::Backspace,
        // Unassigned kitty function keys are not text.
        ch if ('\u{e000}'..='\u{f8ff}').contains(&ch) => return None,
        ch if ch.is_control() => return None,
        ch => KeyCode::Char(ch),
    };
    Some((code, KeyEventState::NONE))
}

/// Parses `n(:n)*` fields separated by `;`; empty sub-fields read as `None`.
fn fields(body: &str) -> Option<Vec<Vec<Option<u32>>>> {
    body.split(';')
        .map(|field| {
            field
                .split(':')
                .map(|part| {
                    if part.is_empty() {
                        Ok(None)
                    } else if part.bytes().all(|byte| byte.is_ascii_digit()) {
                        part.parse::<u32>().map(Some).map_err(|_| ())
                    } else {
                        Err(())
                    }
                })
                .collect::<Result<Vec<_>, ()>>()
                .ok()
        })
        .collect()
}

/// The modifier field and event type of `field` (`mod[:event]`), as a bit mask and kind.
fn mask_and_kind(field: Option<&Vec<Option<u32>>>) -> (u32, KeyEventKind) {
    let Some(field) = field else {
        return (0, KeyEventKind::Press);
    };
    let mask = field
        .first()
        .copied()
        .flatten()
        .map_or(0, |value| value.saturating_sub(1));
    (mask, kind_of(field.get(1).copied().flatten()))
}

/// `CSI cp[:shifted[:base]][;mod[:event]] u`.
fn kitty_key(body: &str) -> Option<Event> {
    let fields = fields(body)?;
    if fields.len() > 2 {
        return None;
    }
    let keys = fields.first()?;
    let codepoint = keys.first().copied().flatten()?;
    let shifted = keys.get(1).copied().flatten();
    let base = keys.get(2).copied().flatten();
    let (mask, kind) = mask_and_kind(fields.get(1));
    let (mut mods, lock) = modifiers(mask);
    let (mut code, state) = codepoint_key(codepoint, mods)?;
    // A modifier key reports itself as held.
    if let KeyCode::Modifier(modifier) = code {
        mods |= match modifier {
            ModifierKeyCode::LeftShift | ModifierKeyCode::RightShift => KeyModifiers::SHIFT,
            ModifierKeyCode::LeftControl | ModifierKeyCode::RightControl => KeyModifiers::CONTROL,
            ModifierKeyCode::LeftAlt | ModifierKeyCode::RightAlt => KeyModifiers::ALT,
            ModifierKeyCode::LeftSuper | ModifierKeyCode::RightSuper => KeyModifiers::SUPER,
            ModifierKeyCode::LeftHyper | ModifierKeyCode::RightHyper => KeyModifiers::HYPER,
            ModifierKeyCode::LeftMeta | ModifierKeyCode::RightMeta => KeyModifiers::META,
            _ => KeyModifiers::NONE,
        };
    }
    if let KeyCode::Char(ch) = code {
        let latin = ch.is_ascii_alphanumeric() || is_symbol_key(ch);
        if mods.contains(KeyModifiers::SHIFT)
            && let Some(shifted) = shifted.and_then(char::from_u32)
        {
            // The shifted character in the keyboard's layout (alternate keys): Shift is spent on it.
            code = KeyCode::Char(shifted);
            mods.remove(KeyModifiers::SHIFT);
        } else if !latin
            && mods.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
            && let Some(base) = base.and_then(char::from_u32)
        {
            // A chord on a non-Latin layout names the key's position on a PC-101 layout (Ctrl+С is Ctrl+C).
            code = KeyCode::Char(base);
        }
    }
    Some(Event::Key(KeyEvent::new_with_kind_and_state(
        code,
        mods,
        kind,
        state | lock,
    )))
}

/// `CSI 27 ; mod ; key ~` (xterm modifyOtherKeys): the character produced, with the modifiers held. Shift that made a
/// symbol is spent on it (`!` is not Shift+!).
fn modify_other_keys(mask: u32, codepoint: u32) -> Option<Event> {
    let (mut mods, state) = modifiers(mask);
    let (code, keypad) = codepoint_key(codepoint, mods)?;
    if let KeyCode::Char(ch) = code
        && is_shifted_symbol(ch)
    {
        mods.remove(KeyModifiers::SHIFT);
    }
    Some(Event::Key(KeyEvent::new_with_kind_and_state(
        code,
        mods,
        KeyEventKind::Press,
        state | keypad,
    )))
}

/// `CSI n [; mod[:event]] ~`.
fn tilde_key(body: &str) -> Option<Event> {
    let fields = fields(body)?;
    let number = fields.first()?.first().copied().flatten()?;
    if number == 27 {
        let mask = fields.get(1)?.first().copied().flatten()?.saturating_sub(1);
        let codepoint = fields.get(2)?.first().copied().flatten()?;
        return modify_other_keys(mask, codepoint);
    }
    let code = match number {
        1 | 7 => KeyCode::Home,
        2 => KeyCode::Insert,
        3 => KeyCode::Delete,
        4 | 8 => KeyCode::End,
        5 => KeyCode::PageUp,
        6 => KeyCode::PageDown,
        11..=15 => KeyCode::F(u8::try_from(number - 10).ok()?),
        17..=21 => KeyCode::F(u8::try_from(number - 11).ok()?),
        23..=26 => KeyCode::F(u8::try_from(number - 12).ok()?),
        28 | 29 => KeyCode::F(u8::try_from(number - 15).ok()?),
        31..=34 => KeyCode::F(u8::try_from(number - 17).ok()?),
        _ => return None,
    };
    let (mask, kind) = mask_and_kind(fields.get(1));
    let (mods, state) = modifiers(mask);
    Some(Event::Key(KeyEvent::new_with_kind_and_state(
        code, mods, kind, state,
    )))
}

/// `CSI [1;mod[:event]] X` for arrows, Home, End and F1-F4.
fn letter_key(body: &str, last: char) -> Option<Event> {
    let code = match last {
        'A' => KeyCode::Up,
        'B' => KeyCode::Down,
        'C' => KeyCode::Right,
        'D' => KeyCode::Left,
        'H' => KeyCode::Home,
        'F' => KeyCode::End,
        'P' => KeyCode::F(1),
        'Q' => KeyCode::F(2),
        'R' => KeyCode::F(3),
        'S' => KeyCode::F(4),
        _ => return None,
    };
    if body.is_empty() {
        return Some(key(code, KeyModifiers::NONE));
    }
    let fields = fields(body)?;
    let (mask, kind) = mask_and_kind(fields.get(1));
    let (mods, state) = modifiers(mask);
    Some(Event::Key(KeyEvent::new_with_kind_and_state(
        code, mods, kind, state,
    )))
}

/// The mouse button byte (`parse_cb`).
fn mouse_kind(cb: u32) -> Option<(MouseEventKind, KeyModifiers)> {
    let button = (cb & 0b11) | ((cb & 0b1100_0000) >> 4);
    let dragging = cb & 0b10_0000 != 0;
    let kind = match (button, dragging) {
        (0, false) => MouseEventKind::Down(MouseButton::Left),
        (1, false) => MouseEventKind::Down(MouseButton::Middle),
        (2, false) => MouseEventKind::Down(MouseButton::Right),
        (0, true) => MouseEventKind::Drag(MouseButton::Left),
        (1, true) => MouseEventKind::Drag(MouseButton::Middle),
        (2, true) => MouseEventKind::Drag(MouseButton::Right),
        (3, false) => MouseEventKind::Up(MouseButton::Left),
        (3..=5, true) => MouseEventKind::Moved,
        (4, false) => MouseEventKind::ScrollUp,
        (5, false) => MouseEventKind::ScrollDown,
        (6, false) => MouseEventKind::ScrollLeft,
        (7, false) => MouseEventKind::ScrollRight,
        _ => return None,
    };
    let mut mods = KeyModifiers::NONE;
    if cb & 0b100 != 0 {
        mods |= KeyModifiers::SHIFT;
    }
    if cb & 0b1000 != 0 {
        mods |= KeyModifiers::ALT;
    }
    if cb & 0b1_0000 != 0 {
        mods |= KeyModifiers::CONTROL;
    }
    Some((kind, mods))
}

fn mouse(cb: u32, x: u32, y: u32, release: bool) -> Option<Event> {
    let (mut kind, modifiers) = mouse_kind(cb)?;
    if release && let MouseEventKind::Down(button) = kind {
        kind = MouseEventKind::Up(button);
    }
    Some(Event::Mouse(MouseEvent {
        kind,
        column: u16::try_from(x.checked_sub(1)?).ok()?,
        row: u16::try_from(y.checked_sub(1)?).ok()?,
        modifiers,
    }))
}

/// `ESC [ < b ; x ; y M|m`.
fn sgr_mouse(payload: &str) -> Option<Event> {
    let release = payload.ends_with('m');
    let body = payload.get(..payload.len().checked_sub(1)?)?;
    let mut parts = body.split(';').map(str::parse::<u32>);
    let (cb, x, y) = (
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    );
    mouse(cb, x, y, release)
}

/// An OSC reply: a colour for 10, 11 and 4, anything else a plain report.
fn osc_reply(sequence: &str) -> Reply {
    let body = sequence
        .trim_start_matches("\x1b]")
        .trim_end_matches('\x07')
        .trim_end_matches("\x1b\\");
    let mut parts = body.splitn(3, ';');
    let target = match parts.next() {
        Some("10") => Some(ColorTarget::Foreground),
        Some("11") => Some(ColorTarget::Background),
        Some("4") => parts
            .next()
            .and_then(|index| index.parse::<u8>().ok())
            .map(ColorTarget::Palette),
        _ => None,
    };
    match (target, parts.next()) {
        (Some(target), Some(value)) => Reply::Color {
            target,
            rgb: parse_osc_color(value),
        },
        _ => Reply::Other,
    }
}

/// A CSI sequence (`ESC [` stripped).
fn csi(payload: &str) -> Option<Parsed> {
    let last = payload.chars().last()?;
    let body = &payload[..payload.len() - last.len_utf8()];
    if let Some(query) = body.strip_prefix('?') {
        // Replies to `CSI ? …` queries.
        return Some(Parsed::Reply(match last {
            'c' => Reply::DeviceAttributes {
                sixel: query.split(';').any(|param| param == "4"),
            },
            'u' => query.parse::<u16>().map_or(Reply::Other, Reply::KittyFlags),
            'y' => query
                .strip_suffix('$')
                .and_then(|pair| pair.split_once(';'))
                .and_then(|(mode, state)| Some((mode.parse().ok()?, state.parse().ok()?)))
                .map_or(Reply::Other, |(mode, state)| Reply::Mode { mode, state }),
            _ => Reply::Other,
        }));
    }
    if last == 't'
        && let Some((height, width)) = body
            .strip_prefix("6;")
            .and_then(|rest| rest.split_once(';'))
            .and_then(|(h, w)| Some((h.parse::<u16>().ok()?, w.parse::<u16>().ok()?)))
        && width > 0
        && height > 0
    {
        return Some(Parsed::Reply(Reply::CellSize { width, height }));
    }
    if body.starts_with('>') || last == 't' || last == 'n' {
        // Secondary DA, window reports, status reports.
        return Some(Parsed::Reply(Reply::Other));
    }
    if last == 'R' {
        // `CSI 1;mod[:event] R` is modified F3 in xterm/kitty (`encode.rs` emits it); cursor position reports
        // (`CSI row;col R`) have row != 1 or a column above the modifier mask range, and this client never sends DSR.
        let is_modified_f3 = body.strip_prefix("1;").is_some_and(|rest| {
            let mut parts = rest.split(':');
            let mask = parts.next().and_then(|s| s.parse::<u32>().ok());
            let event_ok = match parts.next() {
                None => true,
                Some(ev) => matches!(ev, "1" | "2" | "3") && parts.next().is_none(),
            };
            event_ok && mask.is_some_and(|m| (1..=16).contains(&m))
        });
        if !is_modified_f3 {
            return Some(Parsed::Reply(Reply::Other));
        }
    }
    let event = match (body, last) {
        ("", 'I') => Event::FocusGained,
        ("", 'O') => Event::FocusLost,
        ("", 'Z') => Event::Key(KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT)),
        // rxvt: shifted arrows and functional keys.
        ("", 'a') => key(KeyCode::Up, KeyModifiers::SHIFT),
        ("", 'b') => key(KeyCode::Down, KeyModifiers::SHIFT),
        ("", 'c') => key(KeyCode::Right, KeyModifiers::SHIFT),
        ("", 'd') => key(KeyCode::Left, KeyModifiers::SHIFT),
        ("[", 'A'..='E') => key(
            KeyCode::F(u8::try_from(u32::from(last) - u32::from('A') + 1).ok()?),
            KeyModifiers::NONE,
        ),
        ("[5", '~') => key(KeyCode::PageUp, KeyModifiers::NONE),
        ("[6", '~') => key(KeyCode::PageDown, KeyModifiers::NONE),
        (number, '$' | '^') => {
            let mods = if last == '$' {
                KeyModifiers::SHIFT
            } else {
                KeyModifiers::CONTROL
            };
            let code = match number {
                "2" => KeyCode::Insert,
                "3" => KeyCode::Delete,
                "5" => KeyCode::PageUp,
                "6" => KeyCode::PageDown,
                "7" => KeyCode::Home,
                "8" => KeyCode::End,
                _ => return None,
            };
            key(code, mods)
        }
        (body, 'u') => return kitty_key(body).map(|event| Parsed::Events(vec![event])),
        (body, '~') => return tilde_key(body).map(|event| Parsed::Events(vec![event])),
        (body, _) => return letter_key(body, last).map(|event| Parsed::Events(vec![event])),
    };
    Some(Parsed::Events(vec![event]))
}

/// One complete sequence. `None` when it means nothing (an unknown or malformed sequence is dropped, never typed).
pub fn parse(sequence: &str, mode: KeyMode) -> Option<Parsed> {
    let events = |events: Vec<Event>| Some(Parsed::Events(events));
    let mut chars = sequence.chars();
    match (chars.next(), chars.next(), chars.next()) {
        (Some(ch), None, _) => return plain_key(ch, mode).map(|event| Parsed::Events(vec![event])),
        // `ESC x`, also `ESC [`, `ESC O` and `ESC ]` flushed on their own: Alt plus the key.
        (Some('\x1b'), Some(ch), None) => {
            return alt_key(ch, mode).map(|event| Parsed::Events(vec![event]));
        }
        _ => {}
    }
    if sequence.starts_with("\x1b]") {
        return Some(Parsed::Reply(osc_reply(sequence)));
    }
    if let Some(apc) = sequence.strip_prefix("\x1b_") {
        let body = apc
            .strip_suffix("\x1b\\")
            .or_else(|| apc.strip_suffix('\x07'))
            .unwrap_or(apc);
        if body == "Gi=31;OK" {
            return Some(Parsed::Reply(Reply::KittyGraphics));
        }
        return Some(Parsed::Reply(Reply::Other));
    }
    if sequence.starts_with("\x1bP") {
        return Some(Parsed::Reply(Reply::Other));
    }
    if let Some(payload) = sequence.strip_prefix("\x1b[<") {
        return sgr_mouse(payload).map(|event| Parsed::Events(vec![event]));
    }
    if let Some(bytes) = sequence.strip_prefix("\x1b[M") {
        // X10 mouse: three bytes offset by 32.
        let mut chars = bytes.chars().map(|ch| u32::from(ch).saturating_sub(32));
        let (cb, x, y) = (chars.next()?, chars.next()?, chars.next()?);
        return mouse(cb, x, y, false).map(|event| Parsed::Events(vec![event]));
    }
    if let Some(payload) = sequence.strip_prefix("\x1b[") {
        return csi(payload);
    }
    if let Some(ss3) = sequence.strip_prefix("\x1bO") {
        let code = match ss3 {
            "A" => KeyCode::Up,
            "B" => KeyCode::Down,
            "C" => KeyCode::Right,
            "D" => KeyCode::Left,
            "H" => KeyCode::Home,
            "F" => KeyCode::End,
            "M" => KeyCode::Enter,
            "P" => KeyCode::F(1),
            "Q" => KeyCode::F(2),
            "R" => KeyCode::F(3),
            "S" => KeyCode::F(4),
            // rxvt: Ctrl+arrows.
            "a" => return events(vec![key(KeyCode::Up, KeyModifiers::CONTROL)]),
            "b" => return events(vec![key(KeyCode::Down, KeyModifiers::CONTROL)]),
            "c" => return events(vec![key(KeyCode::Right, KeyModifiers::CONTROL)]),
            "d" => return events(vec![key(KeyCode::Left, KeyModifiers::CONTROL)]),
            _ => return None,
        };
        return events(vec![key(code, KeyModifiers::NONE)]);
    }
    None
}

/// `ESC x`: Alt plus a key. A letter stays a letter (`ESC b` is Alt+B, which the keymap binds beside Alt+Left for word
/// motion, as the TypeScript bindings do); `ESC CR` is Shift+Enter under the kitty protocol and in VS Code.
fn alt_key(ch: char, mode: KeyMode) -> Option<Event> {
    let alt = KeyModifiers::ALT;
    Some(match ch {
        // Two Escape presses in one read (`splitDoubleEscape`) are handled by the decoder; this is Ctrl+Alt+[.
        '\x1b' => key(KeyCode::Char('['), KeyModifiers::CONTROL | alt),
        '\r' if mode.kitty || mode.vscode => key(KeyCode::Enter, KeyModifiers::SHIFT),
        '\r' => key(KeyCode::Enter, alt),
        '\x7f' | '\x08' => key(KeyCode::Backspace, alt),
        ' ' => key(KeyCode::Char(' '), alt),
        '\x1c' => key(KeyCode::Char('\\'), KeyModifiers::CONTROL | alt),
        '\x1d' => key(KeyCode::Char(']'), KeyModifiers::CONTROL | alt),
        '\x1f' => key(KeyCode::Char('-'), KeyModifiers::CONTROL | alt),
        '\x01'..='\x1a' => key(
            KeyCode::Char(char::from(u8::try_from(ch).ok()? + 0x60)),
            KeyModifiers::CONTROL | alt,
        ),
        ch if ch.is_control() => return None,
        ch => char_key(ch, alt),
    })
}

/// One byte or character on its own.
fn plain_key(ch: char, mode: KeyMode) -> Option<Event> {
    let ctrl = KeyModifiers::CONTROL;
    Some(match ch {
        '\x1b' => key(KeyCode::Esc, KeyModifiers::NONE),
        '\r' => key(KeyCode::Enter, KeyModifiers::NONE),
        // Ghostty's Shift+Enter under the kitty protocol; else the byte Ctrl+J sends (both insert a new line).
        '\n' if mode.kitty => key(KeyCode::Enter, KeyModifiers::SHIFT),
        '\n' => key(KeyCode::Char('j'), ctrl),
        '\t' => key(KeyCode::Tab, KeyModifiers::NONE),
        '\x7f' => key(KeyCode::Backspace, KeyModifiers::NONE),
        '\x08' if mode.windows_terminal => key(KeyCode::Backspace, ctrl),
        '\x08' => key(KeyCode::Backspace, KeyModifiers::NONE),
        '\0' => key(KeyCode::Char(' '), ctrl),
        '\x1c' => key(KeyCode::Char('\\'), ctrl),
        '\x1d' => key(KeyCode::Char(']'), ctrl),
        '\x1e' => key(KeyCode::Char('6'), ctrl),
        '\x1f' => key(KeyCode::Char('-'), ctrl),
        '\x01'..='\x1a' => key(
            KeyCode::Char(char::from(u8::try_from(ch).ok()? + 0x60)),
            ctrl,
        ),
        ch if ch.is_control() => return None,
        ch => char_key(ch, KeyModifiers::NONE),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(sequence: &str) -> Option<Event> {
        one_in(sequence, KeyMode::default())
    }

    fn one_in(sequence: &str, mode: KeyMode) -> Option<Event> {
        match parse(sequence, mode) {
            Some(Parsed::Events(mut events)) if events.len() == 1 => events.pop(),
            _ => None,
        }
    }

    fn k(code: KeyCode, mods: KeyModifiers) -> Option<Event> {
        Some(key(code, mods))
    }

    #[test]
    fn modify_other_keys_tells_chords_apart() {
        let shift = KeyModifiers::SHIFT;
        let ctrl = KeyModifiers::CONTROL;
        assert_eq!(one("\x1b[27;2;13~"), k(KeyCode::Enter, shift));
        assert_eq!(one("\x1b[27;5;13~"), k(KeyCode::Enter, ctrl));
        assert_eq!(one("\x1b[27;6;72~"), k(KeyCode::Char('H'), shift | ctrl));
        // Shift that made `!` is spent on it.
        assert_eq!(one("\x1b[27;6;33~"), k(KeyCode::Char('!'), ctrl));
        assert_eq!(
            one("\x1b[27;3;97~"),
            k(KeyCode::Char('a'), KeyModifiers::ALT)
        );
        assert_eq!(one("\x1b[27;2;9~"), k(KeyCode::BackTab, shift));
        assert_eq!(one("\x1b[27;5;127~"), k(KeyCode::Backspace, ctrl));
    }

    #[test]
    fn kitty_keys_with_alternate_keys_event_types_and_layouts() {
        let ctrl = KeyModifiers::CONTROL;
        assert_eq!(one("\x1b[97;5u"), k(KeyCode::Char('a'), ctrl));
        assert_eq!(one("\x1b[13;2u"), k(KeyCode::Enter, KeyModifiers::SHIFT));
        // Shift with the shifted key reported: the key is the shifted character.
        assert_eq!(
            one("\x1b[49:33;2u"),
            k(KeyCode::Char('!'), KeyModifiers::NONE)
        );
        // Ctrl+С on a Cyrillic layout is Ctrl+C by its base-layout key.
        assert_eq!(one("\x1b[1089::99;5u"), k(KeyCode::Char('c'), ctrl));
        // Plain Cyrillic text stays text.
        assert_eq!(
            one("\x1b[1089::99u"),
            k(KeyCode::Char('с'), KeyModifiers::NONE)
        );
        let release = one("\x1b[97;1:3u");
        assert!(
            matches!(
                release,
                Some(Event::Key(KeyEvent {
                    kind: KeyEventKind::Release,
                    ..
                }))
            ),
            "{release:?}"
        );
        assert!(matches!(
            one("\x1b[57414u"),
            Some(Event::Key(KeyEvent { code: KeyCode::Enter, state, .. })) if state.contains(KeyEventState::KEYPAD)
        ));
        assert!(matches!(
            one("\x1b[57399u"),
            Some(Event::Key(KeyEvent {
                code: KeyCode::Char('0'),
                ..
            }))
        ));
        // An unassigned private-use code point is not typed.
        assert_eq!(parse("\x1b[57999u", KeyMode::default()), None);
        assert_eq!(one("\x1b[1;5A"), k(KeyCode::Up, ctrl));
        assert_eq!(one("\x1b[3;2~"), k(KeyCode::Delete, KeyModifiers::SHIFT));
        assert_eq!(one("\x1b[15~"), k(KeyCode::F(5), KeyModifiers::NONE));
    }

    #[test]
    fn legacy_bytes_follow_the_typescript_tables() {
        let none = KeyModifiers::NONE;
        let alt = KeyModifiers::ALT;
        assert_eq!(one("\r"), k(KeyCode::Enter, none));
        assert_eq!(one("\n"), k(KeyCode::Char('j'), KeyModifiers::CONTROL));
        let kitty = KeyMode {
            kitty: true,
            ..KeyMode::default()
        };
        assert_eq!(one_in("\n", kitty), k(KeyCode::Enter, KeyModifiers::SHIFT));
        assert_eq!(
            one_in("\x1b\r", kitty),
            k(KeyCode::Enter, KeyModifiers::SHIFT)
        );
        assert_eq!(one("\x1b\r"), k(KeyCode::Enter, alt));
        let vscode = KeyMode {
            vscode: true,
            ..KeyMode::default()
        };
        assert_eq!(
            one_in("\x1b\r", vscode),
            k(KeyCode::Enter, KeyModifiers::SHIFT)
        );
        assert_eq!(one_in("\r", vscode), k(KeyCode::Enter, none));
        assert_eq!(one("\x03"), k(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert_eq!(one("\x1bb"), k(KeyCode::Char('b'), alt));
        assert_eq!(one("\x1bx"), k(KeyCode::Char('x'), alt));
        assert_eq!(
            one("\x1b\x01"),
            k(KeyCode::Char('a'), KeyModifiers::CONTROL | alt)
        );
        assert_eq!(one("\x1b[a"), k(KeyCode::Up, KeyModifiers::SHIFT));
        assert_eq!(one("\x1bOd"), k(KeyCode::Left, KeyModifiers::CONTROL));
        assert_eq!(one("\x1b[7^"), k(KeyCode::Home, KeyModifiers::CONTROL));
        assert_eq!(one("\x1b[[A"), k(KeyCode::F(1), none));
        assert_eq!(one("\x1bOM"), k(KeyCode::Enter, none));
        assert_eq!(one("\x1b[Z"), k(KeyCode::BackTab, KeyModifiers::SHIFT));
        assert_eq!(one("A"), k(KeyCode::Char('A'), KeyModifiers::SHIFT));
        let wt = KeyMode {
            windows_terminal: true,
            ..KeyMode::default()
        };
        assert_eq!(
            one_in("\x08", wt),
            k(KeyCode::Backspace, KeyModifiers::CONTROL)
        );
        assert_eq!(one("\x08"), k(KeyCode::Backspace, none));
    }

    #[test]
    fn replies_are_never_keys() {
        let reply = |sequence| match parse(sequence, KeyMode::default()) {
            Some(Parsed::Reply(reply)) => reply,
            other => panic!("{sequence:?} gave {other:?}"),
        };
        assert_eq!(
            reply("\x1b[?62;22c"),
            Reply::DeviceAttributes { sixel: false }
        );
        assert_eq!(
            reply("\x1b[?62;4;22c"),
            Reply::DeviceAttributes { sixel: true }
        );
        assert_eq!(reply("\x1b[?7u"), Reply::KittyFlags(7));
        assert_eq!(reply("\x1b_Gi=31;OK\x1b\\"), Reply::KittyGraphics);
        assert_eq!(
            reply("\x1b[6;20;10t"),
            Reply::CellSize {
                width: 10,
                height: 20
            }
        );
        assert_eq!(
            reply("\x1b[?2026;2$y"),
            Reply::Mode {
                mode: 2026,
                state: 2
            }
        );
        assert_eq!(
            reply("\x1b]11;rgb:0000/0000/0000\x1b\\"),
            Reply::Color {
                target: ColorTarget::Background,
                rgb: Some(Rgb(0, 0, 0))
            }
        );
        assert_eq!(
            reply("\x1b]4;3;rgb:ffff/0000/0000\x07"),
            Reply::Color {
                target: ColorTarget::Palette(3),
                rgb: Some(Rgb(255, 0, 0))
            }
        );
        assert_eq!(reply("\x1b_Gi=1;OK\x1b\\"), Reply::Other);
        assert_eq!(reply("\x1bP>|kitty\x1b\\"), Reply::Other);
        assert_eq!(reply("\x1b[12;40R"), Reply::Other);
    }

    #[test]
    fn mouse_and_focus() {
        assert_eq!(
            one("\x1b[<0;3;4M"),
            Some(Event::Mouse(MouseEvent {
                kind: MouseEventKind::Down(MouseButton::Left),
                column: 2,
                row: 3,
                modifiers: KeyModifiers::NONE
            }))
        );
        assert!(matches!(
            one("\x1b[<0;3;4m"),
            Some(Event::Mouse(MouseEvent {
                kind: MouseEventKind::Up(MouseButton::Left),
                ..
            }))
        ));
        assert!(matches!(
            one("\x1b[<65;1;1M"),
            Some(Event::Mouse(MouseEvent {
                kind: MouseEventKind::ScrollDown,
                ..
            }))
        ));
        assert!(matches!(
            one("\x1b[<35;9;9M"),
            Some(Event::Mouse(MouseEvent {
                kind: MouseEventKind::Moved,
                ..
            }))
        ));
        assert_eq!(one("\x1b[I"), Some(Event::FocusGained));
        assert_eq!(one("\x1b[O"), Some(Event::FocusLost));
        assert_eq!(
            parse("\x1b[<0;0;4M", KeyMode::default()),
            None,
            "a zero column is malformed"
        );
    }
}
