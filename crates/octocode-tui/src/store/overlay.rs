//! `OverlaySlice`: which dialogs and pickers are open (a stack; the top one gets input), the pending `ui.request`
//! dialogs, and the data pickers fetched from the host. The layer objects themselves (with their view state) live in
//! `ui::layers::LayerStack`, which `ui::layers::sync` keeps in step with `stack` after every reduce.
//!
//! Dialog source: dialogs come only from `ui.request` (`select`, `confirm`, `input`, `editor`, `ask`,
//! `trust`, `pickSession`, `page`), one layer per request id, closed by `ui.dismiss` or by its answer
//! (`ui.response`). `session.awaiting` describes the same prompt under another id and feeds only the phase, the title
//! and the footer: it never opens a layer.

use crate::protocol::{
    ClientFrame, ForkMessage, RpcCommand, SessionInfo, SettingItem, ThemeList, UiAnswer, UiRequest,
    UiResponse,
};

use super::Store;
use super::action::Outgoing;
use super::effect::Effect;

/// What an overlay entry shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OverlayKind {
    /// A `ui.request` dialog, by request id (ask, approval, trust, confirm, input, editor, pickSession,
    /// page).
    UiDialog { request_id: String },
    /// `/model`, Ctrl+L.
    ModelPicker,
    /// `/effort`.
    ThinkingPicker,
    /// `/tree`.
    TreePicker,
    /// `/fork`, `/clone`.
    ForkPicker,
    /// `/settings`.
    SettingsPicker,
    /// Theme submenu.
    ThemePicker,
    /// `/hotkeys`, `?` on an empty editor.
    Hotkeys,
    /// The queue list.
    QueueList,
    /// The command selector, `open{view: "commands", query}`.
    Commands { query: Option<String> },
    /// `/links`: the links drawn in the transcript, newest first.
    Links,
    /// A panel the host renders (`panel.open`), by panel id.
    Panel { panel_id: String },
}

/// The editor `$EDITOR` returned for a dialog's `ctrl+g`: the dialog follows `seq` to take each result once.
#[derive(Debug, Clone, PartialEq)]
pub struct ExternalEdit {
    pub seq: u64,
    pub request_id: String,
    pub result: Result<String, String>,
}

/// One open overlay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlayEntry {
    pub id: u64,
    pub kind: OverlayKind,
}

/// Data the pickers asked the host for; `None` while loading.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PickerData {
    pub sessions: Option<Vec<SessionInfo>>,
    /// The decoded `get_tree` answer.
    pub tree: Option<crate::protocol::TreeData>,
    /// Bumped with every `get_tree` answer, so the tree picker knows it changed without walking it.
    pub tree_rev: u64,
    pub fork_messages: Option<Vec<ForkMessage>>,
    pub thinking_levels: Option<Vec<crate::protocol::ThinkingLevel>>,
    pub settings: Option<Vec<SettingItem>>,
    pub themes: Option<ThemeList>,
    /// What the host knows about each listed session, by session id (`sessions.list{picker}`).
    pub session_extras: std::collections::BTreeMap<String, crate::protocol::SessionExtras>,
    /// Bumped when a `sessions.list` answer lands, so the session picker knows its reload finished.
    pub sessions_rev: u64,
    /// The latest `sessions.remove` answer and a counter bumped with it.
    pub session_removal: Option<crate::protocol::SessionRemoval>,
    pub session_removal_rev: u64,
    /// The search the model picker opens with (`open{view: "model", query}`). Set before the picker opens and
    /// dropped when it closes, so a later Ctrl+L starts empty.
    pub model_query: Option<String>,
    /// Whether `SettingsPicker` opens in project scope (`octocode configuration --local`).
    pub settings_project_scope: bool,
}

