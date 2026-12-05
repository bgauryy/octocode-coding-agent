//! What features draw and read through the terminal (`WIRE.md` §4.11): the panels the host renders, whether the host
//! wants raw keys and editor changes, the prompt's ghost text and the answer to a Tab completion the host made.

use crate::protocol::ClientFrame;
use crate::protocol::extension::{
    CompletionItem, EditorCompletions, ExtensionFrame, PanelClose, PanelLines, PanelOpen,
};

use super::overlay::OverlayKind;
use super::{Effect, Store};

/// A panel the host renders: its rows, and the body size last reported to it.
#[derive(Debug, Clone, PartialEq)]
pub struct Panel {
    pub id: String,
    pub title: Option<String>,
    pub lines: Vec<String>,
    /// `(width, height)` of the body the host was told (`panel.size`).
    pub size: Option<(u16, u16)>,
}

/// Completion rows the popup opens with; `seq` tells the popup it is new.
#[derive(Debug, Clone, PartialEq)]
pub struct CompletionList {
    pub seq: u64,
    /// The text before the cursor the rows replace.
    pub prefix: String,
    pub items: Vec<CompletionItem>,
}

/// The completion request waiting for its answer.
#[derive(Debug, Clone, PartialEq)]
struct PendingCompletion {
    id: String,
    /// The editor revision it was asked at: an answer for another draft is dropped.
    rev: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ExtensionSlice {
    pub panels: Vec<Panel>,
    /// The host has a terminal input listener: every key goes to it too.
    pub input_watch: bool,
    /// The host wants `editor.change`.
    pub editor_change: bool,
    /// The host answers Tab on a `!` line.
    pub editor_complete: bool,
    /// The whole suggested prompt; its untyped rest shows after the cursor.
    pub suggestion: Option<String>,
    /// The last answer with rows, for the popup.
    pub list: Option<CompletionList>,
    /// Bumps with every answer (rows or none), so the popup knows it is new.
    pub answer_seq: u64,
    pending: Option<PendingCompletion>,
    next_id: u64,
    /// The `(revision, cursor)` last sent as `editor.change`.
    change_sent: Option<(u64, usize)>,
}

/// Intents of the editor and the panels.
#[derive(Debug, Clone, PartialEq)]
pub enum ExtensionAction {
    /// Tab on a `!` line: ask the host for completions.
    Complete,
    /// A frame for the host (a key for a panel, a key for the input listener).
    Send(ClientFrame),
    /// Panel `id`'s body is `width` × `height` cells.
    PanelSize { id: String, width: u16, height: u16 },
}

impl ExtensionSlice {
    /// The session or connection a completion was asked in is gone: its answer (or list) must not land in another one.
    pub fn drop_completions(&mut self) {
        self.pending = None;
        self.list = None;
    }

    pub fn panel(&self, id: &str) -> Option<&Panel> {
        self.panels.iter().find(|panel| panel.id == id)
    }

    /// The suggestion's untyped rest when it shows: the cursor ends the draft, the draft is a proper prefix of the
    /// suggestion, and the rest is one line.
    pub fn ghost<'a>(&'a self, text: &str, cursor: usize) -> Option<&'a str> {
        let suggestion = self.suggestion.as_deref().filter(|s| !s.is_empty())?;
        if cursor != text.len() || suggestion.len() <= text.len() || !suggestion.starts_with(text) {
            return None;
        }
        let rest = &suggestion[text.len()..];
        (!rest.contains('\n')).then_some(rest)
    }
}

/// The next word of `rest`: leading spaces, then up to the next space or `/`, including it.
pub fn next_word(rest: &str) -> &str {
    let trimmed = rest.trim_start();
    let lead = rest.len() - trimmed.len();
    let word = trimmed
        .find(|ch: char| ch.is_whitespace() || ch == '/')
        .map_or(trimmed.len(), |at| {
            at + trimmed[at..].chars().next().map_or(0, char::len_utf8)
        });
    &rest[..lead + word]
}

