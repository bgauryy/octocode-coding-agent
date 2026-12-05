//! Redaction of text that arrives in pieces: releases only what later pieces cannot change, and holds the rest.

use crate::js_json::utf16_len;
use crate::redact::{WS, compile, redact_secrets};
use fancy_regex::Regex;
use std::sync::LazyLock;

/// Characters of the released text the continuation checks look at.
const TAIL_UNITS: usize = 256;

/// A private key header still being written: `-----BEGIN RSA ` may become `-----BEGIN RSA PRIVATE KEY-----`.
static OPEN_KEY_HEADER: LazyLock<Regex> = LazyLock::new(|| compile(r"-----BEGIN [A-Z ]*$"));
static PRIVATE_KEY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    compile(r"-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)")
});
/// Outside a private key block only an assignment or a `Bearer` introducer can continue a credential past whitespace.
static LINE_CONTINUATION: LazyLock<Regex> = LazyLock::new(|| {
    compile(&format!(
        r#"(?i)(?:(?<![A-Za-z0-9])(?:password|passwd|secret(?:[_-](?:access[_-])?key)?|api[_-]?key|token)["']?[{WS}]*(?:[:=][{WS}]*)?|(?:(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?=[A-Za-z0-9_]))Bearer[{WS}]*)$"#
    ))
});
static WHITESPACE_RUN: LazyLock<Regex> = LazyLock::new(|| compile(&format!("[{WS}]+")));

/// What one piece made of the held text: the redacted text that became stable (`None` once the held text passed
/// the limit, so the caller must stop streaming pieces) and the text still held.
#[derive(Debug, PartialEq, Eq)]
pub struct Push {
    pub released: Option<String>,
    pub pending: String,
}

/// `pending` followed by `piece`: the redacted text this makes stable and the new held text.
#[must_use]
pub fn push(pending: &str, piece: &str, limit: usize) -> Push {
    let text = format!("{pending}{piece}");
    let cut = text
        .rfind([' ', '\n', '\t', '\r'])
        .map_or(0, |index| index + 1);
    if cut > 0 && safe(&text[..cut]) {
        return Push {
            released: Some(redact_secrets(&text[..cut])),
            pending: text[cut..].to_owned(),
        };
    }
    let released = (utf16_len(&text) <= limit).then(String::new);
    Push {
        released,
        pending: text,
    }
}

/// The last `TAIL_UNITS` UTF-16 units of `text` (a surrogate pair cut in half drops its lone half).
fn tail(text: &str) -> &str {
    let mut units = 0;
    for (index, ch) in text.char_indices().rev() {
        units += ch.len_utf16();
        if units > TAIL_UNITS {
            return &text[index + ch.len_utf8()..];
        }
    }
    text
}

const PEM_HEADER: &str = "-----BEGIN ";

/// A necessary condition of `LINE_CONTINUATION`: `text` ends in a credential word, an optional quote, separator and
/// whitespace, or in `Bearer` (any letter case).
fn could_end_in_introducer(text: &str) -> bool {
    let space = |ch: char| ch.is_whitespace() || ch == '\u{feff}';
    let rest = text.trim_end_matches(space);
    let rest = rest.strip_suffix([':', '=']).unwrap_or(rest);
    let rest = rest.trim_end_matches(space);
    let rest = rest.strip_suffix(['"', '\'']).unwrap_or(rest);
    let tail = rest.as_bytes();
    ["password", "passwd", "secret", "key", "token", "bearer"]
        .iter()
        .any(|word| {
            tail.len() >= word.len()
                && tail[tail.len() - word.len()..].eq_ignore_ascii_case(word.as_bytes())
        })
}

/// Whether no credential can continue across the end of `stable`.
fn safe(stable: &str) -> bool {
    let tail = tail(stable);
    let may_continue = could_end_in_introducer(tail);
    let may_open = tail.contains(PEM_HEADER);
    if !may_continue && !may_open && !stable.contains(PEM_HEADER) {
        return true;
    }
    let flat = WHITESPACE_RUN.replace_all(tail, " ");
    !(may_continue && LINE_CONTINUATION.is_match(&flat).unwrap_or(true))
        && !(may_open && OPEN_KEY_HEADER.is_match(tail).unwrap_or(true))
        && !unfinished_private_key(stable)
}

