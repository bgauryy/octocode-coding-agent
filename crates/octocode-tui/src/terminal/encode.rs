//! A key press as the byte sequence a terminal sends for it (legacy encoding, with the xterm modifier form for
//! modified cursor keys). The host's components read keys as these sequences (`matchesKey`).

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

/// `key` as terminal input, or `None` for a key with no sequence (a lone modifier, media keys).
pub fn encode_key(key: &KeyEvent) -> Option<String> {
    let mods = key.modifiers;
    let shift = mods.contains(KeyModifiers::SHIFT);
    let alt = mods.contains(KeyModifiers::ALT);
    let ctrl = mods.contains(KeyModifiers::CONTROL);
    // The xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4).
    let param = 1 + u8::from(shift) + 2 * u8::from(alt) + 4 * u8::from(ctrl);
    let csi = |final_byte: char| {
        if param == 1 {
            format!("\x1b[{final_byte}")
        } else {
            format!("\x1b[1;{param}{final_byte}")
        }
    };
    let tilde = |number: u8| {
        if param == 1 {
            format!("\x1b[{number}~")
        } else {
            format!("\x1b[{number};{param}~")
        }
    };
    let prefix = |text: String| if alt { format!("\x1b{text}") } else { text };
    Some(match key.code {
        KeyCode::Char(ch) if ctrl => {
            let lower = ch.to_ascii_lowercase();
            match lower {
                'a'..='z' => prefix(char::from(lower as u8 - b'a' + 1).to_string()),
                ' ' | '@' => prefix("\0".to_string()),
                '[' => prefix("\x1b".to_string()),
                '\\' => prefix("\x1c".to_string()),
                ']' => prefix("\x1d".to_string()),
                '^' => prefix("\x1e".to_string()),
                '_' | '/' => prefix("\x1f".to_string()),
                _ => return None,
            }
        }
        KeyCode::Char(ch) => prefix(ch.to_string()),
        KeyCode::Enter if shift || ctrl => format!("\x1b[13;{param}u"),
        KeyCode::Enter => prefix("\r".to_string()),
        KeyCode::BackTab => {
            if alt || ctrl {
                let backtab_param = 1 + 1 + 2 * u8::from(alt) + 4 * u8::from(ctrl);
                format!("\x1b[9;{backtab_param}u")
            } else {
                "\x1b[Z".to_string()
            }
        }
        KeyCode::Tab if alt || ctrl => format!("\x1b[9;{param}u"),
        KeyCode::Tab if shift => "\x1b[Z".to_string(),
        KeyCode::Tab => "\t".to_string(),
        KeyCode::Esc => prefix("\x1b".to_string()),
        KeyCode::Backspace if ctrl || shift => format!("\x1b[127;{param}u"),
        KeyCode::Backspace => prefix("\x7f".to_string()),
        KeyCode::Up => csi('A'),
        KeyCode::Down => csi('B'),
        KeyCode::Right => csi('C'),
        KeyCode::Left => csi('D'),
        KeyCode::Home => csi('H'),
        KeyCode::End => csi('F'),
        KeyCode::Insert => tilde(2),
        KeyCode::Delete => tilde(3),
        KeyCode::PageUp => tilde(5),
        KeyCode::PageDown => tilde(6),
        KeyCode::F(n @ 1..=4) => {
            let letter = char::from(b'P' + n - 1);
            if param == 1 {
                format!("\x1bO{letter}")
            } else {
                format!("\x1b[1;{param}{letter}")
            }
        }
        KeyCode::F(n @ 5..=12) => tilde([15, 17, 18, 19, 20, 21, 23, 24][usize::from(n - 5)]),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(code: KeyCode, modifiers: KeyModifiers) -> Option<String> {
        encode_key(&KeyEvent::new(code, modifiers))
    }

    #[test]
    fn encodes_the_keys_components_read() {
        assert_eq!(
            press(KeyCode::Esc, KeyModifiers::NONE).as_deref(),
            Some("\x1b")
        );
        assert_eq!(
            press(KeyCode::Enter, KeyModifiers::NONE).as_deref(),
            Some("\r")
        );
        assert_eq!(
            press(KeyCode::Char('q'), KeyModifiers::NONE).as_deref(),
            Some("q")
        );
        assert_eq!(
            press(KeyCode::Char('c'), KeyModifiers::CONTROL).as_deref(),
            Some("\x03")
        );
        assert_eq!(
            press(KeyCode::Up, KeyModifiers::NONE).as_deref(),
            Some("\x1b[A")
        );
        assert_eq!(
            press(KeyCode::Up, KeyModifiers::SHIFT).as_deref(),
            Some("\x1b[1;2A")
        );
        assert_eq!(
            press(KeyCode::Left, KeyModifiers::CONTROL).as_deref(),
            Some("\x1b[1;5D")
        );
        assert_eq!(
            press(KeyCode::BackTab, KeyModifiers::SHIFT).as_deref(),
            Some("\x1b[Z")
        );
        assert_eq!(
            press(KeyCode::PageDown, KeyModifiers::NONE).as_deref(),
            Some("\x1b[6~")
        );
        assert_eq!(
            press(KeyCode::Char('x'), KeyModifiers::ALT).as_deref(),
            Some("\x1bx")
        );
        assert_eq!(
            press(KeyCode::F(5), KeyModifiers::NONE).as_deref(),
            Some("\x1b[15~")
        );
        assert_eq!(press(KeyCode::Char('1'), KeyModifiers::CONTROL), None);
    }

    #[test]
    fn encodes_modified_enter_backspace_backtab_and_ctrl_punctuation() {
        assert_eq!(
            press(KeyCode::Enter, KeyModifiers::SHIFT).as_deref(),
            Some("\x1b[13;2u")
        );
        assert_eq!(
            press(KeyCode::Enter, KeyModifiers::CONTROL).as_deref(),
            Some("\x1b[13;5u")
        );
        assert_ne!(
            press(KeyCode::Enter, KeyModifiers::SHIFT),
            press(KeyCode::Enter, KeyModifiers::NONE)
        );
        assert_ne!(
            press(KeyCode::Enter, KeyModifiers::CONTROL),
            press(KeyCode::Enter, KeyModifiers::NONE)
        );
        assert_eq!(
            press(KeyCode::Backspace, KeyModifiers::CONTROL).as_deref(),
            Some("\x1b[127;5u")
        );
        assert_eq!(
            press(KeyCode::BackTab, KeyModifiers::ALT).as_deref(),
            Some("\x1b[9;4u")
        );
        assert_eq!(
            press(KeyCode::BackTab, KeyModifiers::ALT | KeyModifiers::SHIFT).as_deref(),
            Some("\x1b[9;4u")
        );
        assert_eq!(
            press(KeyCode::Char('/'), KeyModifiers::CONTROL).as_deref(),
            Some("\x1f")
        );
        assert_eq!(
            press(KeyCode::Char('_'), KeyModifiers::CONTROL).as_deref(),
            Some("\x1f")
        );
        assert_eq!(
            press(KeyCode::Char('^'), KeyModifiers::CONTROL).as_deref(),
            Some("\x1e")
        );
    }
}