/// Overlay changes.
#[derive(Debug, Clone, PartialEq)]
pub enum OverlayAction {
    Open(OverlayKind),
    Close(u64),
    /// Closes the topmost entry, for a layer that does not know its own id.
    CloseTop,
    /// Answer a `ui.request` dialog and close it.
    AnswerUi {
        request_id: String,
        answer: UiAnswer,
    },
    /// Answer a `page` dialog with a row id and, when a row key was pressed, that key.
    AnswerPage {
        request_id: String,
        value: String,
        key: Option<String>,
    },
    /// Answer a `ui.request` dialog with the chosen action label (`pickSession`) and close it.
    AnswerUiAction {
        request_id: String,
        answer: UiAnswer,
        action: String,
    },
    /// The person started answering `ui.request` dialog `request_id`: the host holds its countdown (`ui.hold`).
    Hold {
        request_id: String,
    },
    /// Tab in the settings picker: drop the rows of the other file and list `project`'s or the user's.
    FetchSettings {
        project: bool,
    },
    /// `ctrl+g` in an editor dialog: open `$EDITOR` on `text`; the result comes back in `external`.
    EditExternally {
        request_id: String,
        text: String,
    },
}

/// The overlay slice.
#[derive(Debug, Clone, Default)]
pub struct OverlaySlice {
    stack: Vec<OverlayEntry>,
    next_id: u64,
    /// Open `ui.request` dialogs, in arrival order.
    ui_requests: Vec<UiRequest>,
    /// The dialog waiting for `$EDITOR`'s result.
    external_target: Option<String>,
    /// The last `$EDITOR` result for a dialog.
    pub external: Option<ExternalEdit>,
    pub data: PickerData,
}

impl OverlaySlice {
    /// Open entries, bottom first.
    pub fn stack(&self) -> &[OverlayEntry] {
        &self.stack
    }

    /// Entries to draw and route input to, bottom first.
    pub fn visible(&self) -> impl Iterator<Item = &OverlayEntry> {
        self.stack.iter()
    }

    #[cfg(test)]
    pub fn top(&self) -> Option<&OverlayEntry> {
        self.visible().last()
    }

    pub fn is_open(&self, kind: &OverlayKind) -> bool {
        self.stack.iter().any(|entry| &entry.kind == kind)
    }

    /// Pushes an entry (a picker already open moves to the top instead of opening twice).
    pub fn push(&mut self, kind: OverlayKind) -> u64 {
        if let Some(position) = self.stack.iter().position(|entry| entry.kind == kind) {
            let entry = self.stack.remove(position);
            let id = entry.id;
            self.stack.push(entry);
            return id;
        }
        if matches!(kind, OverlayKind::Commands { .. }) {
            // One command list at a time: a new query replaces the old list rather than stacking under it.
            self.stack
                .retain(|entry| !matches!(entry.kind, OverlayKind::Commands { .. }));
        }
        self.next_id += 1;
        self.stack.push(OverlayEntry {
            id: self.next_id,
            kind,
        });
        self.next_id
    }

    pub fn remove(&mut self, id: u64) -> Option<OverlayEntry> {
        let position = self.stack.iter().position(|entry| entry.id == id)?;
        let entry = self.stack.remove(position);
        if let OverlayKind::UiDialog { request_id } = &entry.kind {
            self.ui_requests
                .retain(|request| request.id() != request_id);
            if self.external_target.as_deref() == Some(request_id.as_str()) {
                self.external_target = None;
            }
        }
        if entry.kind == OverlayKind::ModelPicker {
            self.data.model_query = None;
        }
        Some(entry)
    }

    pub fn remove_kind(&mut self, kind: &OverlayKind) {
        let ids: Vec<u64> = self
            .stack
            .iter()
            .filter(|entry| &entry.kind == kind)
            .map(|entry| entry.id)
            .collect();
        for id in ids {
            self.remove(id);
        }
    }

    /// The `ui.request` behind a `UiDialog` entry.
    pub fn ui_request(&self, request_id: &str) -> Option<&UiRequest> {
        self.ui_requests
            .iter()
            .find(|request| request.id() == request_id)
    }

    /// Opens a `ui.request` dialog.
    pub fn push_ui_request(&mut self, request: UiRequest) -> u64 {
        let request_id = request.id().to_string();
        self.ui_requests
            .retain(|existing| existing.id() != request_id);
        self.ui_requests.push(request);
        self.push(OverlayKind::UiDialog { request_id })
    }

