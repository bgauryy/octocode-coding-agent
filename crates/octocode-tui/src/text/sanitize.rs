//! Terminal-text sanitizing: a Rust mirror of `sanitizeTerminalText` (`packages/common/src/sanitize.ts`).
//! Untrusted text must not carry escape sequences, bidi overrides or invisible characters into a cell. The passes run
//! in the TypeScript order, each over the whole text, so every lookaround sees the same intermediate text the regexes
//! see: OSC, then DCS/SOS/PM/APC strings, CSI and bare ESC sequences are removed with their payload; then bidi
//! formatting; then invisible characters (a zero-width joiner survives only between emoji, a variation selector only
//! after a character it can modify); then CR and CRLF become LF, line and paragraph separators become LF, and the other
//! C0/C1 controls are dropped. Tab and newline stay.

use std::borrow::Cow;

/// `NEEDS_CLEANING`: anything a pass may change.
fn needs_cleaning(ch: char) -> bool {
    matches!(
        ch,
        '\u{0}'..='\u{8}'
            | '\u{b}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{ad}'
            | '\u{34f}'
            | '\u{61c}'
            | '\u{17b4}'
            | '\u{17b5}'
            | '\u{180b}'..='\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206f}'
            | '\u{2800}'
            | '\u{3164}'
            | '\u{fe00}'..='\u{fe0f}'
            | '\u{ffa0}'
            | '\u{feff}'
            | '\u{e0000}'..='\u{e007f}'
            | '\u{e0100}'..='\u{e01ef}'
            | '\u{10eeee}'
    )
}

