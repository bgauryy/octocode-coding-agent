//! Plain editable suggestions. The agent loop checks the whole set after extraction,
//! and the terminal checks it again before displaying an untrusted host frame.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NextStep {
    pub label: String,
    pub prompt: String,
    pub reason: String,
}

fn plain(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.chars().count() <= limit
        && !value.chars().any(|ch| {
            ch.is_control()
                || matches!(ch, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
}

// Only plain prompts can round-trip through submit. Exclude commands, mentions,
// skill references and path syntax (including escaped or quoted attachments).
fn plain_prompt(text: &str) -> bool {
    plain(text, 240) && !text.starts_with('!') && !text.contains(['@', '$', '/', '\\'])
}

fn folded(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_uppercase()
}

/// Reject the entire set on malformed or duplicate entries. Preserve the original
/// text byte for byte so Space inserts exactly what the preview showed.
#[must_use]
pub fn valid(steps: &[NextStep; 3]) -> bool {
    let mut labels = Vec::with_capacity(3);
    let mut prompts = Vec::with_capacity(3);
    for step in steps {
        if !plain(&step.label, 40) || !plain_prompt(&step.prompt) || !plain(&step.reason, 140) {
            return false;
        }
        let label = folded(&step.label);
        let prompt = folded(&step.prompt);
        if labels.contains(&label) || prompts.contains(&prompt) {
            return false;
        }
        labels.push(label);
        prompts.push(prompt);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn examples() -> [NextStep; 3] {
        ["Parser", "Privacy", "Release notes"].map(|name| NextStep {
            label: name.to_owned(),
            prompt: format!("Review {name}."),
            reason: "CI now uses JSON.".into(),
        })
    }

    #[test]
    fn next_steps_keep_unicode_text_and_apply_character_limits() {
        let mut steps = examples();
        steps[0].label = "界".repeat(40);
        steps[0].prompt = "💡".repeat(240);
        steps[0].reason = "é".repeat(140);
        assert!(valid(&steps));
        for field in ["label", "prompt", "reason"] {
            let mut copy = steps.clone();
            match field {
                "label" => copy[0].label.push('x'),
                "prompt" => copy[0].prompt.push('x'),
                _ => copy[0].reason.push('x'),
            }
            assert!(!valid(&copy));
        }
    }

    #[test]
    fn next_steps_reject_ambiguous_text_and_duplicate_choices() {
        for bad in [
            "",
            "  ",
            " padded",
            "padded ",
            "hidden\nline",
            "\x1b[2J",
            "bad\u{202E}",
            "\u{200b}",
        ] {
            let mut steps = examples();
            steps[1].reason = bad.into();
            assert!(!valid(&steps), "{bad:?}");
        }
        let mut steps = examples();
        steps[0].label = "release   NOTES".into();
        assert!(!valid(&steps));
        let mut steps = examples();
        steps[2].prompt = "REVIEW\u{00a0}parser.".into();
        assert!(!valid(&steps));
    }

    #[test]
    fn next_steps_reject_executable_or_context_expanding_prompts() {
        for bad in [
            "!pwd",
            "!!ls",
            "/help",
            "use @file",
            "ask $reader",
            "use (/skill:reader)",
            "view ./file.pdf",
            "attach ~/photo.jpg",
            "see file:///photo.jpg",
            "read \"/tmp/img.png\"",
        ] {
            let mut steps = examples();
            steps[2].prompt = bad.into();
            assert!(!valid(&steps), "{bad:?}");
        }
    }
}