    /// Closes every `ui.request` dialog: the session or the connection they asked in is gone. Pickers the user opened stay.
    pub fn close_ui_dialogs(&mut self) {
        self.stack
            .retain(|entry| !matches!(entry.kind, OverlayKind::UiDialog { .. }));
        self.ui_requests.clear();
        self.external_target = None;
    }

    /// `ui.dismiss`: the host closed the dialog.
    pub fn dismiss_ui(&mut self, request_id: &str) {
        self.remove_kind(&OverlayKind::UiDialog {
            request_id: request_id.to_string(),
        });
        self.ui_requests
            .retain(|request| request.id() != request_id);
    }
}

/// Pure client-side slash commands (`slash-table.ts` `open(...)` entries without side effects):
/// open their local TUI overlay in 0 ms on frame 0 without waiting for a host round-trip or
/// Node cold-start. When the host already published `session.commands` and omitted a command
/// (restricted mode), defer to `submit` so host policy wins.
fn web_settings_advertised(store: &Store) -> bool {
    store.session.commands.iter().any(|entry| {
        entry.name == "web"
            && entry
                .argument_hint
                .as_deref()
                .is_some_and(|hint| hint.contains("settings"))
    })
}

/// Whether `/name` with no argument is one of the pickers `local_slash_overlay` opens without a host round trip
/// and without a second step (the model and settings pickers also have forms with arguments).
pub fn is_zero_arg_local_picker(name: &str) -> bool {
    matches!(
        name,
        "tree" | "fork" | "links" | "keys" | "hotkeys" | "effort" | "thinking"
    )
}

pub fn local_slash_overlay(store: &mut Store, text: &str) -> Option<OverlayKind> {
    let trimmed = text.trim();
    let (cmd, kind): (&[&str], OverlayKind) = match trimmed {
        "/model" => {
            store.overlay.data.model_query = None;
            (&["model"], OverlayKind::ModelPicker)
        }
        "/effort" | "/thinking" => (&["effort", "thinking"], OverlayKind::ThinkingPicker),
        "/settings --cli" | "/config --cli" | "/configuration --cli" => {
            (&["settings"], OverlayKind::SettingsPicker)
        }
        "/settings" | "/config" | "/configuration" => {
            // The host's local web settings win when it advertises them.
            if web_settings_advertised(store) {
                return None;
            }
            (&["settings"], OverlayKind::SettingsPicker)
        }
        "/keys" | "/hotkeys" => (&["keys", "hotkeys"], OverlayKind::Hotkeys),
        "/tree" => (&["tree"], OverlayKind::TreePicker),
        "/fork" => (&["fork"], OverlayKind::ForkPicker),
        "/links" => (&["links"], OverlayKind::Links),
        "/commands" => (&["commands"], OverlayKind::Commands { query: None }),
        _ => return None,
    };
    if !store.session.commands.is_empty()
        && !store.session.commands.iter().any(|entry| {
            cmd.iter()
                .any(|cmd| entry.name == *cmd || entry.aliases.iter().any(|alias| alias == cmd))
        })
    {
        return None;
    }
    Some(kind)
}