/// Whether `text` holds a private key block that has no footer yet (or whose footer is too long to wait for).
fn unfinished_private_key(text: &str) -> bool {
    text.contains(PEM_HEADER)
        && PRIVATE_KEY_BLOCK
            .captures_iter(text)
            .flatten()
            .any(|captures| !captures[0].ends_with(&format!("-----END {}-----", &captures[1])))
}

/// The held text, redacted, when no more text follows.
#[must_use]
pub fn flush(pending: &str) -> String {
    redact_secrets(pending)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Every release in order (`None` past the limit), then the flushed rest.
    fn stream(pieces: &[&str], limit: usize) -> Vec<Option<String>> {
        let mut pending = String::new();
        let mut out = Vec::new();
        for piece in pieces {
            let step = push(&pending, piece, limit);
            pending = step.pending;
            out.push(step.released);
        }
        out.push(Some(flush(&pending)));
        out
    }

    fn joined(released: &[Option<String>]) -> String {
        released.iter().flatten().cloned().collect()
    }

    #[test]
    fn releases_credential_splits_only_once_redacted() {
        let cases: [&[&str]; 4] = [
            &["key sk-proj-", "ABCDEFGHIJ", "KLMNOPQRSTUVWX ", "done "],
            &[
                "auth: Bearer",
                " ",
                "abcdefghijklmnopqrstuvwxyz012345",
                " ok ",
            ],
            &["password ", "= ", "hunter2hunter2", "\nnext "],
            &[
                "x -----BEGIN ",
                "RSA PRIVATE ",
                "KEY-----\nMIIBOgIBAAJBAKj34\n",
                "GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA ",
                "PRIVATE KEY-----\nafter ",
            ],
        ];
        for pieces in cases {
            let released = stream(pieces, 4096);
            let whole = redact_secrets(&pieces.concat());
            assert_eq!(joined(&released), whole);
            assert!(whole.contains("[redacted]"));
            for (index, piece) in pieces.iter().enumerate() {
                let part = piece.trim();
                if part.len() >= 8 && !whole.contains(part) {
                    assert!(!joined(&released).contains(part));
                }
                assert!(released[index].as_ref().unwrap().len() <= whole.len());
            }
        }
    }

    #[test]
    fn releases_prose_word_by_word_and_holds_the_unfinished_word() {
        let first = push("", "Hello wor", 4096);
        assert_eq!(first.released.as_deref(), Some("Hello "));
        assert_eq!(first.pending, "wor");
        let second = push(&first.pending, "ld again", 4096);
        assert_eq!(second.released.as_deref(), Some("world "));
        assert_eq!(flush(&second.pending), "again");
    }

    #[test]
    fn reports_when_the_held_text_passes_its_bound() {
        let first = push("", &"a".repeat(10), 16);
        assert_eq!(first.released.as_deref(), Some(""));
        let second = push(&first.pending, &"a".repeat(10), 16);
        assert_eq!(second.released, None);
        assert_eq!(second.pending.len(), 20);
    }

    /// `packages/common/test/fixtures/secret-stream.json` is recorded from the TypeScript `SecretStream` this replaced.
    #[test]
    fn matches_the_recorded_typescript_stream() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../packages/common/test/fixtures/secret-stream.json"
        ))
        .unwrap();
        assert!(cases.len() > 50);
        for case in &cases {
            let limit = usize::try_from(case["limit"].as_u64().unwrap()).unwrap();
            let pieces: Vec<&str> = case["pieces"]
                .as_array()
                .unwrap()
                .iter()
                .map(|piece| piece.as_str().unwrap())
                .collect();
            let expected: Vec<Option<String>> = case["released"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item.as_str().map(str::to_owned))
                .collect();
            assert_eq!(stream(&pieces, limit), expected, "{pieces:?}");
        }
    }
}
