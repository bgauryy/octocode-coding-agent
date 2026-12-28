//! The `Store`: the single owner of UI domain state, split into slices, changed only by `reduce`.
//!
//! `reduce(&mut Store, Action) -> Vec<Effect>` is synchronous and does no I/O; effects run in `app/effects.rs` and
//! report back as actions. Components never mutate the store; they read it through `ui::Ctx` and return actions.
//!
//! The store may import `text`, `protocol`, `theme` and `keymap`, never `ui` or `app`. What the reducer needs is here:
//! the editor's data model (`editor/{buffer,history,kill_ring,undo,paste}.rs`), the thinking timings
//! (`thinking.rs`), the copy and mouse notice texts (`copy_text.rs`) and the session's activity light
//! (`SessionSlice::light`). The keymap is `src/keymap.rs`.

pub mod action;
pub mod assets;
pub mod copy_text;
pub mod draft_persist;
pub mod editor;
pub mod effect;
pub mod extension;
pub mod history;
pub mod next_steps;
pub mod overlay;
pub mod queue;
pub mod segments;
pub mod session;
pub mod status;
pub mod thinking;
pub mod transcript;
pub mod wire;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

pub use action::{Action, Outgoing, PasteContext, SubmitKind};
pub use editor::{EditorAction, EditorMode, EditorSlice};
pub use effect::Effect;
pub use extension::{ExtensionAction, ExtensionSlice};
pub use overlay::{OverlayAction, OverlayEntry, OverlayKind, OverlaySlice};
pub use session::{Link, SessionSlice};
pub use status::StatusSlice;
pub use transcript::{Cell, CellBody, CellId, NoticeLevel, TranscriptAction, TranscriptSlice};

use crate::keymap::Keymap;
use crate::protocol::{
    Appearance, ApplicationCommand, BRIDGE_PROTOCOL_VERSION, ClientFrame, CommandBody, InvokeOp,
    RpcCommand, SessionStatus,
};

/// A line the editor sent: put back in the editor when the host refuses it (`refused`, or `ok: false`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Draft {
    pub text: String,
}

