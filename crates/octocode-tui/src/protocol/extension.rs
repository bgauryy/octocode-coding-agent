//! The frames that carry what a feature draws or reads through the terminal (`WIRE.md` §4.11): a panel the host renders
//! (`ui.custom`), raw keys for `onTerminalInput`, and the prompt editor's completion and ghost-text hooks. The host
//! decodes them with `ExtensionFrame::decode` from the `HostFrame::Unknown` it falls back to, so an older client
//! ignores them.

use serde::Deserialize;
use serde_json::Value;

use super::DecodeError;

/// `panel.open`: a panel with keyboard focus; `lines` are its rows, SGR-styled.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PanelOpen {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    pub lines: Vec<String>,
}

/// `panel.lines`: the rows of an open panel, replaced.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PanelLines {
    pub id: String,
    pub lines: Vec<String>,
}

/// `panel.close`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PanelClose {
    pub id: String,
}

/// `input.watch`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InputWatch {
    pub on: bool,
}

/// `editor.watch`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EditorWatch {
    pub change: bool,
    pub complete: bool,
}

/// `editor.suggestion`: ghost text after the cursor; none clears it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EditorSuggestion {
    #[serde(default)]
    pub text: Option<String>,
}

/// One completion row.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CompletionItem {
    pub label: String,
    /// Replaces the completed prefix.
    pub insert: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
}

/// `editor.completions`: the answer to `editor.complete{id}`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EditorCompletions {
    pub id: String,
    /// The text before the cursor the items replace.
    pub prefix: String,
    pub items: Vec<CompletionItem>,
}

/// An extension frame.
#[derive(Debug, Clone, PartialEq)]
pub enum ExtensionFrame {
    PanelOpen(PanelOpen),
    PanelLines(PanelLines),
    PanelClose(PanelClose),
    InputWatch(InputWatch),
    EditorWatch(EditorWatch),
    EditorSuggestion(EditorSuggestion),
    EditorCompletions(EditorCompletions),
}

impl ExtensionFrame {
    /// The frame `type_name` names, or `Ok(None)` for another type; a known type with a bad body is an error.
    pub fn decode(type_name: &str, raw: &Value) -> Result<Option<Self>, DecodeError> {
        fn body<T: for<'de> Deserialize<'de>>(
            type_name: &str,
            raw: &Value,
        ) -> Result<T, DecodeError> {
            serde_json::from_value(raw.clone()).map_err(|error| DecodeError {
                frame_type: Some(type_name.to_string()),
                message: format!("invalid `{type_name}` frame: {error}"),
            })
        }
        Ok(Some(match type_name {
            "panel.open" => Self::PanelOpen(body(type_name, raw)?),
            "panel.lines" => Self::PanelLines(body(type_name, raw)?),
            "panel.close" => Self::PanelClose(body(type_name, raw)?),
            "input.watch" => Self::InputWatch(body(type_name, raw)?),
            "editor.watch" => Self::EditorWatch(body(type_name, raw)?),
            "editor.suggestion" => Self::EditorSuggestion(body(type_name, raw)?),
            "editor.completions" => Self::EditorCompletions(body(type_name, raw)?),
            _ => return Ok(None),
        }))
    }
}
