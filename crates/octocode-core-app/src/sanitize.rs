//! `sanitizeTerminalText` (`packages/common/src/sanitize.ts`): text a person reads, without control sequences, bidi
//! and invisible characters; CR and CRLF become LF.

use fancy_regex::Regex;
use std::sync::LazyLock;

macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new($text).ok());
    };
}

pattern!(
    OSC,
    r"(?:\x{1b}\]|\x{9d})[^\n]*?(?:\x{07}|\x{1b}\\|\x{9c}|(?=\n)|$)"
);
pattern!(
    TERMINAL_STRING,
    r"(?:\x{1b}[P_X^]|[\x{90}\x{98}\x{9e}\x{9f}])[^\n]*?(?:\x{1b}\\|\x{9c}|(?=\n)|$)"
);
pattern!(CSI, r"(?:\x{1b}\[|\x{9b})[0-?]*[ -/]*[@-~]");
pattern!(ESC, r"\x{1b}[ -/]*[0-~]");
pattern!(
    UNSAFE,
    r"[\x{00}-\x{08}\x{0b}\x{0c}\x{0e}-\x{1f}\x{7f}-\x{9f}]"
);
pattern!(
    BIDI,
    r"[\x{61c}\x{200e}\x{200f}\x{202a}-\x{202e}\x{2066}-\x{206f}]"
);
/// The lookbehind of the TypeScript's `(?<!P[M]?)` is the two constant-length ones `(?<!P)(?<!P[M])`.
const INVIS_SRC: &str = r"[\x{ad}\x{34f}\x{17b4}\x{17b5}\x{180b}-\x{180e}\x{200b}\x{200c}\x{2060}-\x{2064}\x{2800}\x{3164}\x{ffa0}\x{feff}\x{e0000}-\x{e007f}\x{10eeee}]|(?<![\p{Extended_Pictographic}\p{Han}\p{Nd}#*\x{1f3fb}-\x{1f3ff}])[\x{fe00}-\x{fe0f}\x{e0100}-\x{e01ef}]|(?<!\p{Extended_Pictographic})(?<!\p{Extended_Pictographic}[\x{1f3fb}-\x{1f3ff}\x{fe0f}])\x{200d}|\x{200d}(?!\p{Extended_Pictographic})";
pattern!(INVISIBLE, INVIS_SRC);
pattern!(LINE_BREAKS, r"\r\n?");
pattern!(SEPARATORS, r"[\x{2028}\x{2029}]");

fn strip(pattern: &LazyLock<Option<Regex>>, text: &str, with: &str) -> String {
    pattern.as_ref().map_or_else(
        || text.to_owned(),
        |re| re.replace_all(text, with).into_owned(),
    )
}

#[must_use]
pub fn sanitize_terminal_text(value: &str) -> String {
    let text = strip(&OSC, value, "");
    let text = strip(&TERMINAL_STRING, &text, "");
    let text = strip(&CSI, &text, "");
    let text = strip(&ESC, &text, "");
    let text = strip(&BIDI, &text, "");
    let text = strip(&INVISIBLE, &text, "");
    let text = strip(&LINE_BREAKS, &text, "\n");
    let text = strip(&SEPARATORS, &text, "\n");
    strip(&UNSAFE, &text, "")
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::sanitize_terminal_text;
    use serde_json::Value;

    #[test]
    fn text_is_cleaned_as_the_typescript_cleans_it() {
        let rows: Value = serde_json::from_str(include_str!(
            "../../../packages/coding-agent/test/fixtures/application-parity/sanitize-text.json"
        ))
        .unwrap();
        for row in rows.as_array().unwrap() {
            let text = row["text"].as_str().unwrap();
            assert_eq!(
                sanitize_terminal_text(text),
                row["shown"].as_str().unwrap(),
                "{text:?}"
            );
        }
    }
}