/// What a pending request was for, so its `response` can be interpreted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    /// An application command (`action` name).
    App(&'static str),
    /// An interrupt awaiting a response, scoped to the run the user saw.
    Abort(String),
    /// An RPC command (`type` name).
    Rpc(&'static str),
    /// A `submit` line (WIRE.md 5.1): `label` names it in notices; `draft` is the editor text to restore on refusal.
    Submit {
        label: String,
        draft: Option<Draft>,
    },
    Invoke(InvokeOp),
    SessionsList,
    SessionsRemove,
    SessionsRename,
    History,
    AssetRead(String),
    SettingsList {
        project: bool,
    },
    SettingsSet,
    ThemesList,
    ThemeSet,
    Open,
    PermissionCycle,
}

impl Purpose {
    /// A short label for notices.
    pub fn label(&self) -> String {
        match self {
            Self::App(action) => (*action).to_string(),
            Self::Abort(_) => "abort".to_string(),
            Self::Rpc(kind) => (*kind).to_string(),
            Self::Submit { label, .. } => label.clone(),
            Self::Invoke(op) => format!("{op:?}"),
            Self::SessionsList | Self::SessionsRemove | Self::SessionsRename => {
                "sessions".to_string()
            }
            Self::History => "history".to_string(),
            Self::AssetRead(_) => "read".to_string(),
            Self::SettingsList { .. } | Self::SettingsSet => "settings".to_string(),
            Self::ThemesList | Self::ThemeSet => "theme".to_string(),
            Self::Open => "open".to_string(),
            Self::PermissionCycle => "permissions".to_string(),
        }
    }
}

/// Whether a walk of `root` still belongs to this session: the folder `host.meta` names, which the popup resolves
/// paths against.
fn files_root_is_current(store: &Store, root: &std::path::Path) -> bool {
    root == std::path::Path::new(store.session.cwd())
}

/// How a `submit` line is named in a notice: its command word, else `message`.
fn submit_label(text: &str) -> String {
    match text.split_whitespace().next() {
        Some(word) if word.starts_with('/') || word.starts_with('!') => word.to_string(),
        _ => "message".to_string(),
    }
}

/// Maximum in-flight requests retained before evicting oldest unanswered entries.
const MAX_PENDING_REQUESTS: usize = 512;

/// Requests waiting for a `response`.
#[derive(Debug, Clone, Default)]
pub struct Requests {
    next: u64,
    pending: HashMap<String, Purpose>,
    order: std::collections::VecDeque<String>,
}

impl Requests {
    /// A fresh request id, registered with its purpose.
    pub fn issue(&mut self, purpose: Purpose) -> String {
        self.next += 1;
        let id = format!("tui-{}", self.next);
        self.pending.insert(id.clone(), purpose);
        self.order.push_back(id.clone());
        while self.pending.len() > MAX_PENDING_REQUESTS {
            if let Some(oldest) = self.order.pop_front() {
                self.pending.remove(&oldest);
            } else {
                break;
            }
        }
        if self.order.len() > MAX_PENDING_REQUESTS * 2 {
            self.order.retain(|k| self.pending.contains_key(k));
        }
        id
    }

    /// The purpose of a request, removed.
    pub fn take(&mut self, id: &str) -> Option<Purpose> {
        self.pending.remove(id)
    }

    #[cfg(test)]
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// Forgets every request: the host is gone, no answer will come.
    pub fn clear(&mut self) {
        self.pending.clear();
        self.order.clear();
    }

    /// Forgets the requests `stale` picks: their answers, if any still come, are ignored.
    pub fn forget(&mut self, stale: impl Fn(&Purpose) -> bool) {
        self.pending.retain(|_, purpose| !stale(purpose));
        self.order.retain(|k| self.pending.contains_key(k));
    }

    /// Whether a request with `purpose` still waits for its response (a failed `sessions.list` or
    /// `sessions.remove` ends the session picker's wait).
    pub fn has(&self, purpose: &Purpose) -> bool {
        self.pending.values().any(|pending| pending == purpose)
    }
}

/// Client-wide flags.
#[derive(Debug, Clone)]
pub struct AppFlags {
    pub quit: bool,
    /// `--demo`: no host.
    pub demo: bool,
    /// `--pre-session`: the questions asked before a session exists. Only the host's dialogs are drawn, and the host
    /// closing its channel is how they end (a plain exit, not a failure).
    pub pre_session: bool,
    /// `--open settings`: the client ends when the last view closes (`octocode configuration`).
    pub exit_when_closed: bool,
    /// This process started the host (`launcher.rs`): the host ending is reported by the launcher with the host's exit
    /// status, and the questions before a session end on the same client (the session's `host.meta` follows them).
    pub owns_host: bool,
    /// Terminal focus (FocusGained / FocusLost); animations pause without it.
    pub focused: bool,
    /// Regular mode (`--inline`): main screen + native scrollback instead of alternate screen.
    pub inline: bool,
    pub mouse_capture: bool,
    pub cols: u16,
    pub rows: u16,
    /// Bumps when `host.meta.theme` changes; the event loop rebuilds its `Theme` then.
    pub theme_rev: u64,
    /// When `keypress-activity` last went out (at most one a second while keys arrive).
    pub keypress_sent: Option<Instant>,
    /// A `copy` outcome waits for the last reply's full text (`asset.read`), and how it confirms the copy.
    pub copy_pending: Option<CopyConfirm>,
    /// What a finished copy of the last reply says (`Copied last agent message to clipboard · …`), when a typed
    /// `/copy` started it.
    pub copy_status: Option<String>,
    /// What the startup OSC 11 probe found (`hello.terminal.appearance`).
    pub appearance: Option<crate::protocol::ProbedAppearance>,
    /// The terminal's colours the probes read (`Action::TerminalColors`): the theme draws terminal-default tokens
    /// with them, and the host builds its system theme from them (`hello.terminal.colors`,
    /// `terminal.appearance.colors`).
    pub terminal_colors: crate::theme::TerminalColors,
    /// Bumps when `terminal_colors` changed; the event loop rebuilds its `Theme` then (quietly: a host theme that
    /// does not load was reported for the change that made it).
    pub colors_rev: u64,
    /// The process's exit code once `quit` is set: 0, 129 when the terminal went away, 128 plus the signal.
    pub exit_code: i32,
    /// One line the process prints to stderr after the terminal is restored, when something other than the user ended it.
    pub exit_message: Option<String>,
    /// Bumps when the host switched to another session (`host.meta.sessionId` changed): the loop drops what it drew for
    /// the old one (kitty images).
    pub session_rev: u64,
}

impl Default for AppFlags {
    fn default() -> Self {
        Self {
            quit: false,
            demo: false,
            pre_session: false,
            exit_when_closed: false,
            owns_host: false,
            focused: true,
            inline: false,
            mouse_capture: true,
            cols: 80,
            rows: 24,
            theme_rev: 0,
            keypress_sent: None,
            copy_pending: None,
            copy_status: None,
            appearance: None,
            terminal_colors: crate::theme::TerminalColors::default(),
            colors_rev: 0,
            exit_code: 0,
            exit_message: None,
            session_rev: 0,
        }
    }
}

/// The store.
#[derive(Debug, Clone)]
pub struct Store {
    /// The time `reduce` runs at; the event loop sets it before each batch (tests set it directly).
    pub now: Instant,
    pub session: SessionSlice,
    pub transcript: TranscriptSlice,
    pub editor: EditorSlice,
    pub next_steps: Option<next_steps::Submission>,
    pub overlay: OverlaySlice,
    pub extension: ExtensionSlice,
    pub status: StatusSlice,
    pub requests: Requests,
    pub app: AppFlags,
    /// The resolved keymap: default bindings plus `host.meta.keybindings`.
    pub keymap: Arc<Keymap>,
    /// Where drops are recorded when the host asked for a debug log; records nothing otherwise.
    pub debug: crate::debug_log::DebugLog,
    /// Monotonic revision bumped only when visual state changes; non-visual actions (`HostTick`, `SetTitle`,
    /// `KeypressActivity`, closed-popup `RefreshFiles`/`FilesProgress`) leave it unchanged.
    pub visual_rev: u64,
}

impl Default for Store {
    fn default() -> Self {
        Self::new()
    }
}

impl Store {
    pub fn new() -> Self {
        Self {
            now: Instant::now(),
            session: SessionSlice::default(),
            transcript: TranscriptSlice::default(),
            editor: EditorSlice::default(),
            next_steps: None,
            overlay: OverlaySlice::default(),
            extension: ExtensionSlice::default(),
            status: StatusSlice::default(),
            requests: Requests::default(),
            app: AppFlags::default(),
            keymap: Arc::new(Keymap::defaults()),
            debug: crate::debug_log::DebugLog::default(),
            visual_rev: 0,
        }
    }

    /// Marks that visual store state changed and needs a frame.
    pub fn bump_visual(&mut self) {
        self.visual_rev = self.visual_rev.wrapping_add(1);
    }

    /// The session id commands are addressed to.
    pub fn session_id(&self) -> Option<String> {
        if !self.session.session_id.is_empty() {
            return Some(self.session.session_id.clone());
        }
        self.session
            .meta
            .session_id
            .clone()
            .filter(|id| !id.is_empty())
    }

    /// A local notice.
    pub fn notice(&mut self, level: NoticeLevel, text: impl Into<String>) {
        self.transcript.push_notice(level, text);
        self.bump_visual();
    }

    /// Builds the frame for `outgoing`, registering its id; `None` (with a notice) when it cannot be sent.
    pub fn send(&mut self, outgoing: Outgoing) -> Option<Effect> {
        let frame = match outgoing {
            Outgoing::App(body) => {
                let Some(session_id) = self.session_id() else {
                    self.notice(NoticeLevel::Warning, "Not connected to a session yet");
                    return None;
                };
                self.status.note_outgoing(&Outgoing::App(body.clone()));
                if self.status.optimistic_status.is_some() {
                    self.bump_visual();
                }
                let id = self.requests.issue(command_purpose(&body));
                ClientFrame::App {
                    id: id.clone(),
                    command: ApplicationCommand {
                        id,
                        session_id,
                        body,
                    },
                }
            }
            Outgoing::Rpc(command) => {
                self.status.note_outgoing(&Outgoing::Rpc(command.clone()));
                if self.status.optimistic_status.is_some() {
                    self.bump_visual();
                }
                let id = self.requests.issue(Purpose::Rpc(command.type_name()));
                ClientFrame::Rpc { id, command }
            }
            Outgoing::Submit { text, intent } => ClientFrame::Submit {
                id: self.requests.issue(Purpose::Submit {
                    label: submit_label(&text),
                    draft: None,
                }),
                text,
                intent,
                next_steps: false,
            },
            Outgoing::Invoke { op, args } => ClientFrame::Invoke {
                id: self.requests.issue(Purpose::Invoke(op)),
                op,
                args,
            },
            Outgoing::SessionsListPicker { picker, scope } => ClientFrame::SessionsList {
                id: self.requests.issue(Purpose::SessionsList),
                all: scope == "all",
                picker: Some(picker),
                scope: Some(scope),
                query: None,
            },
            Outgoing::SessionsSearch {
                picker,
                scope,
                query,
            } => ClientFrame::SessionsList {
                id: self.requests.issue(Purpose::SessionsList),
                all: scope == "all",
                picker: Some(picker),
                scope: Some(scope),
                query: Some(query),
            },
            Outgoing::SessionsRemove { picker, paths } => ClientFrame::SessionsRemove {
                id: self.requests.issue(Purpose::SessionsRemove),
                picker,
                paths,
            },
            Outgoing::SessionsRename { picker, path, name } => ClientFrame::SessionsRename {
                id: self.requests.issue(Purpose::SessionsRename),
                picker,
                path,
                name,
            },
            Outgoing::History {
                before,
                activity_before,
                limit,
            } => {
                // Cursors the caller left out come from the transcript; the id ties the answer to this window.
                let id = self.requests.issue(Purpose::History);
                let (before, activity_before) =
                    history::prepare(&mut self.transcript, &id, before, activity_before);
                ClientFrame::History {
                    id,
                    before,
                    activity_before,
                    limit,
                }
            }
            Outgoing::AssetRead { asset_id } => {
                // An evicted body that is asked for again is an ordinary request from here on.
                self.transcript.history.evicted.remove(&asset_id);
                ClientFrame::AssetRead {
                    id: self.requests.issue(Purpose::AssetRead(asset_id.clone())),
                    asset_id,
                }
            }
            Outgoing::SettingsList => ClientFrame::SettingsList {
                id: self
                    .requests
                    .issue(Purpose::SettingsList { project: false }),
                scope: None,
            },
            Outgoing::SettingsListAt { scope } => ClientFrame::SettingsList {
                id: self.requests.issue(Purpose::SettingsList {
                    project: scope == "project",
                }),
                scope: Some(scope),
            },
            Outgoing::SettingsSet { key, value } => ClientFrame::SettingsSet {
                id: self.requests.issue(Purpose::SettingsSet),
                key,
                value,
                scope: None,
            },
            Outgoing::SettingsSetAt { key, value, scope } => ClientFrame::SettingsSet {
                id: self.requests.issue(Purpose::SettingsSet),
                key,
                value,
                scope: Some(scope),
            },
            Outgoing::ThemesList => ClientFrame::ThemesList {
                id: self.requests.issue(Purpose::ThemesList),
            },
            Outgoing::ThemeSet { name, preview } => ClientFrame::ThemeSet {
                id: self.requests.issue(Purpose::ThemeSet),
                name,
                preview,
                auto: None,
            },
            Outgoing::ThemeSetPair { name, pair } => ClientFrame::ThemeSet {
                id: self.requests.issue(Purpose::ThemeSet),
                name,
                preview: false,
                auto: Some(pair),
            },
            Outgoing::Open(target) => {
                let Some(target) = target.reference(self.session.cwd()) else {
                    self.notice(NoticeLevel::Warning, "This link cannot be opened");
                    return None;
                };
                ClientFrame::Open {
                    id: self.requests.issue(Purpose::Open),
                    target,
                }
            }
            Outgoing::WidgetClick { key, line } => ClientFrame::WidgetClick { key, line },
            Outgoing::PermissionCycle => ClientFrame::PermissionCycle {
                id: self.requests.issue(Purpose::PermissionCycle),
            },
        };
        Some(Effect::Send(frame))
    }
}

/// The terminal's size for the host (`terminal.size`); none until the client has measured it.
fn terminal_size(store: &Store) -> Option<ClientFrame> {
    (store.app.cols > 0 && store.app.rows > 0).then_some(ClientFrame::TerminalSize {
        columns: store.app.cols,
        rows: store.app.rows,
    })
}

fn command_purpose(body: &CommandBody) -> Purpose {
    match body {
        CommandBody::Abort { run_id } => Purpose::Abort(run_id.clone()),
        CommandBody::SetModel { .. } => Purpose::App("setModel"),
        CommandBody::SetThinking { .. } => Purpose::App("setThinking"),
    }
}

/// Applies one action.
pub fn reduce(store: &mut Store, action: Action) -> Vec<Effect> {
    if store.next_steps.is_some()
        && matches!(
            action,
            Action::Interrupt
                | Action::PasteClipboard(_)
                | Action::OpenExternalEditor
                | Action::Send(Outgoing::Submit { .. })
                | Action::Editor(EditorAction::Paste(_))
        )
    {
        store.next_steps = None;
        store.bump_visual();
    }
    let mut effects = reduce_action(store, action);
    next_steps::invalidate_stale(store);
    extension::after_reduce(store, &mut effects);
    effects
}

fn reduce_action(store: &mut Store, action: Action) -> Vec<Effect> {
    match action {
        Action::Host(frame) => {
            let non_visual = wire::changes_nothing_shown(store, &frame)
                || (matches!(
                    &frame,
                    crate::protocol::HostFrame::UiRequest(req)
                        if matches!(req.request, crate::protocol::UiRequest::SetTitle(_))
                ) && store.session.decode_faults.is_empty());
            let effects = wire::apply(store, frame);
            if !non_visual {
                store.bump_visual();
            }
            effects
        }
        Action::DecodeFailed(error) => {
            store.bump_visual();
            wire::decode_failed(store, &error)
        }
        Action::Connected => {
            store.bump_visual();
            store.session.link = if store.app.demo {
                Link::Demo
            } else {
                Link::Connected
            };
            let mut effects = vec![Effect::Send(ClientFrame::Hello {
                protocol: BRIDGE_PROTOCOL_VERSION,
                client: "octocode-tui".to_string(),
                terminal: store
                    .app
                    .appearance
                    .map(|appearance| crate::protocol::HelloTerminal {
                        appearance,
                        colors: store.app.terminal_colors.wire(),
                    }),
            })];
            if let Some(size) = terminal_size(store) {
                effects.push(Effect::Send(size));
            }
            effects
        }
        Action::Disconnected { reason } => {
            store.notice(
                NoticeLevel::Warning,
                format!("Disconnected from Octocode: {reason}"),
            );
            store.session.link = Link::Disconnected(reason);
            store.session.streaming = false;
            store.status.working = None;
            // A held message or a compaction the host would have settled: nothing settles them now.
            store.status.queue_view = Default::default();
            store.status.compaction = None;
            // No answer comes any more: a dialog the host awaits cannot be answered either.
            store.overlay.close_ui_dialogs();
            store.extension.drop_completions();
            // No answer comes any more.
            store.requests.clear();
            // The host closed its end (it exits, or it gave up on this client): leave, restoring the terminal and
            // printing the transcript, before the host's deadline stops the process (`crates/octocode-tui/WIRE.md` 3.9).
            if store.app.demo {
                Vec::new()
            } else if store.app.pre_session && !store.app.owns_host {
                // The questions are done: the host closes the channel to end the client.
                store.app.quit = true;
                Vec::new()
            } else {
                // A host that ended while the user was still here is a failure, not a plain quit.
                if !store.app.quit {
                    store.app.exit_code = HOST_ENDED_EXIT_CODE;
                    // The launcher that owns the host says why, with the host's exit status.
                    if !store.app.owns_host {
                        store.app.exit_message = Some("host ended".to_string());
                    }
                }
                store.app.quit = true;
                Vec::new()
            }
        }
        Action::Editor(action) => {
            store.bump_visual();
            editor::reduce(store, action)
        }
        Action::NextStep { submit_id, choice } => next_steps::reduce(store, &submit_id, choice),
        Action::Submit(kind) => {
            store.bump_visual();
            submit(store, kind)
        }
        Action::Interrupt => interrupt(store),
        Action::Send(outgoing) => store.send(outgoing).into_iter().collect(),
        Action::Overlay(action) => {
            store.bump_visual();
            overlay::reduce(store, action)
        }
        Action::Extension(action) => {
            store.bump_visual();
            extension::reduce(store, action)
        }
        Action::Queue(action) => {
            store.bump_visual();
            status::reduce(store, action)
        }
        Action::Transcript(action) => {
            store.bump_visual();
            let expands = matches!(
                action,
                transcript::TranscriptAction::ToggleExpandAll
                    | transcript::TranscriptAction::ToggleCell(_)
            );
            let mut effects = transcript::reduce(store, action);
            // An expanded cell with a truncated body asks for the rest.
            if expands {
                effects.extend(history::expansion_requests(store));
            }
            effects
        }
        Action::Notice { level, text } => {
            store.notice(level, text);
            Vec::new()
        }
        Action::FilesIndexed { root, files } => {
            // A walk of a folder the session has left since (a resume changed the cwd while it ran) is dropped: the
            // walk the new cwd started brings the index and ends the build.
            if files_root_is_current(store, &root) {
                store.session.files = Arc::new(files);
                store.session.files_status.built(store.now);
            }
            Vec::new()
        }
        Action::FilesProgress { root, count } => {
            if files_root_is_current(store, &root) {
                store.session.files_status.count = count;
            }
            Vec::new()
        }
        Action::RefreshFiles => {
            // The popup resolves `@` paths against `session.cwd()`, so that is the folder the index covers.
            let cwd = store.session.cwd().to_string();
            if cwd.is_empty() || !crate::files::refresh_due(&store.session.files_status, store.now)
            {
                return Vec::new();
            }
            store.session.files_status.start();
            vec![Effect::IndexFiles {
                root: std::path::PathBuf::from(cwd),
            }]
        }
        Action::Copy(text) => {
            store
                .transcript
                .pending_copies
                .push_back(transcript::PendingCopy::Default);
            vec![Effect::CopyToClipboard(text)]
        }
        Action::PasteClipboard(context) => vec![Effect::PasteClipboard(context)],
        Action::Copied(result) => {
            store.bump_visual();
            let hint = store
                .app
                .mouse_capture
                .then(|| mouse_notice(store, MouseNotice::SelectionHint));
            // A selection copy and ctrl+x confirm with a flash; a typed `/copy` and any other copy with a notice.
            let (flashed, queued_status) = store.transcript.finish_copy(&result, store.now, hint);
            let status = queued_status.or_else(|| store.app.copy_status.take());
            if !flashed {
                match result {
                    Ok(()) => match status {
                        Some(status) => store.notice(NoticeLevel::Info, status),
                        None => store.notice(NoticeLevel::Success, "Copied to the clipboard"),
                    },
                    Err(error) => {
                        store.notice(NoticeLevel::Error, format!("Clipboard failed: {error}"));
                    }
                }
            }
            Vec::new()
        }
        Action::ExternalEditorDone(result) => {
            store.bump_visual();
            // A dialog that asked for `$EDITOR` (ctrl+g in the editor dialog) takes the result.
            if overlay::take_external(store, &result) {
                return Vec::new();
            }
            match result {
                Ok(text) => {
                    let body = text.strip_suffix('\n').unwrap_or(&text);
                    let cleaned = editor::paste::clean_paste(body);
                    if editor::paste::large_marker(1, &cleaned).is_some() {
                        if store.editor.is_empty() {
                            editor::reduce(store, EditorAction::Paste(body.to_string()));
                        } else {
                            store.editor.set_text("");
                            if let Some(marker) = store.editor.pastes.register(&cleaned) {
                                store.editor.buffer.set(marker);
                                store.editor.buffer.set_markers(store.editor.pastes.ids());
                            }
                        }
                    } else {
                        store.editor.set_text(body);
                    }
                }
                Err(error) => store.notice(
                    NoticeLevel::Error,
                    format!("External editor failed: {error}"),
                ),
            }
            Vec::new()
        }
        Action::OpenExternalEditor => vec![Effect::OpenExternalEditor {
            text: store.editor.expanded_text(),
            command: store.session.meta.settings.external_editor.clone(),
        }],
        Action::Suspend => vec![Effect::Suspend],
        Action::Focus(focused) => {
            if store.app.focused != focused {
                store.bump_visual();
            }
            store.app.focused = focused;
            if store.session.link == Link::Connected {
                vec![Effect::Send(ClientFrame::FocusChanged { focused })]
            } else {
                Vec::new()
            }
        }
        Action::TerminalColors(colors) => {
            let moved = colors != store.app.terminal_colors;
            store.app.terminal_colors = colors;
            if moved {
                store.app.colors_rev += 1;
                store.transcript.invalidate_layout();
                store.bump_visual();
            }
            let next = colors.detected();
            let Some(known) = store.app.appearance else {
                // The startup answer: `hello` says it, `unknown` when the terminal did not answer.
                store.app.appearance = Some(next.into());
                return Vec::new();
            };
            let last = match known {
                crate::protocol::ProbedAppearance::Dark => Some(Appearance::Dark),
                crate::protocol::ProbedAppearance::Light => Some(Appearance::Light),
                crate::protocol::ProbedAppearance::Unknown => None,
            };
            // A changed appearance is reported; so are changed colours under the same one (`terminal.appearance`
            // carries both). An unanswered probe changes nothing.
            let report = next
                .filter(|next| Some(*next) != last)
                .or_else(|| last.filter(|_| moved && colors.wire().is_some()));
            let Some(appearance) = report else {
                return Vec::new();
            };
            store.app.appearance = Some(Some(appearance).into());
            if store.session.link == Link::Connected {
                vec![Effect::Send(ClientFrame::TerminalAppearance {
                    appearance,
                    colors: colors.wire(),
                })]
            } else {
                Vec::new()
            }
        }
        Action::TerminalGone => {
            store.app.exit_code = 129;
            store.app.quit = true;
            Vec::new()
        }
        Action::Signal(code) => {
            store.app.exit_code = code;
            store.app.quit = true;
            Vec::new()
        }
        Action::KeypressActivity => {
            let due = store.app.keypress_sent.is_none_or(|last| {
                store.now.saturating_duration_since(last) >= KEYPRESS_ACTIVITY_EVERY
            });
            if store.session.link != Link::Connected || !due {
                return Vec::new();
            }
            store.app.keypress_sent = Some(store.now);
            vec![Effect::Send(ClientFrame::KeypressActivity)]
        }
        Action::Resize { cols, rows } => {
            let changed = (store.app.cols, store.app.rows) != (cols, rows);
            store.app.cols = cols;
            store.app.rows = rows;
            if changed {
                store.bump_visual();
            }
            match terminal_size(store) {
                Some(size) if changed && store.session.link == Link::Connected => {
                    vec![Effect::Send(size)]
                }
                _ => Vec::new(),
            }
        }
        Action::SetMouseCapture(on) => {
            store.bump_visual();
            if on && store.app.inline {
                store.app.mouse_capture = false;
                store.transcript.push_notice(
                    NoticeLevel::Info,
                    "Mouse capture requires fullscreen mode".to_string(),
                );
                return Vec::new();
            }
            store.app.mouse_capture = on;
            let message = mouse_notice(
                store,
                if on {
                    MouseNotice::On
                } else {
                    MouseNotice::Off
                },
            );
            let now = store.now;
            store
                .transcript
                .flash(message, std::time::Duration::from_millis(4_000), now);
            vec![Effect::SetMouseCapture(on)]
        }
        Action::Quit => {
            store.app.quit = true;
            Vec::new()
        }
    }
}

/// A notice about the mouse: capture turned on or off, and the hint after a first selection copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MouseNotice {
    On,
    Off,
    SelectionHint,
}

