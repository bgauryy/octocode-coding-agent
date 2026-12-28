//! The layer stack and input routing. Keys go, in order: dialogs and pickers (top first; a modal layer stops the
//! walk), the autocomplete popup, transcript search and selection, the editor, then the global keymap. Pointer
//! events go to the layer that owns their target, else to the base component that registered it. Pastes go to the
//! top layer, else to the editor.
//!
//! Packages add handling in their own `handle_*` functions, not here.

use std::time::Instant;

use ratatui::crossterm::event::{KeyEvent, KeyEventKind};

use crate::protocol::{ClientFrame, InvokeOp, OpenTarget, RpcCommand, UiRequest};
use crate::store::{
    Action, ExtensionAction, Outgoing, OverlayAction, OverlayEntry, OverlayKind, Store, SubmitKind,
    TranscriptAction,
};

use super::ViewState;
use super::component::{KeyOutcome, Layer};
use super::interact::Target;
use super::pointer::PointerEvent;
use crate::keymap::{KeyContext, cmd};

/// Open layers, bottom first, each with its overlay entry id.
#[derive(Default)]
pub struct LayerStack {
    entries: Vec<(u64, Box<dyn Layer>)>,
}

impl LayerStack {
    /// Follows `store.overlay`: drops closed layers, builds new ones, keeps their order, and lets each sync.
    pub fn sync(&mut self, store: &Store) {
        let visible: Vec<OverlayEntry> = store.overlay.visible().cloned().collect();
        self.entries
            .retain(|(id, _)| visible.iter().any(|entry| entry.id == *id));
        for entry in &visible {
            if !self.entries.iter().any(|(id, _)| *id == entry.id)
                && let Some(layer) = super::modals::build(entry, store)
            {
                self.entries.push((entry.id, layer));
            }
        }
        self.entries
            .sort_by_key(|(id, _)| visible.iter().position(|entry| entry.id == *id));
        for (_, layer) in &mut self.entries {
            layer.sync(store);
        }
    }

    /// Lets every layer act on its own deadline (`Layer::tick`); the loop applies the actions it returns.
    pub fn tick(&mut self, now: Instant, store: &Store) -> Vec<Action> {
        self.entries
            .iter_mut()
            .flat_map(|(_, layer)| layer.tick(now, store))
            .collect()
    }

