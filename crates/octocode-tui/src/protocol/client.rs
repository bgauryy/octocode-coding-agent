//! Client -> host frames (`WIRE.md`, "Client to host").
//!
//! The host validates everything: `app` commands with
//! `ApplicationCommandSchema`, `rpc` commands with `validateRpcCommand`, `invoke` against an allowlist.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::application::{ApplicationCommand, Reply, ThinkingLevel};
use super::host::ThemePair;

/// Bridge protocol version this client speaks (`hello.protocol`, `host.meta.protocol`).
pub const BRIDGE_PROTOCOL_VERSION: u32 = 2;

/// Every client -> host frame. One JSON object per line. `Deserialize` is for the fixture round trip (`crates/octocode-tui/WIRE.md` 6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ClientFrame {
    /// First frame on a connection; the host answers with `host.meta`, `host.commands`, then the
    /// application snapshot; `host.footer` follows the connection and `host.queue` the snapshot (WIRE.md 3).
    #[serde(rename = "hello")]
    Hello {
        protocol: u32,
        client: String,
        /// What the client's OSC 11 probe found.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        terminal: Option<HelloTerminal>,
    },
    /// An application command for `ApplicationPort.execute`; answered by `response{id, data: ApplicationReceipt}`.
    #[serde(rename = "app")]
    App {
        id: String,
        command: ApplicationCommand,
    },
    /// An RPC-mode command for `handleCommand`; answered by `response{id, data: RpcResponse.data}`.
    #[serde(rename = "rpc")]
    Rpc { id: String, command: RpcCommand },
    /// The answer to a `ui.request` dialog; no response frame.
    #[serde(rename = "ui.response")]
    UiResponse { response: UiResponse },
    /// A session operation from the allowlist (`ApplicationPort.invoke`); answered by `response{id, data}`.
    #[serde(rename = "invoke")]
    Invoke {
        id: String,
        op: InvokeOp,
        args: Vec<Value>,
    },
    /// Saved sessions for the resume picker; answered by `response{id, data: {sessions}}`.
    #[serde(rename = "sessions.list")]
    SessionsList {
        id: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        all: bool,
        /// An open `pickSession` request id: the rows come from that picker.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        picker: Option<String>,
        /// `current` | `all`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
        /// With `picker`: the picker's search text; rows whose messages match it carry
        /// `extras[id].matched_transcript`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
    },
    /// Older transcript items (`ApplicationPort.history`); answered by `response{id, data: ApplicationHistory}`.
    #[serde(rename = "history")]
    History {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        before: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        activity_before: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    /// The whole text behind a preview (`ApplicationPort.readAsset`); answered by `response{id, data: AssetPayload}`.
    #[serde(rename = "asset.read")]
    AssetRead { id: String, asset_id: String },
    /// The display settings rows for `/settings`, as `scope` (`global` | `project`) holds them (the user's without
    /// one); answered by `response{id, data: {settings}}`.
    #[serde(rename = "settings.list")]
    SettingsList {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
    },
    /// Change one setting; the host validates, saves, and resends `host.meta`.
    #[serde(rename = "settings.set")]
    SettingsSet {
        id: String,
        key: String,
        value: Value,
        /// `global` | `project`: the settings file written (the user's without one).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
    },
    /// The themes for the theme picker; answered by `response{id, data: {current, themes}}`.
    #[serde(rename = "themes.list")]
    ThemesList { id: String },
    /// Switch theme (`preview: true` does not save); the host resends `host.meta` with the new theme.
    #[serde(rename = "theme.set")]
    ThemeSet {
        id: String,
        name: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        preview: bool,
        /// Save this light/dark pair as the theme setting; `name` is then the pair's theme for the terminal's
        /// appearance.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auto: Option<ThemePair>,
    },
    /// The client lost track of the stream (undecodable frame, delta mismatch): reconnect and send a snapshot.
    #[serde(rename = "resync")]
    Resync { reason: String },
    /// A typed line (a prompt, a `/` or `!` command): the host runs the editor's submit order (WIRE.md 5.1).
    /// Answered by `response{id, data: SubmitOutcome}`.
    #[serde(rename = "submit")]
    Submit {
        id: String,
        text: String,
        intent: SubmitIntent,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        next_steps: bool,
    },
    /// The person started answering `ui.request` dialog `id`: the host holds its countdown. No response.
    #[serde(rename = "ui.hold")]
    UiHold { id: String },
    /// Remove sessions picked in the open `pickSession` request `picker`, after the client's own confirmation.
    /// Answered by `response{id, data: SessionRemoval}`.
    #[serde(rename = "sessions.remove")]
    SessionsRemove {
        id: String,
        picker: String,
        paths: Vec<String>,
    },
    /// Name one session the open `pickSession` request `picker` listed. Answered by `response{id, data: SessionInfo}`
    /// (the renamed row).
    #[serde(rename = "sessions.rename")]
    SessionsRename {
        id: String,
        picker: String,
        path: String,
        name: String,
    },
    /// Open a link or file the host sent. Answered by `response{id, data: OpenResult}`.
    #[serde(rename = "open")]
    Open { id: String, target: String },
    /// Shift+Tab: step the permission mode. Answered by `response{id, data: {changed}}`.
    #[serde(rename = "permission.cycle")]
    PermissionCycle { id: String },
    /// Terminal focus changed No response.
    #[serde(rename = "focus")]
    FocusChanged { focused: bool },
    /// Keys arrived; sent at most once per second while they do. No response.
    #[serde(rename = "keypress-activity")]
    KeypressActivity,
    /// A re-probe on focus-in found another terminal appearance or other colours. No response.
    #[serde(rename = "terminal.appearance")]
    TerminalAppearance {
        appearance: Appearance,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        colors: Option<TerminalColorsWire>,
    },
    /// One key for open panel `id`, as the terminal's byte sequence. No response.
    #[serde(rename = "panel.key")]
    PanelKey { id: String, data: String },
    /// The cells panel `id`'s body has; the host answers with `panel.lines`. No response.
    #[serde(rename = "panel.size")]
    PanelSize { id: String, width: u16, height: u16 },
    /// The terminal's size in cells, after `hello` and on every change; the host renders component widgets at it. No
    /// response.
    #[serde(rename = "terminal.size")]
    TerminalSize { columns: u16, rows: u16 },
    /// A left click on line `line` (0-based, in the lines the host sent) of component widget `key`; the host hands it to
    /// the component. No response.
    #[serde(rename = "widget.click")]
    WidgetClick { key: String, line: usize },
    /// A key press while `input.watch` is on. No response.
    #[serde(rename = "input.key")]
    InputKey { data: String },
    /// The prompt after a change, while `editor.watch.change` is on; `cursor` is a UTF-16 index. No response.
    #[serde(rename = "editor.change")]
    EditorChange { text: String, cursor: u32 },
    /// Tab in the prompt, while `editor.watch.complete` is on; the host answers with `editor.completions{id}`.
    #[serde(rename = "editor.complete")]
    EditorComplete {
        id: String,
        text: String,
        cursor: u32,
    },
}

