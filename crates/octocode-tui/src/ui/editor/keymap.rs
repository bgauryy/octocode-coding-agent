//! Editor commands (`tui.editor.*`, `tui.input.*` ids of `keymap.rs`) to `EditorAction`s, and the few keys the
//! TypeScript editor handles in code rather than through its registry.
//!
//! Chords live in `keymap.rs` (data); this file maps command ids only. Submit, follow-up,
//! jump-to-character, the clipboard paste and the escape chain need view or session state and are handled by
//! `ui/editor.rs`.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

use crate::keymap::cmd;
use crate::store::EditorAction;

/// The editor action an editor command id performs.
pub fn action_for(command: &str) -> Option<EditorAction> {
    Some(match command {
        cmd::CURSOR_UP => EditorAction::Up,
        cmd::CURSOR_DOWN => EditorAction::Down,
        cmd::CURSOR_LEFT => EditorAction::Left,
        cmd::CURSOR_RIGHT => EditorAction::Right,
        cmd::WORD_LEFT => EditorAction::WordLeft,
        cmd::WORD_RIGHT => EditorAction::WordRight,
        cmd::LINE_START => EditorAction::Home,
        cmd::LINE_END => EditorAction::End,
        cmd::DELETE_BACK => EditorAction::Backspace,
        cmd::DELETE_FORWARD => EditorAction::Delete,
        cmd::DELETE_WORD_BACK => EditorAction::KillWordBack,
        cmd::DELETE_WORD_FORWARD => EditorAction::KillWordForward,
        cmd::DELETE_TO_LINE_START => EditorAction::KillLineBack,
        cmd::DELETE_TO_LINE_END => EditorAction::KillLineForward,
        cmd::YANK => EditorAction::Yank,
        cmd::YANK_POP => EditorAction::YankPop,
        cmd::UNDO => EditorAction::Undo,
        cmd::NEW_LINE => EditorAction::Newline,
        cmd::EDITOR_PAGE_UP => EditorAction::PageUp,
        cmd::EDITOR_PAGE_DOWN => EditorAction::PageDown,
        cmd::HISTORY_PREVIOUS => EditorAction::HistoryPrevious,
        cmd::HISTORY_NEXT => EditorAction::HistoryNext,
        _ => return None,
    })
}

/// The character a key types: no Ctrl, Alt or Super (Shift only changes the character), and not a control code.
pub fn typed_char(key: &KeyEvent) -> Option<char> {
    if key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
    {
        return None;
    }
    match key.code {
        KeyCode::Char(ch) if !ch.is_control() => Some(ch),
        _ => None,
    }
}

/// Keys the TypeScript editor takes in code: Shift+Space types a space, Shift+Backspace and Shift+Delete delete
/// (`input.ts:163-170`, `:309-312`).
pub fn shift_variant(key: &KeyEvent) -> Option<EditorAction> {
    if key.modifiers != KeyModifiers::SHIFT {
        return None;
    }
    match key.code {
        KeyCode::Char(' ') => Some(EditorAction::Insert(' ')),
        KeyCode::Backspace => Some(EditorAction::Backspace),
        KeyCode::Delete => Some(EditorAction::Delete),
        _ => None,
    }
}

/// The chord a legacy terminal means by a control byte crossterm decodes as a digit: 0x1c is `ctrl+\`, 0x1d
/// `ctrl+]`, 0x1f `ctrl+-` (`keys/parse.ts:103-110`; crossterm reads them as Ctrl+4, Ctrl+5, Ctrl+7). An ESC before
/// the byte adds Alt (`ctrl+alt+]`, the backward jump).
pub fn legacy_alias(key: &KeyEvent) -> Option<KeyEvent> {
    if !key.modifiers.contains(KeyModifiers::CONTROL) {
        return None;
    }
    let ch = match key.code {
        KeyCode::Char('4') => '\\',
        KeyCode::Char('5') => ']',
        KeyCode::Char('7') => '-',
        _ => return None,
    };
    Some(KeyEvent {
        code: KeyCode::Char(ch),
        ..*key
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, modifiers)
    }

    #[test]
    fn maps_every_editor_command() {
        for command in [
            cmd::CURSOR_UP,
            cmd::DELETE_TO_LINE_END,
            cmd::YANK_POP,
            cmd::EDITOR_PAGE_UP,
            cmd::HISTORY_NEXT,
        ] {
            assert!(action_for(command).is_some(), "{command}");
        }
        assert_eq!(action_for(cmd::SUBMIT), None);
        assert_eq!(action_for(cmd::TOOLS_EXPAND), None);
    }

    #[test]
    fn typed_characters_exclude_chords() {
        assert_eq!(
            typed_char(&key(KeyCode::Char('A'), KeyModifiers::SHIFT)),
            Some('A')
        );
        assert_eq!(
            typed_char(&key(KeyCode::Char('a'), KeyModifiers::CONTROL)),
            None
        );
        assert_eq!(
            typed_char(&key(KeyCode::Char('a'), KeyModifiers::ALT)),
            None
        );
        assert_eq!(
            typed_char(&key(KeyCode::Char('é'), KeyModifiers::NONE)),
            Some('é')
        );
        assert_eq!(typed_char(&key(KeyCode::Enter, KeyModifiers::NONE)), None);
        assert_eq!(
            shift_variant(&key(KeyCode::Char(' '), KeyModifiers::SHIFT)),
            Some(EditorAction::Insert(' '))
        );
        assert_eq!(
            shift_variant(&key(KeyCode::Backspace, KeyModifiers::SHIFT)),
            Some(EditorAction::Backspace)
        );
    }

    #[test]
    fn legacy_control_digits_mean_the_node_chords() {
        let keymap = crate::keymap::Keymap::defaults();
        let lookup = |code, mods| {
            legacy_alias(&key(code, mods))
                .and_then(|alias| keymap.command(crate::keymap::KeyContext::Editor, &alias))
        };
        // 0x1f: undo; 0x1d: jump forward; ESC 0x1d: jump backward.
        assert_eq!(
            lookup(KeyCode::Char('7'), KeyModifiers::CONTROL),
            Some(cmd::UNDO)
        );
        assert_eq!(
            lookup(KeyCode::Char('5'), KeyModifiers::CONTROL),
            Some(cmd::JUMP_FORWARD)
        );
        assert_eq!(
            lookup(
                KeyCode::Char('5'),
                KeyModifiers::CONTROL | KeyModifiers::ALT
            ),
            Some(cmd::JUMP_BACKWARD)
        );
        assert_eq!(
            legacy_alias(&key(KeyCode::Char('7'), KeyModifiers::NONE)),
            None
        );
        assert_eq!(
            legacy_alias(&key(KeyCode::Char('a'), KeyModifiers::CONTROL)),
            None
        );
    }
}