    /// Earliest functional deadline across open layers (e.g. a dialog's auto-timeout), independent of focus.
    pub fn next_deadline(&self, store: &Store) -> Option<Instant> {
        self.entries
            .iter()
            .filter_map(|(_, layer)| layer.next_deadline(store))
            .min()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether any open layer is modal.
    pub fn has_modal(&self) -> bool {
        self.entries.iter().any(|(_, layer)| layer.modal())
    }

    pub fn iter(&self) -> impl Iterator<Item = (u64, &dyn Layer)> {
        self.entries.iter().map(|(id, layer)| (*id, layer.as_ref()))
    }

    fn get_mut(&mut self, id: u64) -> Option<&mut Box<dyn Layer>> {
        self.entries
            .iter_mut()
            .find(|(entry, _)| *entry == id)
            .map(|(_, layer)| layer)
    }

    fn top_down(&mut self) -> impl Iterator<Item = &mut Box<dyn Layer>> {
        self.entries.iter_mut().rev().map(|(_, layer)| layer)
    }
}

fn consumed(outcome: KeyOutcome) -> Option<Vec<Action>> {
    match outcome {
        KeyOutcome::Consumed(actions) => Some(actions),
        KeyOutcome::Pass => None,
    }
}

/// Routes a key through the stack. While the host has a terminal input listener (`input.watch`) it hears every key
/// press too (`onTerminalInput`); it cannot consume one.
pub fn route_key(view: &mut ViewState, key: &KeyEvent, store: &Store, now: Instant) -> Vec<Action> {
    let mut actions = route_key_to_layers(view, key, store, now);
    if store.extension.input_watch
        && key.kind != KeyEventKind::Release
        && let Some(data) = crate::terminal::encode::encode_key(key)
    {
        actions.insert(
            0,
            Action::Extension(ExtensionAction::Send(ClientFrame::InputKey { data })),
        );
    }
    actions
}

fn route_key_to_layers(
    view: &mut ViewState,
    key: &KeyEvent,
    store: &Store,
    now: Instant,
) -> Vec<Action> {
    // A held Ctrl+C or Esc acts once: its autorepeat is not a second press (it would exit, or close every layer and
    // then run the double-Esc action).
    if key.kind == KeyEventKind::Repeat
        && matches!(
            store.keymap.command(KeyContext::Global, key),
            Some(cmd::CLEAR | cmd::INTERRUPT)
        )
    {
        return Vec::new();
    }
    // Tool output behind a question or approval can be opened while it waits (`dialog-selector.ts:345`).
    if store.keymap.command(KeyContext::Global, key) == Some(cmd::TOOLS_EXPAND)
        && top_is_choice_dialog(store)
    {
        return global_key(view, key, store);
    }
    for layer in view.layers.top_down() {
        if let Some(actions) = consumed(layer.handle_key(key, store)) {
            return actions;
        }
        if layer.modal() {
            return Vec::new();
        }
    }
    if let Some(actions) = consumed(super::popup::handle_key(view, key, store)) {
        return actions;
    }
    if let Some(actions) = consumed(super::transcript::handle_key(view, key, store)) {
        return actions;
    }
    if let Some(actions) = consumed(super::editor::handle_key_at(view, key, store, now)) {
        return actions;
    }
    global_key(view, key, store)
}

/// Whether the top layer is a select, confirm or ask dialog (the dialogs `DialogSelector` draws).
fn top_is_choice_dialog(store: &Store) -> bool {
    let Some(OverlayKind::UiDialog { request_id }) =
        store.overlay.visible().last().map(|entry| &entry.kind)
    else {
        return false;
    };
    matches!(
        store.overlay.ui_request(request_id),
        Some(UiRequest::Select(_) | UiRequest::Confirm(_) | UiRequest::Ask(_))
    )
}

/// The global keymap (after every layer passed).
fn global_key(view: &mut ViewState, key: &KeyEvent, store: &Store) -> Vec<Action> {
    let Some(command) = store.keymap.command(KeyContext::Global, key) else {
        return Vec::new();
    };
    match command {
        // Esc and Ctrl+C never get here: the editor owns them (`editor::ctrl_c`, `editor::escape`).
        // A held Ctrl+D that deleted the last character forward does not exit on its next repeat.
        cmd::EXIT if store.editor.is_empty() && key.kind == KeyEventKind::Press => {
            vec![Action::Quit]
        }
        cmd::SUSPEND => vec![Action::Suspend],
        cmd::TOOLS_EXPAND => vec![Action::Transcript(TranscriptAction::ToggleExpandAll)],
        cmd::THINKING_TOGGLE => vec![Action::Transcript(TranscriptAction::ToggleThinking)],
        cmd::MODEL_SELECT => vec![Action::Overlay(OverlayAction::Open(
            OverlayKind::ModelPicker,
        ))],
        cmd::MODEL_CYCLE_FORWARD => cycle_model("forward"),
        cmd::MODEL_CYCLE_BACKWARD => cycle_model("backward"),
        cmd::THINKING_CYCLE => vec![Action::Send(Outgoing::Rpc(RpcCommand::CycleThinkingLevel))],
        cmd::EDITOR_EXTERNAL => vec![Action::OpenExternalEditor],
        cmd::MESSAGE_COPY => copy_message(view, store),
        cmd::TOGGLE_MOUSE => vec![Action::SetMouseCapture(!store.app.mouse_capture)],
        cmd::SESSION_NEW => vec![Action::Send(Outgoing::command("/new"))],
        cmd::SESSION_TREE => vec![Action::Overlay(OverlayAction::Open(
            OverlayKind::TreePicker,
        ))],
        cmd::SESSION_FORK => vec![Action::Overlay(OverlayAction::Open(
            OverlayKind::ForkPicker,
        ))],
        // `/resume` is the host's: it answers with a `pickSession` request the session picker draws (WIRE.md 4.7).
        cmd::SESSION_RESUME => vec![Action::Send(Outgoing::command("/resume"))],
        _ => Vec::new(),
    }
}

/// Ctrl+P and Shift+Ctrl+P: the next or previous model (`AgentSessionApi.cycleModel(direction)`).
fn cycle_model(direction: &str) -> Vec<Action> {
    vec![Action::Send(Outgoing::Invoke {
        op: InvokeOp::CycleModel,
        args: vec![serde_json::json!(direction)],
    })]
}

/// Ctrl+X: the transcript selection when there is one and `copyOnSelect` has not copied it already, else the host's
/// `/copy` (the last answer; `handleCopyCommand` with `preferSelection`).
pub fn copy_message(view: &ViewState, store: &Store) -> Vec<Action> {
    let selected = if store.session.meta.settings.copy_on_select {
        Vec::new()
    } else {
        view.transcript.copy_action(store)
    };
    if selected.is_empty() {
        vec![Action::Send(Outgoing::command("/copy"))]
    } else {
        selected
    }
}

/// Routes a pointer event to the layer or base component that owns its target.
pub fn route_pointer(view: &mut ViewState, event: &PointerEvent, store: &Store) -> Vec<Action> {
    let layer_id = match event.target() {
        Some(
            Target::Blocker { layer }
            | Target::ListRow { layer, .. }
            | Target::Tab { layer, .. }
            | Target::LayerBody { layer },
        ) => Some(*layer),
        _ => None,
    };
    if let Some(id) = layer_id {
        return view
            .layers
            .get_mut(id)
            .and_then(|layer| consumed(layer.handle_pointer(event, store)))
            .unwrap_or_default();
    }
    if view.layers.has_modal() {
        return Vec::new();
    }
    if let Some(actions) = super::transcript::handle_pointer(view, event, store) {
        return actions;
    }
    match event {
        PointerEvent::Click { target, .. } => match target {
            Target::ToggleCell(id) => {
                vec![Action::Transcript(TranscriptAction::ToggleCell(id.clone()))]
            }
            // A thinking run has its own state: it must not fold or unfold the message's long text.
            Target::ThinkingToggle(id, run) => {
                vec![Action::Transcript(TranscriptAction::ToggleThinkingRun {
                    id: id.clone(),
                    run: *run,
                })]
            }
            Target::JumpToBottom => {
                view.transcript.scroll_to_bottom();
                Vec::new()
            }
            // The fence's raw code goes to the clipboard; the reducer flashes the confirmation.
            Target::CopyCode(code) => vec![Action::Transcript(TranscriptAction::CopySelection(
                code.to_string(),
            ))],
            Target::BatchToggle(id) => {
                vec![Action::Transcript(TranscriptAction::ToggleCell(id.clone()))]
            }
            Target::Link { url } => vec![Action::Send(Outgoing::Open(OpenTarget::Url {
                url: url.clone(),
            }))],
            Target::Path { path, line } => {
                vec![Action::Send(Outgoing::Open(OpenTarget::Path {
                    path: path.clone(),
                    line: *line,
                }))]
            }
            Target::WidgetLine { key, line } => vec![Action::Send(Outgoing::WidgetClick {
                key: key.clone(),
                line: *line,
            })],
            Target::Custom {
                owner: super::footer::target::OWNER,
                id,
            } => match *id {
                super::footer::target::MODEL => vec![Action::Overlay(OverlayAction::Open(
                    OverlayKind::ModelPicker,
                ))],
                super::footer::target::RUNNING | super::footer::target::MERGE => {
                    vec![Action::Send(Outgoing::command("/agents"))]
                }
                super::footer::target::STATUS => vec![Action::Send(Outgoing::command("/status"))],
                super::footer::target::BACKLOG => {
                    vec![Action::Send(Outgoing::command("/backlog"))]
                }
                super::footer::target::PERMISSION => {
                    vec![Action::Send(Outgoing::command("/permissions"))]
                }
                _ => Vec::new(),
            },
            Target::PopupItem(index) => super::popup::click_index(view, *index, store),
            Target::QueueItem(_) => super::queue::open_list(store).into_iter().collect(),
            Target::Editor => super::editor::handle_pointer(view, event, store),
            _ => Vec::new(),
        },
        PointerEvent::Scroll {
            target: Some(Target::Popup | Target::PopupItem(_)),
            dy,
            ..
        } => {
            // Node's list wheel moves one row and stops at the ends; only keys wrap.
            view.popup.scroll(i32::from(*dy));
            Vec::new()
        }
        PointerEvent::DragStart {
            target: Target::Transcript,
            ..
        }
        | PointerEvent::DragMove {
            target: Target::Transcript,
            ..
        }
        | PointerEvent::DragEnd {
            target: Target::Transcript,
            ..
        } => super::transcript::handle_drag(view, event, store),
        _ => Vec::new(),
    }
}

/// Routes a bracketed paste: the top layer, else (when nothing modal is open) the editor.
pub fn route_paste(view: &mut ViewState, text: String, store: &Store) -> Vec<Action> {
    for layer in view.layers.top_down() {
        if let Some(actions) = consumed(layer.handle_paste(&text, store)) {
            return actions;
        }
        if layer.modal() {
            return Vec::new();
        }
    }
    if view.transcript.search.open {
        return super::transcript::handle_paste(view, &text);
    }
    super::editor::handle_paste(view, text, store)
}

/// Submits on Enter (used by the editor's keymap); kept here so the follow-up rule lives next to routing.
pub fn submit_action(follow_up: bool) -> Action {
    Action::Submit(if follow_up {
        SubmitKind::FollowUp
    } else {
        SubmitKind::Default
    })
}

#[cfg(test)]
mod tests {
    use ratatui::buffer::Buffer;
    use ratatui::crossterm::event::{KeyCode, KeyModifiers};
    use ratatui::layout::{Position, Rect};
    use serde_json::json;