/// `BIDI_FORMATTING`.
fn is_bidi(ch: char) -> bool {
    matches!(ch, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{206f}')
}

/// The always-removed part of `INVISIBLE`.
fn is_invisible(ch: char) -> bool {
    matches!(
        ch,
        '\u{ad}'
            | '\u{34f}'
            | '\u{17b4}'
            | '\u{17b5}'
            | '\u{180b}'..='\u{180e}'
            | '\u{200b}'
            | '\u{200c}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2800}'
            | '\u{3164}'
            | '\u{ffa0}'
            | '\u{feff}'
            | '\u{e0000}'..='\u{e007f}'
            | '\u{10eeee}'
    )
}

fn is_selector(ch: char) -> bool {
    matches!(ch, '\u{fe00}'..='\u{fe0f}' | '\u{e0100}'..='\u{e01ef}')
}

/// `UNSAFE_CONTROLS`: C0 and C1 controls except tab and newline.
fn is_unsafe_control(ch: char) -> bool {
    matches!(ch, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// Approximates `\p{Extended_Pictographic}`.
fn is_pictographic(ch: char) -> bool {
    matches!(
        ch,
        '\u{a9}'
            | '\u{ae}'
            | '\u{203c}'
            | '\u{2049}'
            | '\u{2122}'
            | '\u{2139}'
            | '\u{2194}'..='\u{21aa}'
            | '\u{231a}'..='\u{23ff}'
            | '\u{24c2}'
            | '\u{25aa}'..='\u{25fe}'
            | '\u{2600}'..='\u{27bf}'
            | '\u{2934}'
            | '\u{2935}'
            | '\u{2b05}'..='\u{2b55}'
            | '\u{3030}'
            | '\u{303d}'
            | '\u{3297}'
            | '\u{3299}'
            | '\u{1f000}'..='\u{1faff}'
    )
}

/// Approximates `\p{Script=Han}`.
fn is_han(ch: char) -> bool {
    matches!(
        ch,
        '\u{2e80}'..='\u{2fdf}'
            | '\u{3005}'
            | '\u{3007}'
            | '\u{3021}'..='\u{3029}'
            | '\u{3038}'..='\u{303b}'
            | '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{f900}'..='\u{faff}'
            | '\u{20000}'..='\u{3134f}'
    )
}

fn is_skin_tone(ch: char) -> bool {
    matches!(ch, '\u{1f3fb}'..='\u{1f3ff}')
}

/// The end of a terminal string whose payload starts at `from`: just past a BEL (OSC only), ST or `\x9c`, or at a
/// newline (kept) or the end. The payload is matched lazily, so the first terminator wins.
fn string_end(chars: &[char], from: usize, bel_ends: bool) -> usize {
    let mut at = from;
    while at < chars.len() {
        match chars[at] {
            '\n' => return at,
            '\u{9c}' => return at + 1,
            '\u{7}' if bel_ends => return at + 1,
            '\u{1b}' if chars.get(at + 1) == Some(&'\\') => return at + 2,
            _ => at += 1,
        }
    }
    chars.len()
}

/// Removes every match of a pattern: `matcher(chars, at)` returns the end of a match starting at `at`.
fn remove_matches(
    chars: Vec<char>,
    matcher: impl Fn(&[char], usize) -> Option<usize>,
) -> Vec<char> {
    let mut out = Vec::with_capacity(chars.len());
    let mut at = 0usize;
    while at < chars.len() {
        match matcher(&chars, at) {
            Some(end) if end > at => at = end,
            _ => {
                out.push(chars[at]);
                at += 1;
            }
        }
    }
    out
}

/// `OSC_SEQUENCE`.
fn osc(chars: &[char], at: usize) -> Option<usize> {
    match (chars[at], chars.get(at + 1)) {
        ('\u{1b}', Some(']')) => Some(string_end(chars, at + 2, true)),
        ('\u{9d}', _) => Some(string_end(chars, at + 1, true)),
        _ => None,
    }
}

/// `TERMINAL_STRING_SEQUENCE`: DCS, SOS, PM and APC.
fn terminal_string(chars: &[char], at: usize) -> Option<usize> {
    match (chars[at], chars.get(at + 1)) {
        ('\u{1b}', Some('P' | '_' | 'X' | '^')) => Some(string_end(chars, at + 2, false)),
        ('\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}', _) => Some(string_end(chars, at + 1, false)),
        _ => None,
    }
}

/// `CSI_SEQUENCE`: a complete sequence only.
fn csi(chars: &[char], at: usize) -> Option<usize> {
    let mut end = match (chars[at], chars.get(at + 1)) {
        ('\u{1b}', Some('[')) => at + 2,
        ('\u{9b}', _) => at + 1,
        _ => return None,
    };
    while chars.get(end).is_some_and(|ch| ('0'..='?').contains(ch)) {
        end += 1;
    }
    while chars.get(end).is_some_and(|ch| (' '..='/').contains(ch)) {
        end += 1;
    }
    chars
        .get(end)
        .is_some_and(|ch| ('@'..='~').contains(ch))
        .then_some(end + 1)
}

/// `ESC_SEQUENCE`.
fn esc(chars: &[char], at: usize) -> Option<usize> {
    if chars[at] != '\u{1b}' {
        return None;
    }
    let mut end = at + 1;
    while chars.get(end).is_some_and(|ch| (' '..='/').contains(ch)) {
        end += 1;
    }
    chars
        .get(end)
        .is_some_and(|ch| ('0'..='~').contains(ch))
        .then_some(end + 1)
}

/// The `INVISIBLE` pass. Lookarounds read the pass's input, as one global regex replace does.
fn remove_invisible(chars: &[char]) -> Vec<char> {
    let mut out = Vec::with_capacity(chars.len());
    for (at, &ch) in chars.iter().enumerate() {
        let before = at.checked_sub(1).map(|index| chars[index]);
        let keep = if is_invisible(ch) {
            false
        } else if is_selector(ch) {
            before.is_some_and(|before| {
                is_pictographic(before)
                    || is_han(before)
                    || before.is_ascii_digit()
                    || before == '#'
                    || before == '*'
                    || is_skin_tone(before)
            })
        } else if ch == '\u{200d}' {
            // `(?<!\p{EP}[\u{1f3fb}-\u{1f3ff}️]?)‍|‍(?!\p{EP})`: kept only between emoji.
            let joins_after = before.is_some_and(|before| {
                is_pictographic(before)
                    || ((is_skin_tone(before) || before == '\u{fe0f}')
                        && at
                            .checked_sub(2)
                            .is_some_and(|index| is_pictographic(chars[index])))
            });
            joins_after && chars.get(at + 1).copied().is_some_and(is_pictographic)
        } else {
            true
        };
        if keep {
            out.push(ch);
        }
    }
    out
}

/// `sanitize_terminal_text` as an owned string.
pub fn sanitized(value: &str) -> String {
    sanitize_terminal_text(value).into_owned()
}

/// `value` without terminal control sequences, bidi and invisible characters; CR and CRLF become LF.
pub fn sanitize_terminal_text(value: &str) -> Cow<'_, str> {
    if !value.chars().any(needs_cleaning) {
        return Cow::Borrowed(value);
    }
    let chars: Vec<char> = value.chars().collect();
    let chars = remove_matches(chars, osc);
    let chars = remove_matches(chars, terminal_string);
    let chars = remove_matches(chars, csi);
    let chars = remove_matches(chars, esc);
    let chars: Vec<char> = chars.into_iter().filter(|ch| !is_bidi(*ch)).collect();
    let chars = remove_invisible(&chars);
    let mut out = String::with_capacity(value.len());
    let mut at = 0usize;
    while at < chars.len() {
        let ch = chars[at];
        match ch {
            '\r' => {
                out.push('\n');
                if chars.get(at + 1) == Some(&'\n') {
                    at += 1;
                }
            }
            '\u{2028}' | '\u{2029}' => out.push('\n'),
            _ if is_unsafe_control(ch) => {}
            _ => out.push(ch),
        }
        at += 1;
    }
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_text_is_borrowed() {
        assert!(matches!(
            sanitize_terminal_text("a\tb\nc"),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn strips_sequences_and_their_payload() {
        assert_eq!(sanitize_terminal_text("a\u{1b}]0;title\u{7}b"), "ab");
        assert_eq!(
            sanitize_terminal_text("a\u{1b}]8;;http://x\u{1b}\\link\u{1b}]8;;\u{1b}\\"),
            "alink"
        );
        assert_eq!(sanitize_terminal_text("\u{1b}[31mred\u{1b}[0m"), "red");
        assert_eq!(sanitize_terminal_text("x\u{1b}Pq data\u{1b}\\y"), "xy");
        assert_eq!(sanitize_terminal_text("a\u{9b}2Jb"), "ab");
    }

    #[test]
    fn unterminated_string_ends_at_its_line() {
        assert_eq!(
            sanitize_terminal_text("a\u{1b}]0;never closed\nnext"),
            "a\nnext"
        );
    }

    #[test]
    fn folds_carriage_returns_and_drops_controls() {
        assert_eq!(sanitize_terminal_text("a\r\nb\rc\u{0}d\u{7f}"), "a\nb\ncd");
    }

    #[test]
    fn drops_bidi_and_invisible_but_keeps_emoji_joiners() {
        assert_eq!(sanitize_terminal_text("a\u{202e}b\u{200b}c\u{feff}"), "abc");
        let family = "\u{1f469}\u{200d}\u{1f4bb}";
        assert_eq!(sanitize_terminal_text(&format!("{family}\u{200b}")), family);
        assert_eq!(sanitize_terminal_text("a\u{200d}b"), "ab");
        assert_eq!(sanitize_terminal_text("1\u{fe0f}x\u{fe0f}"), "1\u{fe0f}x");
    }

    /// Outputs of `sanitizeTerminalText` (`packages/common/src/sanitize.ts`) for inputs where pass order and
    /// lookarounds matter.
    #[test]
    fn matches_the_typescript_passes() {
        let cases = [
            // An OSC removed first exposes a complete CSI.
            ("\u{1b}[\u{1b}]0;t\u{7}m", ""),
            // The INVISIBLE lookbehind sees an invisible character the same pass removes.
            ("#\u{200b}\u{fe0f}", "#"),
            ("\u{1f469}\u{200b}\u{200d}\u{1f4bb}", "\u{1f469}\u{1f4bb}"),
            // Bidi goes before INVISIBLE runs, so the joiner then sits between emoji.
            (
                "\u{1f600}\u{202e}\u{200d}\u{1f4bb}",
                "\u{1f600}\u{200d}\u{1f4bb}",
            ),
            // A CR fold runs after invisible characters are gone.
            ("a\r\u{200b}\nb", "a\nb"),
            // A skin tone or FE0F between the emoji and the joiner is allowed.
            (
                "\u{1f44b}\u{1f3fd}\u{200d}\u{1f4bb}",
                "\u{1f44b}\u{1f3fd}\u{200d}\u{1f4bb}",
            ),
            ("x\u{2028}y\u{2029}z", "x\ny\nz"),
            ("\u{1b}[12", "12"),
            ("\u{9b}", ""),
            ("\u{1b}\u{200b}[31m", "[31m"),
            ("\u{6f22}\u{fe00}", "\u{6f22}\u{fe00}"),
        ];
        for (input, expected) in cases {
            assert_eq!(sanitize_terminal_text(input), expected, "{input:?}");
        }
    }
}
