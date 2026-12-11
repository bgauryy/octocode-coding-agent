//! Splits decoded terminal input into complete sequences: escape sequences (CSI, OSC, DCS, APC, SS3, Alt+key), one
//! code point otherwise, and an incomplete tail kept for the next read. A port of
//! `packages/tui/src/stdin-buffer/sequences.ts` (`extractCompleteSequences`), on `char`s rather than UTF-16 units.

/// The escape character.
pub const ESC: char = '\x1b';

/// Whether `text` starts a control string (OSC, DCS or APC), which ends only at its terminator.
pub fn is_control_string(text: &str) -> bool {
    text.starts_with("\x1b]") || text.starts_with("\x1bP") || text.starts_with("\x1b_")
}

/// Skips ASCII digits; how many there were.
fn digits(bytes: &[u8]) -> usize {
    bytes
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count()
}

/// `TERMINAL_REPLY_HEADER_PATTERN`: a colour or program-status OSC reply (`ESC ] 10;`, `11;`, `4;N;`, `7501;?`), an
/// XTVERSION reply (`ESC P >|`) or a kitty graphics reply (`ESC _ G k=v,…;`). Until the header is complete the input
/// may be batched Alt keys, so only a whole header makes the string wait for its terminator.
pub fn has_reply_header(text: &str) -> bool {
    let bytes = text.as_bytes();
    if let Some(osc) = text.strip_prefix("\x1b]") {
        if osc.starts_with("10;") || osc.starts_with("11;") || osc.starts_with("7501;?") {
            return true;
        }
        if let Some(rest) = osc.strip_prefix("4;") {
            let count = digits(rest.as_bytes());
            return (1..=3).contains(&count) && rest.as_bytes().get(count) == Some(&b';');
        }
        return false;
    }
    if text.starts_with("\x1bP>|") {
        return true;
    }
    if bytes.starts_with(b"\x1b_G") {
        // `(?:[a-z]=\d+,)*[a-z]=\d+;`
        let mut at = 3;
        loop {
            let key = bytes.get(at).is_some_and(u8::is_ascii_lowercase);
            if !key || bytes.get(at + 1) != Some(&b'=') {
                return false;
            }
            let count = digits(&bytes[(at + 2).min(bytes.len())..]);
            if count == 0 {
                return false;
            }
            match bytes.get(at + 2 + count) {
                Some(b',') => at += 3 + count,
                Some(b';') => return true,
                _ => return false,
            }
        }
    }
    false
}

/// Whether `text` is a valid prefix of a terminal reply header (`ESC ] 10;`, `11;`, `4;N;`, `7501;?`, `ESC P >|`,
/// `ESC _ G...;`) that has not yet received its `;` / final header delimiter, so a read split across SSH packets does
/// not prematurely flush the header as typed text.
pub fn is_partial_reply_header(text: &str) -> bool {
    if let Some(osc) = text.strip_prefix("\x1b]") {
        if osc.is_empty() {
            return false;
        }
        if "10;".starts_with(osc) || "11;".starts_with(osc) || "7501;?".starts_with(osc) {
            return true;
        }
        if osc == "4" {
            return true;
        }
        if let Some(rest) = osc.strip_prefix("4;") {
            return rest.len() <= 3 && rest.bytes().all(|b| b.is_ascii_digit());
        }
        return false;
    }
    text == "\x1bP>" || (text.starts_with("\x1b_G") && !text.contains(';'))
}

/// Whether a candidate is a whole sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Complete,
    Incomplete,
    NotEscape,
}