    use super::*;
    use crate::store::NoticeLevel;
    use crate::theme::Theme;
    use crate::ui::modals::dialogs::testing::Rig;
    use crate::ui::transcript::selection::Point;

    fn route(
        store: &Store,
        view: &mut ViewState,
        code: KeyCode,
        mods: KeyModifiers,
    ) -> Vec<Action> {
        route_key(view, &KeyEvent::new(code, mods), store, Instant::now())
    }

    fn invoke(direction: &str) -> Action {
        Action::Send(Outgoing::Invoke {
            op: InvokeOp::CycleModel,
            args: vec![json!(direction)],
        })
    }

    #[test]
    fn tool_output_expands_behind_a_question_or_approval_but_not_behind_a_text_dialog() {
        let mut rig = Rig::new(90, 30);
        rig.request(
            json!({ "id": "s1", "method": "select", "title": "Pick", "options": ["A", "B"] }),
        );
        rig.draw();
        assert!(!rig.store.transcript.expand_all);
        rig.key_mod(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert!(rig.store.transcript.expand_all);
        assert!(rig.store.overlay.top().is_some(), "the question stays open");
        rig.key_mod(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert!(!rig.store.transcript.expand_all);

        let mut rig = Rig::new(90, 30);
        rig.request(
            json!({ "id": "c1", "method": "confirm", "title": "Run it?", "message": "rm -rf x" }),
        );
        rig.draw();
        rig.key_mod(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert!(rig.store.transcript.expand_all);

        let mut rig = Rig::new(90, 30);
        rig.request(json!({ "id": "i1", "method": "input", "title": "Name" }));
        rig.draw();
        rig.key_mod(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert!(
            !rig.store.transcript.expand_all,
            "a text dialog keeps its keys"
        );
    }

    #[test]
    fn a_watching_host_hears_escape_and_a_silent_one_does_not() {
        let mut view = ViewState::new();
        let mut store = Store::new();
        let heard = |actions: &[Action]| {
            actions.iter().any(|a| {
                matches!(
                    a,
                    Action::Extension(ExtensionAction::Send(ClientFrame::InputKey { data }))
                        if data == "\x1b"
                )
            })
        };
        assert!(!heard(&route(
            &store,
            &mut view,
            KeyCode::Esc,
            KeyModifiers::NONE
        )));
        store.extension.input_watch = true;
        assert!(heard(&route(
            &store,
            &mut view,
            KeyCode::Esc,
            KeyModifiers::NONE
        )));
    }

    #[test]
    fn a_key_release_never_reaches_a_watching_host() {
        let mut view = ViewState::new();
        let mut store = Store::new();
        store.extension.input_watch = true;
        let mut key = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        key.kind = KeyEventKind::Release;
        let actions = route_key(&mut view, &key, &store, Instant::now());
        assert!(!actions.iter().any(|a| matches!(
            a,
            Action::Extension(ExtensionAction::Send(ClientFrame::InputKey { .. }))
        )));
    }

    #[test]
    fn the_model_cycle_keys_name_their_direction() {
        let store = Store::new();
        let mut view = ViewState::new();
        assert_eq!(
            route(&store, &mut view, KeyCode::Char('p'), KeyModifiers::CONTROL),
            vec![invoke("forward")]
        );
        assert_eq!(
            route(
                &store,
                &mut view,
                KeyCode::Char('p'),
                KeyModifiers::CONTROL | KeyModifiers::SHIFT
            ),
            vec![invoke("backward")]
        );
    }

    #[test]
    fn ctrl_x_copies_the_selection_else_asks_the_host_to_copy_the_last_answer() {
        let mut store = Store::new();
        // With `copyOnSelect` off the selection waits for a copy key (`preferSelection`).
        store.session.meta.settings.copy_on_select = false;
        let mut view = ViewState::new();
        let ctrl_x = |store: &Store, view: &mut ViewState| {
            route(store, view, KeyCode::Char('x'), KeyModifiers::CONTROL)
        };
        assert_eq!(
            ctrl_x(&store, &mut view),
            vec![Action::Send(Outgoing::command("/copy"))]
        );

        let id = store
            .transcript
            .push_notice(NoticeLevel::Info, "alpha beta gamma");
        let area = Rect::new(0, 0, 60, 8);
        let mut buf = Buffer::empty(area);
        crate::ui::render_root(
            &store,
            &Theme::default(),
            &mut view,
            area,
            &mut buf,
            Instant::now(),
            0.0,
        );
        let row = (0..area.height)
            .find(|y| (0..area.width).any(|x| buf[(x, *y)].symbol() == "a"))
            .unwrap_or(0);
        let first = view
            .transcript
            .point_at(Position { x: 0, y: row }, true)
            .map_or(0, |point| point.row);
        let (start, end) = (
            Point {
                cell: id.clone(),
                row: first,
                col: 0,
            },
            Point {
                cell: id,
                row: first,
                col: 59,
            },
        );
        view.transcript.selection.start(start);
        view.transcript.selection.extend(end);
        view.transcript.selection.finish();
        let actions = ctrl_x(&store, &mut view);
        assert!(
            matches!(actions.as_slice(),
                [Action::Transcript(TranscriptAction::CopySelection(text))] if text.contains("alpha beta gamma")),
            "{actions:?}"
        );
        // With `copyOnSelect` on, finishing the selection copied it: ctrl+x copies the last answer.
        store.session.meta.settings.copy_on_select = true;
        assert_eq!(
            ctrl_x(&store, &mut view),
            vec![Action::Send(Outgoing::command("/copy"))]
        );
    }

    #[test]
    fn clicking_footer_pills_routes_to_model_picker_agents_and_status() {
        use crate::ui::footer::target;
        use ratatui::layout::Position;
        let store = Store::new();
        let mut view = ViewState::new();
        let click = |id: u64, view: &mut ViewState| {
            route_pointer(
                view,
                &PointerEvent::Click {
                    target: Target::Custom {
                        owner: target::OWNER,
                        id,
                    },
                    pos: Position { x: 0, y: 0 },
                },
                &store,
            )
        };
        assert_eq!(
            click(target::MODEL, &mut view),
            vec![Action::Overlay(OverlayAction::Open(
                OverlayKind::ModelPicker
            ))]
        );
        assert_eq!(
            click(target::RUNNING, &mut view),
            vec![Action::Send(Outgoing::command("/agents"))]
        );
        assert_eq!(
            click(target::STATUS, &mut view),
            vec![Action::Send(Outgoing::command("/status"))]
        );
        assert_eq!(
            click(target::MERGE, &mut view),
            vec![Action::Send(Outgoing::command("/agents"))]
        );
        assert_eq!(
            click(target::BACKLOG, &mut view),
            vec![Action::Send(Outgoing::command("/backlog"))]
        );
    }
}
