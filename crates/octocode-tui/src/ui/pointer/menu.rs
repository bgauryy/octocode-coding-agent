//! The context menu's rows: what a right click on a target offers.

use super::*;
use crate::protocol::OpenTarget;
use crate::store::{EditorAction, Outgoing, TranscriptAction};

/// One row of the context menu.
#[derive(Debug, Clone, PartialEq)]
pub struct MenuItem {
    pub label: String,
    /// A command whose bound key is shown right-aligned.
    pub command: Option<&'static str>,
    /// What choosing the row does.
    pub actions: Vec<Action>,
}

/// An open context menu.
#[derive(Debug, Clone, PartialEq)]
pub struct ContextMenu {
    pub anchor: Position,
    pub items: Vec<MenuItem>,
    pub selected: usize,
}

/// The rows a right click on `target` offers, prepending `"Copy selection"` when a transcript selection is active.
pub fn menu_items_with_selection(
    target: &Target,
    store: &Store,
    selection: Option<String>,
) -> Vec<MenuItem> {
    let item = |label: &str, command: Option<&'static str>, actions: Vec<Action>| MenuItem {
        label: label.to_string(),
        command,
        actions,
    };
    let mut rows = match target {
        Target::Link { url } => vec![
            item(
                "Open link",
                None,
                vec![Action::Send(Outgoing::Open(OpenTarget::Url {
                    url: url.clone(),
                }))],
            ),
            item("Copy link", None, vec![Action::Copy(url.clone())]),
        ],
        Target::Path { path, line } => {
            let full = match line {
                Some(line) => format!("{path}:{line}"),
                None => path.clone(),
            };
            vec![
                item(
                    "Open file",
                    None,
                    vec![Action::Send(Outgoing::Open(OpenTarget::Path {
                        path: path.clone(),
                        line: *line,
                    }))],
                ),
                item("Copy path", None, vec![Action::Copy(full)]),
            ]
        }
        Target::Editor => {
            let mut rows = Vec::new();
            if !store.editor.is_empty() {
                rows.push(item(
                    "Clear prompt",
                    None,
                    vec![Action::Editor(EditorAction::Clear)],
                ));
            }
            rows.push(item(
                "Edit in external editor",
                Some(cmd::EDITOR_EXTERNAL),
                vec![Action::OpenExternalEditor],
            ));
            rows
        }
        Target::CopyCode(code) => vec![item(
            "Copy code",
            None,
            vec![Action::Copy(code.to_string())],
        )],
        Target::Transcript
        | Target::ToggleCell(_)
        | Target::ThinkingToggle(..)
        | Target::BatchToggle(_) => vec![
            item(
                "Search transcript",
                Some(cmd::SEARCH),
                vec![Action::Transcript(TranscriptAction::OpenSearch)],
            ),
            item(
                "Copy last response",
                Some(cmd::MESSAGE_COPY),
                vec![Action::Send(Outgoing::command("/copy"))],
            ),
            item(
                "Expand or collapse tools",
                Some(cmd::TOOLS_EXPAND),
                vec![Action::Transcript(TranscriptAction::ToggleExpandAll)],
            ),
            item(
                "Show or hide thinking",
                Some(cmd::THINKING_TOGGLE),
                vec![Action::Transcript(TranscriptAction::ToggleThinking)],
            ),
        ],
        _ => Vec::new(),
    };
    if let Some(text) = selection
        && matches!(
            target,
            Target::Transcript
                | Target::ToggleCell(_)
                | Target::ThinkingToggle(..)
                | Target::BatchToggle(_)
                | Target::CopyCode(_)
                | Target::Link { .. }
                | Target::Path { .. }
        )
    {
        rows.insert(
            0,
            item(
                "Copy selection",
                Some(cmd::COPY),
                vec![Action::Transcript(TranscriptAction::CopySelection(text))],
            ),
        );
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_menu_handles_batch_toggle_and_copy_code() {
        let store = Store::default();
        let batch_items = menu_items_with_selection(
            &Target::BatchToggle(crate::store::CellId::Tool("b1".into())),
            &store,
            Some("selected".into()),
        );
        assert!(
            batch_items.iter().any(|i| i.label == "Copy selection"),
            "BatchToggle should offer Copy selection"
        );
        assert!(
            batch_items
                .iter()
                .any(|i| i.label == "Expand or collapse tools"),
            "BatchToggle should offer transcript menu items"
        );

        let copy_items = menu_items_with_selection(
            &Target::CopyCode(std::sync::Arc::from("fn main() {}")),
            &store,
            None,
        );
        assert_eq!(copy_items.len(), 1);
        assert_eq!(copy_items[0].label, "Copy code");
        assert_eq!(
            copy_items[0].actions,
            vec![Action::Copy("fn main() {}".to_string())]
        );
    }
}
