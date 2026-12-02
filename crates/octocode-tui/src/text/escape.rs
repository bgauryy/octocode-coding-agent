//! Escape sequences as text: the check of the host's notification escapes, kitty image deletion and tmux passthrough
//! wrapping. Pure builders and validators; `terminal/osc.rs` has the sequences only the terminal guard writes.

/// BEL.
pub const BELL: &str = "\x07";
/// Deletes every kitty image (`a=d,d=A`); written on exit and session switch when kitty images were used.
pub const KITTY_DELETE_ALL: &str = "\x1b_Ga=d,d=A\x1b\\";
/// Whether `sequence` is one notification escape the host may ask the client to write (WIRE.md 4.8): a BEL, one OSC 9,
/// 777 or 99 string (OSC 99 may come as its title and body pair), or such a string inside one tmux passthrough
/// (`ESC P tmux;` … `ESC \`, inner ESCs doubled) followed by a BEL. Anything else could drive the terminal.
pub fn is_notification(sequence: &str) -> bool {
    if sequence == BELL {
        return true;
    }
    if let Some(inner) = sequence
        .strip_prefix("\x1bPtmux;")
        .and_then(|rest| rest.strip_suffix("\x1b\\\x07"))
    {
        let unwrapped = inner.replace("\x1b\x1b", "\x1b");
        return !unwrapped.contains("\x1bPtmux;") && notification_strings(&unwrapped);
    }
    notification_strings(sequence)
}

/// One or more OSC 9/777/99 strings, each ended by BEL or ST, with no other control character in them.
fn notification_strings(mut rest: &str) -> bool {
    if rest.is_empty() {
        return false;
    }
    while !rest.is_empty() {
        let Some(body) = rest.strip_prefix("\x1b]") else {
            return false;
        };
        let (payload, after) = match (body.find('\x07'), body.find("\x1b\\")) {
            (Some(bel), Some(st)) if st < bel => (&body[..st], &body[st + 2..]),
            (Some(bel), _) => (&body[..bel], &body[bel + 1..]),
            (None, Some(st)) => (&body[..st], &body[st + 2..]),
            (None, None) => return false,
        };
        let known = ["9;", "777;", "99;"]
            .iter()
            .any(|prefix| payload.starts_with(prefix));
        // `9;4;…` is the progress bar, not a notification.
        if !known || payload.starts_with("9;4;") || payload.chars().any(char::is_control) {
            return false;
        }
        rest = after;
    }
    true
}

/// Wraps a sequence for tmux passthrough (`ESC P tmux; ... ESC \`, inner ESCs doubled).
pub fn tmux_wrap(sequence: &str) -> String {
    format!("\x1bPtmux;{}\x1b\\", sequence.replace('\x1b', "\x1b\x1b"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_notification_escapes_are_written() {
        for good in [
            BELL,
            "\x1b]9;Octocode: answer ready: done\x07",
            "\x1b]777;notify;Octocode;done\x07",
            "\x1b]99;i=octocode:d=0;Octocode\x1b\\\x1b]99;i=octocode:p=body;done\x1b\\",
            "\x1bPtmux;\x1b\x1b]777;notify;t;b\x07\x1b\\\x07",
        ] {
            assert!(is_notification(good), "{good:?}");
        }
        for bad in [
            "",
            "plain text",
            "\x1b]0;title\x07",
            "\x1b]9;4;3\x07",
            "\x1b]52;c;AAAA\x07",
            "\x1b]9;ok\x07\x1b[2J",
            "\x1b]9;a\x1b[31mb\x07",
            "\x1b]9;unterminated",
            "\x1bPtmux;\x1b\x1b]0;t\x07\x1b\\\x07",
            "\x1bPtmux;\x1b\x1b]9;t\x07\x1b\\",
        ] {
            assert!(!is_notification(bad), "{bad:?}");
        }
    }
}