/// The host requests a picker needs when it opens (or `request_resync` to wake a lazy host
/// when no session snapshot has arrived yet).
pub fn open_effects(store: &mut Store, kind: &OverlayKind) -> Vec<Effect> {
    match kind {
        OverlayKind::TreePicker => store.overlay.data.tree = None,
        OverlayKind::ForkPicker => store.overlay.data.fork_messages = None,
        // The previous model's levels must not show while the new ones load.
        OverlayKind::ThinkingPicker => store.overlay.data.thinking_levels = None,
        _ => {}
    }
    if matches!(kind, OverlayKind::ModelPicker)
        && store.session.models.is_empty()
        && store.session.cursor.is_none()
    {
        return crate::store::wire::request_resync(store, "model_picker");
    }
    let needs_session_rpc = matches!(
        kind,
        OverlayKind::ThinkingPicker
            | OverlayKind::TreePicker
            | OverlayKind::ForkPicker
            | OverlayKind::SettingsPicker
            | OverlayKind::ThemePicker
    );
    if needs_session_rpc && store.session_id().is_none() && store.session.cursor.is_none() {
        return crate::store::wire::request_resync(store, "overlay_open");
    }
    let outgoing = match kind {
        OverlayKind::TreePicker => vec![Outgoing::Rpc(RpcCommand::GetTree)],
        OverlayKind::ForkPicker => vec![Outgoing::Rpc(RpcCommand::GetForkMessages)],
        OverlayKind::ThinkingPicker => vec![Outgoing::Rpc(RpcCommand::GetAvailableThinkingLevels)],
        OverlayKind::SettingsPicker => {
            if store.overlay.data.settings_project_scope {
                vec![Outgoing::SettingsListAt {
                    scope: "project".to_string(),
                }]
            } else {
                vec![Outgoing::SettingsList]
            }
        }
        OverlayKind::ThemePicker => vec![Outgoing::ThemesList],
        _ => Vec::new(),
    };
    outgoing
        .into_iter()
        .filter_map(|outgoing| store.send(outgoing))
        .collect()
}

/// Issues any pending data requests for overlays that were opened while the lazy host was still booting.
pub fn refresh_open_overlays(store: &mut Store) -> Vec<Effect> {
    let kinds: Vec<OverlayKind> = store
        .overlay
        .stack
        .iter()
        .map(|entry| entry.kind.clone())
        .collect();
    let mut effects = Vec::new();
    for kind in &kinds {
        match kind {
            OverlayKind::ThinkingPicker | OverlayKind::TreePicker | OverlayKind::ForkPicker => {
                effects.extend(open_effects(store, kind));
            }
            OverlayKind::SettingsPicker if store.overlay.data.settings.is_none() => {
                effects.extend(open_effects(store, kind));
            }
            OverlayKind::ThemePicker if store.overlay.data.themes.is_none() => {
                effects.extend(open_effects(store, kind));
            }
            _ => {}
        }
    }
    effects
}

/// Applies an `OverlayAction`.
pub fn reduce(store: &mut Store, action: OverlayAction) -> Vec<Effect> {
    match action {
        OverlayAction::Open(kind) => {
            store.overlay.push(kind.clone());
            open_effects(store, &kind)
        }
        OverlayAction::CloseTop => match store.overlay.stack.last().map(|entry| entry.id) {
            Some(id) => reduce(store, OverlayAction::Close(id)),
            None => Vec::new(),
        },
        OverlayAction::Close(id) => {
            // Closing a host dialog without an answer cancels it, so the host never waits forever.
            let kind = store
                .overlay
                .stack
                .iter()
                .find(|entry| entry.id == id)
                .map(|entry| entry.kind.clone());
            store.overlay.remove(id);
            if store.app.exit_when_closed && store.overlay.stack.is_empty() {
                store.app.quit = true;
            }
            match kind {
                Some(OverlayKind::UiDialog { request_id }) => {
                    vec![Effect::Send(ClientFrame::UiResponse {
                        response: UiResponse::new(request_id, UiAnswer::Cancelled(true)),
                    })]
                }
                // A message held for editing goes back to the queue when its list closes by any route.
                Some(OverlayKind::QueueList) => super::status::release_orphaned_hold(store),
                Some(OverlayKind::Panel { panel_id }) => {
                    store.extension.panels.retain(|panel| panel.id != panel_id);
                    Vec::new()
                }
                _ => Vec::new(),
            }
        }
        OverlayAction::AnswerUi { request_id, answer } => {
            store.overlay.dismiss_ui(&request_id);
            vec![Effect::Send(ClientFrame::UiResponse {
                response: UiResponse::new(request_id, answer),
            })]
        }
        OverlayAction::AnswerPage {
            request_id,
            value,
            key,
        } => {
            store.overlay.dismiss_ui(&request_id);
            let mut response = UiResponse::new(request_id, UiAnswer::Value(value));
            response.key = key;
            vec![Effect::Send(ClientFrame::UiResponse { response })]
        }
        OverlayAction::AnswerUiAction {
            request_id,
            answer,
            action,
        } => {
            store.overlay.dismiss_ui(&request_id);
            let mut response = UiResponse::new(request_id, answer);
            response.action = Some(action);
            vec![Effect::Send(ClientFrame::UiResponse { response })]
        }
        OverlayAction::FetchSettings { project } => {
            store.overlay.data.settings = None;
            store.overlay.data.settings_project_scope = project;
            let outgoing = if project {
                Outgoing::SettingsListAt {
                    scope: "project".to_string(),
                }
            } else {
                Outgoing::SettingsList
            };
            store.send(outgoing).into_iter().collect()
        }
        OverlayAction::Hold { request_id } => {
            vec![Effect::Send(ClientFrame::UiHold { id: request_id })]
        }
        OverlayAction::EditExternally { request_id, text } => {
            store.overlay.external_target = Some(request_id);
            vec![Effect::OpenExternalEditor {
                text,
                command: store.session.meta.settings.external_editor.clone(),
            }]
        }
    }
}