/// The host's wording of `notice` (`host.settings.interaction.mouseNotices`, from `mouseCaptureMessage` and
/// `terminalSelectionHint`, which know the terminal program and its selection modifier). A client the host sent no
/// settings (the demo) words it without the terminal program.
fn mouse_notice(store: &Store, notice: MouseNotice) -> String {
    let notices = &store.session.meta.settings.interaction.mouse_notices;
    let worded = match notice {
        MouseNotice::On => &notices.on,
        MouseNotice::Off => &notices.off,
        MouseNotice::SelectionHint => &notices.selection_hint,
    };
    if !worded.is_empty() {
        return worded.clone();
    }
    let keys = store.keymap.keys(crate::keymap::cmd::TOGGLE_MOUSE);
    let key = keys.first().map(String::as_str);
    let platform = store.session.meta.platform.as_deref();
    match notice {
        MouseNotice::SelectionHint => {
            crate::store::copy_text::terminal_selection_hint(key, platform, None)
        }
        on_off => crate::store::copy_text::mouse_capture_message(
            on_off == MouseNotice::On,
            key,
            platform,
            None,
        ),
    }
}

/// The least time between two `keypress-activity` frames.
/// The exit code after the host closed its channel while the user was still here. The host (`HOST_ENDED_EXIT_CODE` in
/// `packages/coding-agent/src/modes/rust-tui/index.ts`) tells it from a client crash, and starts nothing after it.
pub const HOST_ENDED_EXIT_CODE: i32 = 69;

