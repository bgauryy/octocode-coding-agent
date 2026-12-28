//! `Action`: every input to `reduce` — host frames, user intents from the layer stack, and effect results.
//!
//! Slice-specific actions live with their slice (`EditorAction` in `editor.rs`, `OverlayAction` in `overlay.rs`,
//! `TranscriptAction` in `transcript.rs`).

use serde_json::Value;

use crate::protocol::{
    CommandBody, DecodeError, HostFrame, InvokeOp, OpenTarget, RpcCommand, SubmitIntent,
};

use super::editor::EditorAction;
use super::overlay::OverlayAction;
use super::status::QueueAction;
use super::transcript::{NoticeLevel, TranscriptAction};

/// How a submitted line is queued while a run is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SubmitKind {
    /// Prompt when idle, steer while a run is active (Enter).
    #[default]
    Default,
    /// Queue as a follow-up for after the run (Alt+Enter while running).
    FollowUp,
}

impl SubmitKind {
    /// The `submit.intent` this kind sends (WIRE.md 5.1).
    pub const fn intent(self) -> SubmitIntent {
        match self {
            Self::Default => SubmitIntent::Send,
            Self::FollowUp => SubmitIntent::FollowUp,
        }
    }
}

/// A request to the host that a layer or the reducer wants sent. The reducer assigns the id.
#[derive(Debug, Clone, PartialEq)]
pub enum Outgoing {
    /// `abort`, `setModel` or `setThinking`: the only application commands the bridge accepts (WIRE.md 5).
    App(CommandBody),
    Rpc(RpcCommand),
    /// A line for the host's submit order (a `/` command a key or picker asks for, WIRE.md 5.1). The editor's own
    /// Enter goes through `Action::Submit`, which also puts a refused line back.
    Submit {
        text: String,
        intent: SubmitIntent,
    },
    Invoke {
        op: InvokeOp,
        args: Vec<Value>,
    },
    /// The rows of an open `pickSession` request (`sessions.list{picker, scope}`).
    SessionsListPicker {
        picker: String,
        /// `current` | `all`.
        scope: String,
    },
    /// The rows of an open picker that match `query`, its messages searched too (`sessions.list{picker, scope, query}`).
    SessionsSearch {
        picker: String,
        scope: String,
        query: String,
    },
    /// Remove sessions after the picker's own confirmation (`sessions.remove`).
    SessionsRemove {
        picker: String,
        paths: Vec<String>,
    },
    /// Name one session the open picker listed (`sessions.rename`); the renamed row replaces the listed one.
    SessionsRename {
        picker: String,
        path: String,
        name: String,
    },
    History {
        before: Option<String>,
        activity_before: Option<String>,
        limit: Option<u32>,
    },
    AssetRead {
        asset_id: String,
    },
    SettingsList,
    /// The settings rows as `scope` (`global` | `project`) holds them.
    SettingsListAt {
        scope: String,
    },
    SettingsSet {
        key: String,
        value: Value,
    },
    /// Write `key` in the `scope` (`global` | `project`) settings file.
    SettingsSetAt {
        key: String,
        value: Value,
        scope: String,
    },
    ThemesList,
    ThemeSet {
        name: String,
        preview: bool,
    },
    /// Save a light/dark pair as the theme setting; `name` is its theme for the terminal's appearance now.
    ThemeSetPair {
        name: String,
        pair: crate::protocol::ThemePair,
    },
    /// A clicked link or path; the host opens it (`open`).
    Open(OpenTarget),
    /// A click on line `line` of the component widget `key` (`widget.click`).
    WidgetClick {
        key: String,
        line: usize,
    },
    /// Shift+Tab: step the permission mode (`permission.cycle`); the chip arrives in the next `host.footer`.
    PermissionCycle,
}

impl Outgoing {
    /// A `/` command line for the host's slash table (`submit{intent: "send"}`).
    pub fn command(line: impl Into<String>) -> Self {
        Self::Submit {
            text: line.into(),
            intent: SubmitIntent::Send,
        }
    }
}

/// The text around the cursor when ctrl+v was pressed: a file list from the clipboard is spaced from a word on either
/// side and, in a `!` draft (`shell`), quoted on one line; `takes_images` gates vision attachments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasteContext {
    pub shell: bool,
    pub before: Option<char>,
    pub after: Option<char>,
    pub takes_images: bool,
}

/// Every input to `reduce`.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// One decoded host frame.
    Host(HostFrame),
    /// A host line that did not decode: shown as a notice, followed by a resync request.
    DecodeFailed(DecodeError),
    /// The transport connected; the reducer answers with `hello`.
    Connected,
    /// The transport closed.
    Disconnected { reason: String },
    /// Editor input (typing, movement, history, paste).
    Editor(EditorAction),
    /// Change or dismiss the current preview, or accept its prompt into the editor.
    NextStep {
        submit_id: String,
        choice: super::next_steps::Choice,
    },
    /// Submit the editor's text.
    Submit(SubmitKind),
    /// Esc / Ctrl+C while work runs: stop the run (or compaction, retry, bash).
    Interrupt,
    /// Send a request to the host.
    Send(Outgoing),
    /// Open, close or answer a dialog or picker.
    Overlay(OverlayAction),
    /// Panels, raw keys and completion for the host's features.
    Extension(super::ExtensionAction),
    /// Transcript presentation (expand, collapse, clear view).
    Transcript(TranscriptAction),
    /// A local notice in the transcript.
    Notice { level: NoticeLevel, text: String },
    /// The workspace file index of `root` finished (`Effect::IndexFiles`).
    FilesIndexed {
        root: std::path::PathBuf,
        files: Vec<String>,
    },
    /// The build for `root` counted `count` entries so far (`Effect::IndexFiles`).
    FilesProgress {
        root: std::path::PathBuf,
        count: usize,
    },
    /// The `@` popup asks for a fresh index of the session's folder: it starts when the index is stale (or, with
    /// `miss`, when a query matched nothing and the index is older than the miss cadence) and no build runs.
    RefreshFiles,
    /// Copy text to the clipboard.
    Copy(String),
    /// The clipboard effect finished.
    Copied(Result<(), String>),
    /// Ctrl+V: read the clipboard (files, an image or text) off the event loop; the result comes back as editor
    /// actions or an error notice.
    PasteClipboard(PasteContext),
    /// `$EDITOR` returned (the new text) or failed.
    ExternalEditorDone(Result<String, String>),
    /// Open `$EDITOR` on the editor's text.
    OpenExternalEditor,
    /// Suspend the process (Ctrl+Z).
    Suspend,
    /// Terminal focus changed.
    Focus(bool),
    /// Terminal resized.
    Resize { cols: u16, rows: u16 },
    /// Turn mouse capture on or off.
    SetMouseCapture(bool),
    /// Exit the client.
    Quit,
    /// Queue intents of the editor (open the queue list, restore the last queued message).
    Queue(QueueAction),
    /// Keys arrived in this batch: tells the host the user is present (`keypress-activity`, at most once a second).
    KeypressActivity,
    /// The terminal answered the colour queries (startup, or a re-probe on focus-in): the theme follows them, and
    /// the host hears of a changed appearance, or of changed colours under the same one (`terminal.appearance`).
    TerminalColors(crate::theme::TerminalColors),
    /// The terminal is gone (its input closed): quit with exit code 129 (as a hangup).
    TerminalGone,
    /// SIGTERM, SIGHUP or SIGINT arrived: quit with this exit code (128 plus the signal).
    Signal(i32),
}