/// `$EDITOR` returned. When a dialog asked for it the result goes to that dialog (`overlay.external`) and this
/// returns true; otherwise it belongs to the prompt editor.
pub fn take_external(store: &mut Store, result: &Result<String, String>) -> bool {
    let Some(request_id) = store.overlay.external_target.take() else {
        return false;
    };
    let seq = store
        .overlay
        .external
        .as_ref()
        .map_or(1, |last| last.seq + 1);
    store.overlay.external = Some(ExternalEdit {
        seq,
        request_id,
        result: result.clone(),
    });
    true
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::protocol::decode_host_line;
    use crate::store::{Action, reduce};

    fn request(store: &mut Store, request: serde_json::Value) {
        let mut request = request;
        request["type"] = json!("extension_ui_request");
        let line = json!({ "type": "ui.request", "request": request }).to_string();
        reduce(
            store,
            Action::Host(decode_host_line(&line).expect("decodes")),
        );
    }

    #[test]
    fn a_second_commands_list_replaces_the_first() {
        let mut slice = OverlaySlice::default();
        slice.push(OverlayKind::Commands { query: None });
        let id = slice.push(OverlayKind::Commands {
            query: Some("mod".into()),
        });
        assert_eq!(slice.stack().len(), 1);
        assert_eq!(slice.stack()[0].id, id);
        let same = slice.push(OverlayKind::Commands {
            query: Some("mod".into()),
        });
        assert_eq!(same, id);
        assert_eq!(slice.stack().len(), 1);
    }

    #[test]
    fn one_entry_per_request_id_and_dismiss_removes_it() {
        let mut store = Store::new();
        request(
            &mut store,
            json!({ "id": "a", "method": "confirm", "title": "t", "message": "m" }),
        );
        request(
            &mut store,
            json!({ "id": "a", "method": "confirm", "title": "t2", "message": "m" }),
        );
        request(
            &mut store,
            json!({ "id": "b", "method": "input", "title": "i" }),
        );
        assert_eq!(store.overlay.stack().len(), 2);
        store.overlay.dismiss_ui("a");
        assert_eq!(store.overlay.stack().len(), 1);
        assert!(store.overlay.ui_request("a").is_none());
        assert!(store.overlay.ui_request("b").is_some());
    }

    #[test]
    fn a_trust_request_opens_a_layer_instead_of_being_cancelled() {
        let mut store = Store::new();
        let effects = {
            let mut request = json!({ "id": "t", "method": "trust", "title": "Trust?", "subject": "/x",
                "body": ["b"], "detail": "d", "rows": [{ "label": "Not now", "note": "n", "value": "not-now" }],
                "armDelayMs": 300 });
            request["type"] = json!("extension_ui_request");
            let line = json!({ "type": "ui.request", "request": request }).to_string();
            reduce(
                &mut store,
                Action::Host(decode_host_line(&line).expect("decodes")),
            )
        };
        assert!(effects.is_empty());
        assert!(store.overlay.ui_request("t").is_some());
    }

    #[test]
    fn hold_sends_ui_hold_and_answering_sends_one_response() {
        let mut store = Store::new();
        let effects = reduce(
            &mut store,
            Action::Overlay(OverlayAction::Hold {
                request_id: "a".to_string(),
            }),
        );
        assert_eq!(
            effects,
            vec![Effect::Send(ClientFrame::UiHold {
                id: "a".to_string()
            })]
        );
        request(
            &mut store,
            json!({ "id": "a", "method": "input", "title": "t" }),
        );
        let effects = reduce(
            &mut store,
            Action::Overlay(OverlayAction::AnswerUi {
                request_id: "a".to_string(),
                answer: UiAnswer::Value("x".to_string()),
            }),
        );
        assert_eq!(effects.len(), 1);
        assert!(store.overlay.stack().is_empty());
    }

    #[test]
    fn the_external_editor_result_goes_to_the_dialog_that_asked_and_to_the_prompt_otherwise() {
        let mut store = Store::new();
        store.editor.set_text("prompt");
        let effects = reduce(
            &mut store,
            Action::Overlay(OverlayAction::EditExternally {
                request_id: "e".to_string(),
                text: "seed".to_string(),
            }),
        );
        assert!(
            matches!(effects.as_slice(), [Effect::OpenExternalEditor { text, .. }] if text == "seed")
        );
        reduce(
            &mut store,
            Action::ExternalEditorDone(Ok("one".to_string())),
        );
        assert_eq!(store.editor.text(), "prompt", "the prompt is untouched");
        let first = store.overlay.external.clone().expect("delivered");
        assert_eq!((first.request_id.as_str(), first.seq), ("e", 1));
        // The next result is the prompt editor's again.
        reduce(
            &mut store,
            Action::ExternalEditorDone(Ok("two".to_string())),
        );
        assert_eq!(store.editor.text(), "two");
        assert_eq!(
            store.overlay.external.as_ref().map(|edit| edit.seq),
            Some(1)
        );
    }

    #[test]
    fn closing_a_dialog_forgets_the_editor_it_waited_for() {
        let mut store = Store::new();
        store.overlay.push_ui_request(
            serde_json::from_value(
                serde_json::json!({"id": "e", "method": "editor", "title": "t"}),
            )
            .expect("an editor request"),
        );
        reduce(
            &mut store,
            Action::Overlay(OverlayAction::EditExternally {
                request_id: "e".to_string(),
                text: "seed".to_string(),
            }),
        );
        store.overlay.dismiss_ui("e");
        store.editor.set_text("prompt");
        reduce(
            &mut store,
            Action::ExternalEditorDone(Ok("late".to_string())),
        );
        assert_eq!(store.editor.text(), "late", "the result is the prompt's");
        assert!(store.overlay.external.is_none());
    }

    #[test]
    fn closing_the_queue_list_releases_a_held_message() {
        let mut store = Store::new();
        store.status.held = Some(crate::store::status::Held {
            id: "q1".to_string(),
            mode: crate::store::status::QueueMode::Steer,
            text: "edit me".to_string(),
        });
        let id = store.overlay.push(OverlayKind::QueueList);
        let effects = reduce(&mut store, Action::Overlay(OverlayAction::Close(id)));
        assert!(store.status.held.is_none());
        // The release is a request to the host (or nothing without a session); the hold is gone either way.
        let _ = effects;
    }

    #[test]
    fn bare_slash_model_and_client_pickers_open_locally_at_once_and_wake_lazy_host() {
        let mut store = Store::new();
        store.app.owns_host = true;
        store.editor.set_text("/model");
        let effects = reduce(
            &mut store,
            Action::Submit(crate::store::action::SubmitKind::Default),
        );
        assert_eq!(
            store.overlay.stack().last().map(|entry| &entry.kind),
            Some(&OverlayKind::ModelPicker)
        );
        assert!(
            matches!(
                effects.as_slice(),
                [Effect::Send(ClientFrame::Resync { reason, .. })] if reason == "model_picker"
            ),
            "expected immediate resync wake on lazy startup, got {effects:?}"
        );
    }

    #[test]
    fn lazy_startup_effort_picker_wakes_host_and_fetches_levels_when_snapshot_lands() {
        let mut store = Store::new();
        store.app.owns_host = true;
        store.editor.set_text("/effort");
        let effects = reduce(
            &mut store,
            Action::Submit(crate::store::action::SubmitKind::Default),
        );
        assert_eq!(
            store.overlay.stack().last().map(|entry| &entry.kind),
            Some(&OverlayKind::ThinkingPicker)
        );
        assert!(
            matches!(
                effects.as_slice(),
                [Effect::Send(ClientFrame::Resync { reason, .. })] if reason == "overlay_open"
            ),
            "expected resync wake instead of 'Not connected' warning, got {effects:?}"
        );
        let snap = json!({
            "type": "snapshot",
            "protocolVersion": 1,
            "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": 0 },
            "at": 0,
            "snapshot": {
                "sessionId": "s1",
                "streaming": false,
                "steering": [],
                "followUp": [],
                "receipts": [],
                "capabilities": [],
                "messages": [],
                "tools": [],
                "activities": []
            }
        })
        .to_string();
        let refresh = reduce(
            &mut store,
            Action::Host(decode_host_line(&snap).expect("snapshot decodes")),
        );
        assert!(
            refresh.iter().any(|effect| matches!(
                effect,
                Effect::Send(ClientFrame::Rpc {
                    command: RpcCommand::GetAvailableThinkingLevels,
                    ..
                })
            )),
            "snapshot arrival should fetch thinking levels for already-open ThinkingPicker: {refresh:?}"
        );
    }

    fn command(name: &str, hint: Option<&str>) -> crate::protocol::CommandEntry {
        serde_json::from_value(json!({
            "name": name,
            "argumentHint": hint,
        }))
        .expect("command decodes")
    }

    #[test]
    fn keys_thinking_and_cli_settings_open_locally() {
        let mut store = Store::new();
        assert_eq!(
            local_slash_overlay(&mut store, "/keys"),
            Some(OverlayKind::Hotkeys)
        );
        assert_eq!(
            local_slash_overlay(&mut store, "/hotkeys"),
            Some(OverlayKind::Hotkeys)
        );
        assert_eq!(
            local_slash_overlay(&mut store, "/thinking"),
            Some(OverlayKind::ThinkingPicker)
        );
        for text in [
            "/settings --cli",
            "/config --cli",
            "/configuration --cli",
            "/config",
        ] {
            assert_eq!(
                local_slash_overlay(&mut store, text),
                Some(OverlayKind::SettingsPicker),
                "{text}"
            );
        }
    }

    #[test]
    fn bare_settings_defers_to_the_host_when_web_advertises_settings() {
        let mut store = Store::new();
        store.session.commands = vec![
            command("settings", None),
            command("web", Some("[settings]")),
        ];
        for text in ["/settings", "/config", "/configuration"] {
            assert_eq!(local_slash_overlay(&mut store, text), None, "{text}");
        }
        assert_eq!(
            local_slash_overlay(&mut store, "/settings --cli"),
            Some(OverlayKind::SettingsPicker)
        );
    }

    #[test]
    fn opening_the_effort_picker_drops_the_previous_models_levels() {
        let mut store = Store::new();
        store.overlay.data.thinking_levels = Some(vec![crate::protocol::ThinkingLevel::High]);
        let _ = open_effects(&mut store, &OverlayKind::ThinkingPicker);
        assert!(store.overlay.data.thinking_levels.is_none());
    }

    #[test]
    fn fetching_settings_drops_the_rows_of_the_other_file() {
        let mut store = Store::new();
        store.overlay.data.settings = Some(Vec::new());
        let _ = reduce(
            &mut store,
            Action::Overlay(OverlayAction::FetchSettings { project: true }),
        );
        assert!(store.overlay.data.settings.is_none());
    }
}