pub const KEYPRESS_ACTIVITY_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Sends the editor's text as `submit` (WIRE.md 5.1): the host runs the editor's submit order (`!`/`!!` shell lines, the
/// slash table, held input during compaction, steering or a follow-up while a run streams, a prompt otherwise). The
/// editor clears at once; a refusal puts the text back. Enter on an empty editor sends the messages a session switch
/// carried, when there are any.
fn submit(store: &mut Store, kind: SubmitKind) -> Vec<Effect> {
    let Some(text) = store.editor.take_submission() else {
        if store.status.queue_view.enter_sends() {
            return send_submit(store, String::new(), kind, None);
        }
        return Vec::new();
    };
    if let Some(overlay_kind) = overlay::local_slash_overlay(store, &text) {
        return overlay::reduce(store, OverlayAction::Open(overlay_kind));
    }
    let draft = Draft { text: text.clone() };
    send_submit(store, text, kind, Some(draft))
}

/// One `submit` frame; `draft` carries the editor text to restore on refusal.
fn send_submit(
    store: &mut Store,
    text: String,
    kind: SubmitKind,
    draft: Option<Draft>,
) -> Vec<Effect> {
    let id = store.requests.issue(Purpose::Submit {
        label: submit_label(&text),
        draft,
    });
    let next_steps = next_steps::begin(store, &id, &text, kind);
    vec![Effect::Send(ClientFrame::Submit {
        id,
        next_steps,
        text,
        intent: kind.intent(),
    })]
}

/// Puts a refused line back: whole, with its paste markers and undo history, when the editor is still empty; before
/// what was typed meanwhile otherwise.
pub fn restore_draft(store: &mut Store, draft: Draft) {
    if store.editor.is_empty() {
        editor::reduce(store, EditorAction::RestoreSubmitted(draft.text));
    } else {
        editor::reduce(store, EditorAction::PrependText(draft.text));
    }
}

/// How a copy of the last reply confirms itself (`handleCopyCommand`): a typed `/copy` with a status line, ctrl+x (and
/// the menu) with a `Copied …` flash.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyConfirm {
    Status,
    Flash,
}