/// Applies one extension frame.
pub fn apply(store: &mut Store, frame: ExtensionFrame) -> Vec<Effect> {
    match frame {
        ExtensionFrame::PanelOpen(PanelOpen { id, title, lines }) => {
            store.extension.panels.retain(|panel| panel.id != id);
            store.extension.panels.push(Panel {
                id: id.clone(),
                title,
                lines,
                size: None,
            });
            store.overlay.push(OverlayKind::Panel { panel_id: id });
            Vec::new()
        }
        ExtensionFrame::PanelLines(PanelLines { id, lines }) => {
            if let Some(panel) = store.extension.panels.iter_mut().find(|p| p.id == id) {
                panel.lines = lines;
            }
            Vec::new()
        }
        ExtensionFrame::PanelClose(PanelClose { id }) => {
            store.extension.panels.retain(|panel| panel.id != id);
            store
                .overlay
                .remove_kind(&OverlayKind::Panel { panel_id: id });
            Vec::new()
        }
        ExtensionFrame::InputWatch(watch) => {
            store.extension.input_watch = watch.on;
            Vec::new()
        }
        ExtensionFrame::EditorWatch(watch) => {
            store.extension.editor_change = watch.change;
            store.extension.editor_complete = watch.complete;
            if !watch.complete {
                store.extension.pending = None;
                store.extension.list = None;
            }
            // A host that starts listening hears the draft as it is.
            store.extension.change_sent = None;
            Vec::new()
        }
        ExtensionFrame::EditorSuggestion(suggestion) => {
            store.extension.suggestion = suggestion.text.filter(|text| !text.is_empty());
            Vec::new()
        }
        ExtensionFrame::EditorCompletions(answer) => completions(store, answer),
    }
}

/// The host's answer: one row inserts at once, several open the list, none leaves the file completion to the popup
/// (an answer for another draft is dropped).
fn completions(store: &mut Store, answer: EditorCompletions) -> Vec<Effect> {
    let ext = &mut store.extension;
    let Some(pending) = ext.pending.take_if(|pending| pending.id == answer.id) else {
        return Vec::new();
    };
    let current = pending.rev == store.editor.rev;
    let text = store.editor.text();
    let cursor = store.editor.buffer.cursor();
    let fits = current
        && text
            .get(..cursor)
            .is_some_and(|head| head.ends_with(&answer.prefix));
    ext.answer_seq += 1;
    ext.list = None;
    if !fits {
        return Vec::new();
    }
    if let [only] = answer.items.as_slice() {
        let action = super::EditorAction::ReplaceRange {
            start: cursor - answer.prefix.len(),
            end: cursor,
            text: only.insert.clone(),
        };
        return super::editor::reduce(store, action);
    }
    // No rows still reaches the popup: it falls back to the file completion.
    store.extension.list = Some(CompletionList {
        seq: store.extension.answer_seq,
        prefix: answer.prefix,
        items: answer.items,
    });
    Vec::new()
}

/// Applies an `ExtensionAction`.
pub fn reduce(store: &mut Store, action: ExtensionAction) -> Vec<Effect> {
    match action {
        ExtensionAction::Complete => {
            let ext = &mut store.extension;
            if !ext.editor_complete {
                return Vec::new();
            }
            ext.next_id += 1;
            let id = format!("complete-{}", ext.next_id);
            ext.pending = Some(PendingCompletion {
                id: id.clone(),
                rev: store.editor.rev,
            });
            let (text, cursor) = (
                store.editor.text().to_string(),
                store.editor.buffer.cursor(),
            );
            vec![Effect::Send(ClientFrame::EditorComplete {
                id,
                cursor: utf16_index(&text, cursor),
                text,
            })]
        }
        ExtensionAction::Send(frame) => vec![Effect::Send(frame)],
        ExtensionAction::PanelSize { id, width, height } => {
            let Some(panel) = store.extension.panels.iter_mut().find(|p| p.id == id) else {
                return Vec::new();
            };
            if panel.size == Some((width, height)) {
                return Vec::new();
            }
            panel.size = Some((width, height));
            vec![Effect::Send(ClientFrame::PanelSize { id, width, height })]
        }
    }
}

/// After every reduce: the host hears the draft when it changed.
pub fn after_reduce(store: &mut Store, effects: &mut Vec<Effect>) {
    if !store.extension.editor_change {
        return;
    }
    let state = (store.editor.rev, store.editor.buffer.cursor());
    if store.extension.change_sent == Some(state) {
        return;
    }
    store.extension.change_sent = Some(state);
    let text = store.editor.text().to_string();
    effects.push(Effect::Send(ClientFrame::EditorChange {
        cursor: utf16_index(&text, state.1),
        text,
    }));
}

/// A byte offset as a UTF-16 index (JavaScript string offsets).
pub fn utf16_index(text: &str, byte: usize) -> u32 {
    let end = (0..=byte.min(text.len()))
        .rev()
        .find(|at| text.is_char_boundary(*at))
        .unwrap_or(0);
    u32::try_from(text[..end].encode_utf16().count()).unwrap_or(u32::MAX)
}
