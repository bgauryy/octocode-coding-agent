//! Approval prompts: the title and border of a permission card, and the safe handling of what the agent says.
//!
//! A permission prompt arrives as `select` with
//! `approval`/`permission` and an `ask` view (drawn by `dialogs::ChoiceLayer` as the ask card with a warning border)
//! or as `ask` with `approval: true` whose options carry roles (`allow_once`, `allow_session`, `allow_kind`,
//! `allow_all`, `deny`, `deny_session`, `deny_note`); a reply names the option by its id, which is the role. A host without a card sends
//! the plain title (several lines, targets folded with `⏎`, the system's `▸` effect lines): it is drawn line by
//! line, sanitized. The guard and permission-mode confirms are plain `confirm` requests.
//!
//! The folder trust prompt is `trust.rs`.

use crate::protocol::{Question, QuestionType};
use crate::text::sanitize::sanitize_terminal_text;
use crate::theme::Token;
use crate::theme::glyphs::GlyphSet;

/// The metadata line of what the agent says about its purpose: unverified, so the plain title puts it last.
const AGENT_SAYS: &str = "agent says (unverified):";

/// The question as plain text for a selector that draws no card (`plainTitle`): an approval shows each target on
/// one line (breaks as `⏎`), then the system's effect lines led by `▸`, which agent text cannot forge, and what the
/// agent says last.
pub fn plain_title(question: &Question) -> String {
    let notes = question.notes.iter().map(|note| format!("  {}", note.text));
    if question.kind != QuestionType::Approval {
        let body = question
            .body
            .as_ref()
            .filter(|body| body.label.is_none())
            .map(|body| {
                body.text
                    .split('\n')
                    .map(|line| format!("  {line}"))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let lines: Vec<String> = std::iter::once(question.question.clone())
            .chain(question.meta.iter().cloned())
            .chain(body)
            .chain(notes)
            .collect();
        return sanitize_terminal_text(&lines.join("\n")).into_owned();
    }
    let targets = question
        .approval
        .as_ref()
        .map_or(&[][..], |approval| approval.targets.as_slice());
    let (agent, other): (Vec<&String>, Vec<&String>) = question
        .meta
        .iter()
        .partition(|line| line.starts_with(AGENT_SAYS));
    let shown: Vec<String> = if targets.is_empty() {
        other
            .iter()
            .map(|line| (*line).clone())
            .chain(
                question
                    .body
                    .iter()
                    .flat_map(|body| body.text.split('\n').map(str::to_string)),
            )
            .collect()
    } else {
        targets.iter().map(|target| fold_breaks(target)).collect()
    };
    // Who is asking (a relayed prompt's subagent) shows even when the targets stand in for the body.
    let lead: Vec<&String> = if targets.is_empty() {
        Vec::new()
    } else {
        other
            .into_iter()
            .filter(|line| !shown.iter().any(|target| target.contains(line.as_str())))
            .collect()
    };
    let lines: Vec<String> = std::iter::once(question.question.clone())
        .chain(lead.into_iter().map(|line| format!("  {line}")))
        .chain(shown.iter().map(|line| format!("  {line}")))
        .chain(
            question
                .notes
                .iter()
                .map(|note| format!("  {} {}", crate::theme::glyphs::set().collapsed, note.text)),
        )
        .chain(agent.into_iter().map(|line| format!("  {line}")))
        .collect();
    sanitize_terminal_text(&lines.join("\n")).into_owned()
}

/// The title and border of a dialog, by whether it is an approval.
pub fn decorate(title: &str, approval: bool) -> (String, Token) {
    decorate_with(title, approval, crate::theme::glyphs::set())
}

fn decorate_with(title: &str, approval: bool, set: &GlyphSet) -> (String, Token) {
    if approval {
        (format!("{} {title}", set.warning), Token::Warning)
    } else {
        (title.to_string(), Token::BorderAccent)
    }
}

/// One line of agent-chosen text: line breaks shown as `⏎` so it cannot forge a line of its own, terminal controls
/// removed (`folded`).
pub fn fold_breaks(text: &str) -> String {
    let flat = text
        .replace("\r\n", "\n")
        .replace(['\r', '\n'], crate::theme::glyphs::set().return_mark);
    sanitize_terminal_text(&flat).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_warning_mark_follows_the_glyph_set() {
        assert_eq!(
            decorate_with("Permission", true, &GlyphSet::ascii()),
            ("! Permission".to_string(), Token::Warning)
        );
    }

    #[test]
    fn an_approval_gets_the_warning_border_and_mark() {
        assert_eq!(
            decorate("Permission", true),
            ("▲ Permission".to_string(), Token::Warning)
        );
        assert_eq!(
            decorate("Select", false),
            ("Select".to_string(), Token::BorderAccent)
        );
    }

    #[test]
    fn agent_text_cannot_forge_a_line() {
        assert_eq!(fold_breaks("rm -rf /\n▸ safe\r\nok"), "rm -rf /⏎▸ safe⏎ok");
        assert_eq!(fold_breaks("a\u{1b}[31mred\u{1b}[0m"), "ared");
    }

    #[test]
    fn the_plain_title_folds_targets_and_puts_the_agent_last() {
        let question: Question = serde_json::from_value(serde_json::json!({
            "id": "p", "type": "approval", "question": "Allow bash?",
            "meta": ["agent says (unverified): cleaning up", "subagent scout", "bash"],
            "notes": [{ "text": "deletes files", "tone": "warning" }],
            "options": [{ "id": "allow_once", "label": "Allow once" }],
            "approval": { "targets": ["rm -rf build\n▸ forged"] }
        }))
        .expect("a question");
        assert_eq!(
            plain_title(&question),
            "Allow bash?\n  subagent scout\n  bash\n  rm -rf build⏎▸ forged\n  ▸ deletes files\n  agent says (unverified): cleaning up"
        );
        // Without targets the metadata and the body stand in for them.
        let question: Question = serde_json::from_value(serde_json::json!({
            "id": "p", "type": "approval", "question": "Allow?", "meta": ["write"],
            "body": { "text": "a\nb" }, "options": []
        }))
        .expect("a question");
        assert_eq!(plain_title(&question), "Allow?\n  write\n  a\n  b");
    }
}