/// `handleCopyCommand`'s answer when there is nothing to copy.
const NOTHING_TO_COPY: &str = "No agent messages to copy yet.";

/// The `copy` outcome: the last assistant reply's text, once its full text has arrived (`asset.read`).
pub fn copy_last_reply(store: &mut Store, confirm: CopyConfirm) -> Vec<Effect> {
    let reply = store
        .transcript
        .visible()
        .filter_map(Cell::message)
        .filter(|message| message.role == "assistant")
        .last()
        .cloned();
    let Some(reply) = reply else {
        store.app.copy_pending = None;
        store.notice(NoticeLevel::Warning, NOTHING_TO_COPY);
        return Vec::new();
    };
    // A message-level `full` is resolved into the cell until then its blocks are previews.
    let mut missing = reply.full.as_ref().map(|asset| asset.id.clone());
    let mut parts = Vec::new();
    for block in reply.content.iter().flatten() {
        if let crate::protocol::ContentBlock::Text(text) = block {
            match &text.full {
                Some(asset) => match store.transcript.assets.get(&asset.id) {
                    Some(payload) if payload.encoding == "utf8" => {
                        parts.push(payload.data.to_string());
                    }
                    _ if store.transcript.history.unavailable.contains(&asset.id) => {
                        parts.push(text.text.clone());
                    }
                    _ => missing = missing.or_else(|| Some(asset.id.clone())),
                },
                None => parts.push(text.text.clone()),
            }
        }
    }
    let unavailable = missing
        .as_ref()
        .is_some_and(|asset| store.transcript.history.unavailable.contains(asset));
    if let Some(asset_id) = missing.filter(|_| !unavailable) {
        store.app.copy_pending = Some(confirm);
        if store.transcript.history.requested.contains(&asset_id) {
            return Vec::new();
        }
        store.transcript.history.requested.insert(asset_id.clone());
        return store
            .send(Outgoing::AssetRead { asset_id })
            .into_iter()
            .collect();
    }
    store.app.copy_pending = None;
    let text = parts.join("\n");
    if text.trim().is_empty() {
        store.notice(NoticeLevel::Warning, NOTHING_TO_COPY);
        return Vec::new();
    }
    let amount = crate::store::copy_text::copied_amount(&text);
    match confirm {
        CopyConfirm::Flash => store
            .transcript
            .pending_copies
            .push_back(transcript::PendingCopy::Flash(amount)),
        CopyConfirm::Status => {
            let sep = crate::theme::glyphs::set().sep;
            store
                .transcript
                .pending_copies
                .push_back(transcript::PendingCopy::Notice(format!(
                    "Copied last agent message to clipboard{sep}{amount}"
                )));
        }
    }
    vec![Effect::CopyToClipboard(text)]
}