/// An SGR mouse report body after `ESC [ <`: three numbers and `M` or `m`.
fn is_sgr_mouse_body(payload: &str) -> bool {
    let Some(body) = payload
        .strip_suffix('M')
        .or_else(|| payload.strip_suffix('m'))
    else {
        return false;
    };
    let parts: Vec<&str> = body.split(';').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn csi_status(data: &str) -> Status {
    // `ESC [` and at least one more character.
    let payload = &data[2..];
    let Some(last) = payload.chars().last() else {
        return Status::Incomplete;
    };
    if !('\x40'..='\x7e').contains(&last) {
        return Status::Incomplete;
    }
    if let Some(mouse) = payload.strip_prefix('<') {
        // `last` is already a CSI final byte (`0x40..=0x7e`): a valid SGR mouse report or any other finalized
        // `CSI < ...` sequence is complete; returning `Incomplete` would stall subsequent input until timeout.
        let _ = is_sgr_mouse_body(mouse);
        return Status::Complete;
    }
    Status::Complete
}

/// `isCompleteSequence`.
fn status(data: &str) -> Status {
    let Some(after) = data.strip_prefix(ESC) else {
        return Status::NotEscape;
    };
    if after.is_empty() {
        return Status::Incomplete;
    }
    if let Some(csi) = after.strip_prefix('[') {
        if csi.starts_with('M') {
            // X10 mouse: `ESC [ M` and three bytes.
            return if data.chars().count() >= 6 {
                Status::Complete
            } else {
                Status::Incomplete
            };
        }
        if csi.is_empty() {
            return Status::Incomplete;
        }
        return csi_status(data);
    }
    if after.starts_with(']') {
        return if data.ends_with("\x1b\\") || data.ends_with('\x07') {
            Status::Complete
        } else {
            Status::Incomplete
        };
    }
    if after.starts_with('P') || after.starts_with('_') {
        return if data.ends_with("\x1b\\") {
            Status::Complete
        } else {
            Status::Incomplete
        };
    }
    if after.starts_with('O') {
        return if after.chars().count() >= 2 {
            Status::Complete
        } else {
            Status::Incomplete
        };
    }
    // Alt plus one key, or an unknown sequence.
    Status::Complete
}

/// Splits `buffer` into complete sequences and the incomplete tail (`extractCompleteSequences`). A recognized
/// terminal reply cancelled by CAN or SUB, or cut by a new escape sequence, is dropped rather than typed.
pub fn extract(buffer: &str) -> (Vec<String>, String) {
    let mut sequences = Vec::new();
    let mut pos = 0;
    while pos < buffer.len() {
        let remaining = &buffer[pos..];
        if !remaining.starts_with(ESC) {
            // One code point.
            let width = remaining.chars().next().map_or(1, char::len_utf8);
            sequences.push(remaining[..width].to_string());
            pos += width;
            continue;
        }
        let reply = is_control_string(remaining) && has_reply_header(remaining);
        let csi = remaining.starts_with("\x1b[");
        let mut chars = remaining.char_indices().peekable();
        let mut count = 0;
        let mut taken = false;
        while let Some((index, ch)) = chars.next() {
            count += 1;
            let end = index + ch.len_utf8();
            if reply && count > 2 {
                if ch == '\x18' || ch == '\x1a' {
                    // CAN and SUB cancel the string, not later keyboard input.
                    pos += end;
                    taken = true;
                    break;
                }
                if ch == ESC && chars.peek().is_some_and(|(_, next)| *next != '\\') {
                    // A new escape sequence aborts an unterminated reply.
                    pos += index;
                    taken = true;
                    break;
                }
            }
            if csi && count > 2 && ch == ESC {
                // An ESC inside a CSI sequence cancels it, as in a terminal's own parser: the cut part goes alone
                // (`ESC [` is Alt+[, a longer cut part means nothing) and the new sequence starts here.
                sequences.push(remaining[..index].to_string());
                pos += index;
                taken = true;
                break;
            }
            let candidate = &remaining[..end];
            match status(candidate) {
                Status::Incomplete => {}
                Status::Complete => {
                    // WezTerm sends a kitty Escape as a raw ESC before the release's CSI-u: `ESC ESC [27;…u` is
                    // one Escape, then a new sequence. At the end of the input the next byte decides, so `ESC ESC`
                    // waits for it (or for the timeout) rather than splitting a mouse report a read cut there.
                    if candidate == "\x1b\x1b" {
                        match chars.peek() {
                            None => break,
                            Some((_, '[' | ']' | 'O' | 'P' | '_')) => {
                                sequences.push(ESC.to_string());
                                pos += 1;
                            }
                            Some(_) => {
                                sequences.push(candidate.to_string());
                                pos += end;
                            }
                        }
                    } else {
                        sequences.push(candidate.to_string());
                        pos += end;
                    }
                    taken = true;
                    break;
                }
                Status::NotEscape => {
                    sequences.push(candidate.to_string());
                    pos += end;
                    taken = true;
                    break;
                }
            }
        }
        if !taken {
            return (sequences, remaining.to_string());
        }
    }
    (sequences, String::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(text: &str) -> (Vec<&'static str>, String) {
        let (sequences, rest) = extract(text);
        (
            sequences
                .into_iter()
                .map(|sequence| &*Box::leak(sequence.into_boxed_str()))
                .collect(),
            rest,
        )
    }

    #[test]
    fn keys_text_and_sequences_split_one_by_one() {
        assert_eq!(
            split("a\x1b[A\x1bOP世\x1b[<0;3;4M\x1bx"),
            (
                vec!["a", "\x1b[A", "\x1bOP", "世", "\x1b[<0;3;4M", "\x1bx"],
                String::new()
            )
        );
    }

    #[test]
    fn an_incomplete_tail_waits() {
        assert_eq!(
            split("ab\x1b[1;5"),
            (vec!["a", "b"], "\x1b[1;5".to_string())
        );
        assert_eq!(split("\x1b"), (vec![], "\x1b".to_string()));
        assert_eq!(split("\x1b[<35;20"), (vec![], "\x1b[<35;20".to_string()));
        assert_eq!(
            split("\x1b]11;rgb:0/0/0"),
            (vec![], "\x1b]11;rgb:0/0/0".to_string())
        );
    }

    #[test]
    fn a_cancelled_or_cut_reply_is_dropped() {
        assert_eq!(split("\x1b]11;rgb:0\x18a"), (vec!["a"], String::new()));
        assert_eq!(
            split("\x1b]11;rgb:0\x1b[A"),
            (vec!["\x1b[A"], String::new())
        );
        // A complete reply ends at its terminator.
        assert_eq!(
            split("\x1b]4;1;rgb:1/2/3\x07x"),
            (vec!["\x1b]4;1;rgb:1/2/3\x07", "x"], String::new())
        );
    }

    #[test]
    fn an_escape_inside_a_csi_sequence_cancels_it() {
        assert_eq!(
            split("\x1b[\x1b]11;rgb:0/0/0\x07"),
            (vec!["\x1b[", "\x1b]11;rgb:0/0/0\x07"], String::new())
        );
        assert_eq!(
            split("\x1b[1;5\x1b[A"),
            (vec!["\x1b[1;5", "\x1b[A"], String::new())
        );
    }

    #[test]
    fn a_raw_escape_before_a_csi_u_release_is_one_escape() {
        assert_eq!(
            split("\x1b\x1b[27;1:3u"),
            (vec!["\x1b", "\x1b[27;1:3u"], String::new())
        );
        // At the end of the input the next byte decides.
        assert_eq!(split("\x1b\x1b"), (vec![], "\x1b\x1b".to_string()));
        assert_eq!(split("\x1b\x1bx"), (vec!["\x1b\x1b", "x"], String::new()));
    }

    #[test]
    fn reply_headers() {
        for header in [
            "\x1b]10;",
            "\x1b]11;rgb",
            "\x1b]4;12;",
            "\x1b]7501;?",
            "\x1bP>|",
            "\x1b_Gi=1;",
            "\x1b_Gi=1,p=2;",
        ] {
            assert!(has_reply_header(header), "{header:?}");
        }
        for other in [
            "\x1b]1",
            "\x1b]4;1234;",
            "\x1b]8;;",
            "\x1b_Gi=;",
            "\x1bPq",
            "\x1b[?62c",
        ] {
            assert!(!has_reply_header(other), "{other:?}");
        }
    }
}