impl ClientFrame {
    /// Whether this frame requests a host service (and therefore wakes a lazily-started Node host) rather than
    /// reporting passive terminal/UI state that `hello` and `terminal.size` already carry on connect.
    pub const fn requires_host(&self) -> bool {
        !matches!(
            self,
            Self::Hello { .. }
                | Self::FocusChanged { .. }
                | Self::KeypressActivity
                | Self::TerminalAppearance { .. }
                | Self::TerminalSize { .. }
                | Self::PanelSize { .. }
                | Self::EditorChange { .. }
        )
    }
}

/// `hello.terminal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelloTerminal {
    pub appearance: ProbedAppearance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colors: Option<TerminalColorsWire>,
}

/// `TerminalColorsSchema`: the terminal's own colours as its probes read them (`#rrggbb`): the default foreground and
/// background (OSC 10/11) and, when all sixteen answered, the palette (OSC 4). The host builds the system theme from
/// them.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TerminalColorsWire {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    /// All sixteen, or none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub palette: Option<Vec<String>>,
}

/// `AppearanceSchema`: a terminal background the OSC 11 probe read (`terminal.appearance`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    Dark,
    Light,
}

/// `hello.terminal.appearance`: what the startup probe found; `unknown` when it timed out. Only `hello` can say
/// `unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProbedAppearance {
    Dark,
    Light,
    Unknown,
}

impl From<Option<Appearance>> for ProbedAppearance {
    fn from(appearance: Option<Appearance>) -> Self {
        match appearance {
            Some(Appearance::Dark) => Self::Dark,
            Some(Appearance::Light) => Self::Light,
            None => Self::Unknown,
        }
    }
}

/// `submit.intent`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SubmitIntent {
    #[serde(rename = "send")]
    Send,
    #[serde(rename = "followUp")]
    FollowUp,
}

/// What a click opens, before it becomes the `target` URL of an `open` frame.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum OpenTarget {
    /// An `http(s)`, `mailto` or `file` URL.
    Url { url: String },
    /// A workspace path (relative to the session cwd, or absolute), optionally at a line.
    Path { path: String, line: Option<u32> },
}

impl OpenTarget {
    /// The `open` frame's `target`: the URL itself, or `file:///abs/path#L<line>` (a relative path joins `cwd`).
    pub fn reference(&self, cwd: &str) -> Option<String> {
        match self {
            Self::Url { url } => Some(url.clone()),
            Self::Path { path, line } => {
                let path = std::path::Path::new(path);
                let absolute = if path.is_absolute() {
                    path.to_path_buf()
                } else {
                    std::path::Path::new(cwd).join(path)
                };
                let mut url = url::Url::from_file_path(absolute).ok()?;
                if let Some(line) = line {
                    url.set_fragment(Some(&format!("L{line}")));
                }
                Some(url.to_string())
            }
        }
    }
}