/// Stops what runs: the run (contract `abort` with its run id), else compaction, else a retry wait, else a run that has
/// no id yet because its prompt still prepares (the compaction check, `before_agent_start`: `run.started` comes at the
/// agent's start), which the session's own Stop ends (`stopActiveWork`).
fn interrupt(store: &mut Store) -> Vec<Effect> {
    if let Some(run_id) = store.session.run_id.clone() {
        // Key repeats can arrive before the host acknowledges the first stop.
        if store
            .requests
            .pending
            .values()
            .any(|request| matches!(request, Purpose::Abort(id) if id == &run_id))
        {
            return Vec::new();
        }
        return store
            .send(Outgoing::App(CommandBody::Abort { run_id }))
            .into_iter()
            .collect();
    }
    let preparing = matches!(
        store.session.phase,
        Some(crate::protocol::Phase::Working(_) | crate::protocol::Phase::Blocked(_))
    );
    let outgoing = match store.session.status {
        SessionStatus::Compacting => Outgoing::Invoke {
            op: InvokeOp::AbortCompaction,
            args: Vec::new(),
        },
        SessionStatus::Retrying => Outgoing::Rpc(RpcCommand::AbortRetry),
        _ if preparing => Outgoing::Invoke {
            op: InvokeOp::StopActiveWork,
            args: Vec::new(),
        },
        _ => return Vec::new(),
    };
    store.send(outgoing).into_iter().collect()
}

#[cfg(test)]
mod tests;