impl ClientFrame {
    /// The request id, for frames that get a `response`.
    pub fn request_id(&self) -> Option<&str> {
        match self {
            Self::App { id, .. }
            | Self::Rpc { id, .. }
            | Self::Invoke { id, .. }
            | Self::SessionsList { id, .. }
            | Self::History { id, .. }
            | Self::AssetRead { id, .. }
            | Self::SettingsList { id, .. }
            | Self::SettingsSet { id, .. }
            | Self::ThemesList { id }
            | Self::ThemeSet { id, .. }
            | Self::Submit { id, .. }
            | Self::SessionsRemove { id, .. }
            | Self::SessionsRename { id, .. }
            | Self::Open { id, .. }
            | Self::PermissionCycle { id } => Some(id),
            Self::Hello { .. }
            | Self::UiResponse { .. }
            | Self::Resync { .. }
            | Self::UiHold { .. }
            | Self::FocusChanged { .. }
            | Self::KeypressActivity
            | Self::TerminalAppearance { .. }
            | Self::PanelKey { .. }
            | Self::PanelSize { .. }
            | Self::TerminalSize { .. }
            | Self::WidgetClick { .. }
            | Self::InputKey { .. }
            | Self::EditorChange { .. }
            | Self::EditorComplete { .. } => None,
        }
    }
}

/// `RpcExtensionUIResponse` (`modes/rpc/rpc-types.ts`), sent verbatim inside `ui.response`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiResponse {
    #[serde(rename = "type")]
    pub kind: UiResponseKind,
    pub id: String,
    #[serde(flatten)]
    pub answer: UiAnswer,
    /// A `page` answer: the row key pressed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// A `pickSession` answer: the session action label chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// A `terminal_diagnostics` answer: sanitized self-check diagnostic lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lines: Option<Vec<String>>,
}

/// Always `extension_ui_response`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UiResponseKind {
    #[serde(rename = "extension_ui_response")]
    ExtensionUiResponse,
}

impl UiResponse {
    pub fn new(id: impl Into<String>, answer: UiAnswer) -> Self {
        Self {
            kind: UiResponseKind::ExtensionUiResponse,
            id: id.into(),
            answer,
            key: None,
            action: None,
            lines: None,
        }
    }

    /// A `terminal_diagnostics` answer carrying sanitized diagnostic lines.
    pub fn lines(id: impl Into<String>, lines: Vec<String>) -> Self {
        Self {
            lines: Some(lines),
            ..Self::new(id, UiAnswer::Value(String::new()))
        }
    }
}

/// The answer field of an `extension_ui_response`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum UiAnswer {
    /// `select` (one of `options`, verbatim), `input` and `editor`.
    #[serde(rename = "value")]
    Value(String),
    /// `confirm`.
    #[serde(rename = "confirmed")]
    Confirmed(bool),
    /// `ask`: one reply per question.
    #[serde(rename = "replies")]
    Replies(Vec<Reply>),
    /// Any dialog closed without an answer; always `true`.
    #[serde(rename = "cancelled")]
    Cancelled(bool),
}

/// `invoke.op`: the session operations the bridge allows (`APPLICATION_OPERATIONS` subset, JSON-safe).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InvokeOp {
    NavigateTree,
    AbortCompaction,
    StopActiveWork,
    HoldQueuedInput,
    ReleaseQueuedInput,
    /// `[id, "steer" | "followUp"]`: move a queued message to the other kind.
    SetQueuedInputMode,
    /// `[]` or `["forward" | "backward"]`: the next or previous model.
    CycleModel,
    /// `[entryId, label | null]`: set or clear a tree entry's label.
    SetEntryLabel,
}

/// `queue` direction for `move_queued`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueDirection {
    Up,
    Down,
}

/// The RPC commands the bridge runs for the client (`TERMINAL_RPC_COMMANDS`, WIRE.md 5.2); it refuses every other
/// `RpcCommand` type. Typed input (a prompt, steering, a follow-up) goes through `submit`, never through here. The
/// frame's `id` is the command's id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RpcCommand {
    ClearQueue,
    RemoveQueued {
        queue_id: String,
    },
    MoveQueued {
        queue_id: String,
        direction: QueueDirection,
    },
    SetThinkingLevel {
        level: ThinkingLevel,
    },
    CycleThinkingLevel,
    GetAvailableThinkingLevels,
    AbortRetry,
    AbortBash,
    Fork {
        entry_id: String,
    },
    GetForkMessages,
    GetTree,
}

impl RpcCommand {
    /// The RPC `type` string, for labels and response routing.
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::ClearQueue => "clear_queue",
            Self::RemoveQueued { .. } => "remove_queued",
            Self::MoveQueued { .. } => "move_queued",
            Self::SetThinkingLevel { .. } => "set_thinking_level",
            Self::CycleThinkingLevel => "cycle_thinking_level",
            Self::GetAvailableThinkingLevels => "get_available_thinking_levels",
            Self::AbortRetry => "abort_retry",
            Self::AbortBash => "abort_bash",
            Self::Fork { .. } => "fork",
            Self::GetForkMessages => "get_fork_messages",
            Self::GetTree => "get_tree",
        }
    }
}
