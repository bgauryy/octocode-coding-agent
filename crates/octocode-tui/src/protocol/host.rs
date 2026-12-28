//! Host -> client frames: the application frames plus the bridge frames specified in
//! `crates/octocode-tui/WIRE.md`. Keep these types and WIRE.md in step: WIRE.md is what the TypeScript bridge
//! implements.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::application::{
    Activity, EventFrame, Question, ResumedFrame, ResyncFrame, SnapshotFrame, ThinkingLevel,
};

// ---------------------------------------------------------------------------------------------------------------
// host.meta
// ---------------------------------------------------------------------------------------------------------------

/// `host.meta`: who the host is and the settings the client draws with. Resent whenever any field changes; the
/// client replaces its copy wholesale.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostMeta {
    /// Bridge protocol version (`WIRE.md`).
    #[serde(default)]
    pub protocol: u32,
    /// A bound terminal may ask for optional next messages on plain sends.
    #[serde(default)]
    pub next_steps: bool,
    /// Octocode version (`VERSION` from `config.ts`).
    pub version: String,
    pub cwd: String,
    pub home: Option<String>,
    pub session_id: Option<String>,
    pub session_name: Option<String>,
    pub session_file: Option<String>,
    pub theme: Option<HostTheme>,
    #[serde(default)]
    pub settings: HostSettings,
    pub startup: Option<StartupInfo>,
    /// The warnings registry as the host keeps it (`WarningEntry`, `packages/contracts/src/warnings.ts`); the startup
    /// summary reads it, and a change arrives as a new `host.meta`.
    #[serde(default)]
    pub warnings: Vec<WarningEntry>,
    /// Resolved keymap: action id -> key ids (`KeybindingsManager.getResolvedBindings()`, arrays normalized).
    #[serde(default)]
    pub keybindings: BTreeMap<String, Vec<String>>,
    /// `process.platform` of the host (`darwin`, `linux`, `win32`), for key display.
    pub platform: Option<String>,
    /// What the host detected about the terminal (the TS detection rules stay the policy).
    #[serde(default)]
    pub terminal: HostTerminal,
}

/// `host.meta.theme`: the resolved theme JSON (the same object a theme file holds, `vars` included).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostTheme {
    pub name: String,
    /// `dark` | `light`.
    pub appearance: Option<String>,
    /// Every token resolved by the host to `#rrggbb`, `vars` included (WIRE.md 4.2).
    /// A `dim` token holds its colour before it is made faint; a `defaults` token holds the terminal colour the host
    /// assumed.
    pub colors: BTreeMap<String, String>,
    /// Foreground tokens drawn faint (SGR 2) over their colour (the generated `system` theme).
    pub dim: Vec<String>,
    /// Tokens that follow the terminal's own foreground or background (a theme value of `""`).
    pub defaults: Vec<String>,
    /// Tokens whose theme value is a palette index (0-255): drawn as that index, so the terminal's own palette picks
    /// the colour, and never blended. `colors` holds the index's xterm colour for them.
    pub indexed: BTreeMap<String, u8>,
    /// What the host knows of the terminal's appearance (its report or `COLORFGBG`).
    pub terminal: Option<HostThemeTerminal>,
}

/// `host.meta.theme.terminal`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct HostThemeTerminal {
    /// `dark` | `light`.
    pub appearance: Option<String>,
}

impl HostTheme {
    /// The theme as the JSON `Theme::from_json` loads: the resolved `colors` with each `defaults` token as `""` (the
    /// terminal's own colour), the `dim` list, the appearance and the terminal's report.
    pub fn theme_json(&self) -> Value {
        let colors: serde_json::Map<String, Value> = self
            .colors
            .iter()
            .map(|(token, color)| {
                let value = if self.defaults.iter().any(|name| name == token) {
                    Value::String(String::new())
                } else if let Some(index) = self.indexed.get(token) {
                    Value::from(*index)
                } else {
                    Value::String(color.clone())
                };
                (token.clone(), value)
            })
            .collect();
        let mut theme = serde_json::Map::new();
        theme.insert("name".to_string(), Value::String(self.name.clone()));
        if let Some(appearance) = &self.appearance {
            theme.insert("appearance".to_string(), Value::String(appearance.clone()));
        }
        theme.insert("colors".to_string(), Value::Object(colors));
        if !self.dim.is_empty() {
            theme.insert(
                "dim".to_string(),
                Value::Array(self.dim.iter().cloned().map(Value::String).collect()),
            );
        }
        if let Some(appearance) = self
            .terminal
            .as_ref()
            .and_then(|terminal| terminal.appearance.clone())
        {
            let mut terminal = serde_json::Map::new();
            terminal.insert("appearance".to_string(), Value::String(appearance));
            theme.insert("terminal".to_string(), Value::Object(terminal));
        }
        Value::Object(theme)
    }
}

/// `host.meta.settings`: every display setting the client needs. Defaults equal the TypeScript defaults
/// (`core/settings-defaults.ts`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostSettings {
    /// `isReduceMotionActive()`.
    pub reduced_motion: bool,
    /// `isScreenReaderActive()`.
    pub screen_reader: bool,
    pub show_terminal_progress: bool,
    /// `false` | `true` | `"header"`.
    pub quiet_startup: Value,
    pub hide_thinking_block: bool,
    pub show_images: bool,
    /// `terminal.imageWidthCells`: the preferred inline image width.
    pub image_width_cells: u16,
    pub output_pad: u16,
    pub editor_padding_x: u16,
    pub autocomplete_max_visible: u16,
    /// `fork` | `tree` | `none`.
    pub double_escape_action: String,
    pub tree_filter_mode: String,
    pub code_block_indent: String,
    /// `markdown.mermaid`: `final` draws Mermaid fences as diagrams once a reply is final; `off` draws them as code.
    pub mermaid_rendering: String,
    /// `"auto"` or a line count.
    pub wheel_scroll_lines: Value,
    pub copy_on_select: bool,
    pub emoji_marks: bool,
    pub tool_bands: bool,
    pub surface_fills: bool,
    pub show_hardware_cursor: bool,
    /// `getExternalEditorCommand()`; empty means `$VISUAL`/`$EDITOR`.
    pub external_editor: String,
    /// `transcript` | `resume-hint`: what the client prints on the main screen after it exits.
    pub fullscreen_exit_output: String,
    /// `terminal.rustTuiExtras`: behaviour Node does not have: context menus, middle click, the horizontal
    /// wheel, sixel and half-block images, the image preview.
    pub extras: bool,
    /// Row hover and tooltips: the host turns them on except inside a multiplexer and in screen-reader mode.
    pub hover: bool,
    /// `getFullscreenFrameQueueLimitBytes()`; `null` means no limit.
    pub frame_queue_limit_bytes: Option<u64>,
    /// Wheel, scrollbar and key-parsing inputs the host resolves.
    pub interaction: InteractionSettings,
}

/// `host.meta.settings.interaction` (`TerminalInteractionSchema`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InteractionSettings {
    /// `per-line` | `per-notch`.
    pub wheel_model: String,
    /// `auto` | `always` | `hidden`.
    pub scrollbar: String,
    /// Kitty keyboard flags may be negotiated.
    pub kitty: bool,
    pub esc_timeout_ms: u64,
    pub paste_timeout_ms: u64,
    pub mouse_notices: MouseNotices,
}

impl Default for InteractionSettings {
    fn default() -> Self {
        Self {
            wheel_model: "per-line".to_string(),
            scrollbar: "auto".to_string(),
            kitty: true,
            esc_timeout_ms: 10,
            paste_timeout_ms: 1000,
            mouse_notices: MouseNotices::default(),
        }
    }
}

/// The notices a mouse-capture toggle and a selection attempt show, worded by the host.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MouseNotices {
    pub on: String,
    pub off: String,
    pub selection_hint: String,
}

impl Default for HostSettings {
    fn default() -> Self {
        Self {
            reduced_motion: false,
            screen_reader: false,
            show_terminal_progress: false,
            quiet_startup: Value::Bool(false),
            hide_thinking_block: false,
            show_images: true,
            image_width_cells: 60,
            output_pad: 1,
            editor_padding_x: 0,
            autocomplete_max_visible: 5,
            double_escape_action: "tree".to_string(),
            tree_filter_mode: "default".to_string(),
            code_block_indent: "  ".to_string(),
            mermaid_rendering: "final".to_string(),
            wheel_scroll_lines: Value::String("auto".to_string()),
            copy_on_select: true,
            emoji_marks: false,
            tool_bands: false,
            surface_fills: false,
            show_hardware_cursor: false,
            external_editor: String::new(),
            fullscreen_exit_output: "transcript".to_string(),
            extras: false,
            hover: false,
            frame_queue_limit_bytes: Some(512 * 1024),
            interaction: InteractionSettings::default(),
        }
    }
}

/// `host.meta.terminal`: terminal features the host detected (`packages/tui/src/terminal-image/capabilities.ts`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(from = "WireTerminal")]
pub struct HostTerminal {
    /// OSC 8 hyperlinks are supported (positively detected; in tmux only with `client_termfeatures` hyperlinks).
    pub hyperlinks: bool,
    /// Inline images may be shown (`showImages` and a detected protocol).
    pub images: bool,
    /// `kitty` | `iterm2` | `sixel` when forced or detected (`OCTOCODE_IMAGE_PROTOCOL`).
    pub image_protocol: Option<String>,
    /// Running inside a multiplexer (no image probe, no any-motion mouse): `multiplexer_facts` is present.
    pub multiplexer: bool,
    /// `terminal.multiplexer`: which multiplexer, whether a DCS passthrough reaches the terminal outside, and the
    /// attached client's terminal (`TerminalMultiplexerSchema`); absent outside one.
    pub multiplexer_facts: Option<MultiplexerFacts>,
    /// `none` | `16color` | `256color` | `truecolor` (`getTerminalColorMode()`).
    pub color_mode: Option<String>,
    /// Kitty image placeholders are supported.
    pub kitty_placeholders: bool,
}

string_enum! {
    /// `TerminalMultiplexerSchema.kind`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum MultiplexerKind {
        "tmux" => Tmux,
        "screen" => Screen,
        "zellij" => Zellij,
    }
}

/// `TerminalMultiplexerSchema`: the multiplexer the client runs in, as the host's rules (`packages/common/src/
/// multiplexer.ts`) see it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiplexerFacts {
    pub kind: MultiplexerKind,
    /// A DCS passthrough envelope reaches the terminal outside: tmux with a live session whose pane allows it
    /// (`allow-passthrough`), screen inside a screen session; never zellij.
    pub passthrough: bool,
    /// tmux: the attached client's terminal name, when tmux said.
    pub client_term: Option<String>,
}

/// `host.meta.terminal` as it travels: `multiplexer` is the facts object, absent outside a multiplexer.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct WireTerminal {
    hyperlinks: bool,
    images: bool,
    image_protocol: Option<String>,
    multiplexer: Option<MultiplexerFacts>,
    color_mode: Option<String>,
    kitty_placeholders: bool,
}

impl From<WireTerminal> for HostTerminal {
    fn from(wire: WireTerminal) -> Self {
        Self {
            hyperlinks: wire.hyperlinks,
            images: wire.images,
            image_protocol: wire.image_protocol,
            multiplexer: wire.multiplexer.is_some(),
            multiplexer_facts: wire.multiplexer,
            color_mode: wire.color_mode,
            kitty_placeholders: wire.kitty_placeholders,
        }
    }
}

/// One entry of the host's warnings registry (`WarningEntrySchema`). Only what the summary draws is kept.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WarningEntry {
    pub id: String,
    /// `error` | `warning` | `info`.
    pub severity: String,
    pub title: String,
    pub detail: Vec<String>,
    pub fix: Option<WarningFix>,
    pub last_seen: f64,
    pub resolved: bool,
}

/// `WarningFix`: the command (or link) that settles a warning.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WarningFix {
    pub command: Option<String>,
    pub url: Option<String>,
}

/// `host.meta.startup`: why this session started, for the banner's one-time reveal.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartupInfo {
    /// `session_start` reason: `startup` | `new` | `resume` | `fork` | `reload`.
    pub reason: String,
    pub has_messages: bool,
    /// The repository's backlog counts read at this session start (`startupBacklogCounts`,
    /// `octocode/ui/backlog-status.ts`), sent as `BacklogCounts` (`octocode/backlog/counts.ts`); absent when the board
    /// cannot be read. The banner's backlog row.
    pub backlog: Option<BacklogCounts>,
    /// The status strip's kinds in order (`TerminalStripEntrySchema`); empty when the host has none.
    pub strip: Vec<StripEntry>,
}

/// One kind of the startup status strip.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StripEntry {
    pub label: String,
    /// `ready` | `attention` | `broken` | `off`.
    pub state: String,
    pub count: Option<String>,
    pub detail: Option<String>,
}

/// `BacklogCounts` (`octocode/backlog/counts.ts`): items by state, epics by derived state, closed items.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BacklogCounts {
    pub items: BacklogStates,
    pub epics: BacklogStates,
    pub closed: u32,
}

/// One count per backlog state (`Record<State, number>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BacklogStates {
    pub backlog: u32,
    pub todo: u32,
    pub ongoing: u32,
    pub done: u32,
}

// ---------------------------------------------------------------------------------------------------------------
// host.footer
// ---------------------------------------------------------------------------------------------------------------

string_enum! {
    /// `StatusTone` (`core/footer-data-provider/status.ts`).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum StatusTone {
        "accent" => Accent,
        "muted" => Muted,
        "dim" => Dim,
        "success" => Success,
        "warning" => Warning,
        "error" => Error,
    }
}

/// One feature status (`FooterData.statuses` entry).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct StatusEntry {
    pub key: String,
    pub text: String,
    pub tone: Option<StatusTone>,
}

/// `TokenTotals` (`octocode/shared/util.ts`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TokenTotals {
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: Option<u64>,
    pub output: u64,
    pub cost: f64,
    pub unpriced: bool,
}

/// `FooterState.context`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FooterContext {
    /// `null` right after compaction, until the next response.
    pub percent: Option<f64>,
    pub window: u64,
    pub compact_at: Option<u64>,
}

/// `FooterState.planBilled`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PlanBilled {
    pub replies: u64,
    pub cost: f64,
}

/// `FooterState.quota`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FooterQuota {
    pub label: String,
    pub used_fraction: f64,
    pub resets_at: Option<f64>,
}

/// `LiveAgent` (`octocode/shared/team-spend.ts`), as the footer's `Σ` reads it.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LiveAgent {
    pub id: String,
    pub parent_id: Option<String>,
    pub billing: Option<String>,
    pub cost: Option<f64>,
    pub input: Option<u64>,
    pub cache_read: Option<u64>,
    pub output: Option<u64>,
    /// Any further fields the host sends, kept for the footer port.
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

string_enum! {
    /// `Activity.tone`: how loud a session's light is.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum LightTone {
        "working" => Working,
        "waiting" => Waiting,
        "error" => Error,
        "idle" => Idle,
    }
}

/// `Activity` (`packages/contracts/src/activity-light.ts`): a light as a surface receives it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ActivityLight {
    pub tone: LightTone,
    pub state: super::UiState,
    pub label: String,
}

/// `ChipParts` (`octocode/permission/mode.ts`): the permission chip.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PermissionChip {
    pub icon: String,
    pub mode: String,
    pub counters: String,
    pub key: String,
    /// The narrow form of the mode, composed by the host (`CHIPS[mode].short`).
    #[serde(default)]
    pub short: String,
    /// The mode's theme colour, composed by the host: `accent` | `muted` | `warning`.
    #[serde(default)]
    pub tone: String,
}

/// One styled run of the footer's `Σ` total, composed by the host (`SigmaRun`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SigmaRun {
    pub text: String,
    /// `text` | `warning` | `muted` | `dim`.
    pub tone: String,
}

/// Reports and artifacts saved this session (`TerminalFooterState.outputs`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct FooterOutputs {
    pub count: u32,
    /// The newest one's file name.
    pub last: Option<String>,
}

/// Distinct sources the session consulted (`TerminalFooterState.sources`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct FooterSources {
    pub web: u32,
    pub files: u32,
    pub mcp: u32,
}

/// Subagents by state (`TerminalFooterState.agents`): `live` now, `done`, `failed` and `stopped` since the session
/// began, and `merge_ready` isolated results waiting for `/agents merge`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FooterAgents {
    pub live: u32,
    pub done: u32,
    pub failed: u32,
    #[serde(default)]
    pub stopped: u32,
    pub merge_ready: u32,
}

/// Files the session changed, net, and the lines added and removed (`TerminalFooterState.changes`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct FooterChanges {
    pub added: u32,
    pub modified: u32,
    pub deleted: u32,
    pub plus: u64,
    pub minus: u64,
}

/// Kind of live task checklist row (`ChecklistItemKindSchema`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChecklistKind {
    #[default]
    Step,
    Subagent,
    #[serde(other)]
    Other,
}

fn default_pending_state() -> super::UiState {
    super::UiState::Pending
}

/// One live task checklist row shown under the working line (`ChecklistItemSchema`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub id: String,
    pub label: String,
    #[serde(default = "default_pending_state")]
    pub state: super::UiState,
    #[serde(default)]
    pub kind: ChecklistKind,
    pub detail: Option<String>,
    pub started_at: Option<f64>,
}

/// `FooterState` (`octocode/ui/footer/state.ts`) serialized: sets become arrays.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FooterState {
    pub github_token: Option<bool>,
    pub model: Option<String>,
    pub kind: Option<String>,
    pub thinking: Option<String>,
    pub context: Option<FooterContext>,
    pub usage: TokenTotals,
    pub plan_billed: Option<PlanBilled>,
    #[serde(default)]
    pub reported: Vec<String>,
    #[serde(default)]
    pub live: Vec<LiveAgent>,
    pub quota: Option<FooterQuota>,
    #[serde(default)]
    pub compactions: u32,
    pub chip: Option<PermissionChip>,
    /// Where the context gauge turns red, as a percent of the window (host-composed).
    pub context_alarm_at: Option<f64>,
    /// The session's cached share of the prompt, in whole percent (host-composed).
    pub cached_percent: Option<u64>,
    /// The `Σ` total as styled runs; empty when nothing was spent (host-composed).
    #[serde(default)]
    pub sigma: Vec<SigmaRun>,
    pub outputs: Option<FooterOutputs>,
    pub sources: Option<FooterSources>,
    pub agents: Option<FooterAgents>,
    pub changes: Option<FooterChanges>,
    /// Live task checklist items (active backlog steps and/or active/recent subagents).
    #[serde(default)]
    pub checklist: Vec<ChecklistItem>,
}

/// `host.footer`: the footer's data, resent on every change.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostFooter {
    /// `FooterDataProvider.getGitBranch()`: `null` outside a repo or on a detached HEAD.
    pub branch: Option<String>,
    pub statuses: Vec<StatusEntry>,
    pub state: FooterState,
}

// ---------------------------------------------------------------------------------------------------------------
// host.commands
// ---------------------------------------------------------------------------------------------------------------

string_enum! {
    /// Where a command comes from.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum CommandSource {
        #[default]
        "builtin" => Builtin,
        "extension" => Extension,
        "prompt" => Prompt,
        "skill" => Skill,
    }
}

/// One `/` command the host runs (built-ins from `BUILTIN_SLASH_COMMANDS` plus RPC `get_commands`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandEntry {
    /// Without the leading slash.
    pub name: String,
    pub aliases: Vec<String>,
    pub description: String,
    pub argument_hint: Option<String>,
    pub argument_values: Vec<String>,
    /// `"path"` when the argument is a file path.
    pub argument_kind: Option<String>,
    pub source: CommandSource,
    /// The `[tag]` the menu puts before the description of a user, project or temporary addition (`u`, `p`,
    /// `t:npm:pkg`); absent for what the host itself supplies.
    pub source_tag: Option<String>,
    /// Skill rows only: the words that point to the skill (`buildSkillVocabulary`, `octocode/ui/skill-words.ts`),
    /// its name parts and declared plain-word triggers.
    pub triggers: Vec<String>,
}

/// `host.commands`: the full catalog, resent on reload and rebind.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct HostCommands {
    pub commands: Vec<CommandEntry>,
}

// ---------------------------------------------------------------------------------------------------------------
// host.queue, notify
// ---------------------------------------------------------------------------------------------------------------

/// One queued message (`TerminalQueueItemSchema`): the session's own or one the bridge holds.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QueueItem {
    /// The handle `remove_queued`, `move_queued` and the hold and release invokes take.
    pub id: String,
    /// `steer` | `followUp`.
    pub mode: String,
    /// The whole text, not a preview.
    pub text: String,
    pub image_count: u32,
    /// `interactive` | `rpc` | `feature`.
    pub source: String,
    /// Taken out of delivery while the person edits it.
    pub held: Option<bool>,
    /// Held by the bridge over a session switch (sent by `submit{text: ""}`), not typed during compaction.
    pub carried: bool,
}

/// `host.queue`: the whole queue in delivery order, resent on every change. The only source of the queue.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostQueue {
    pub items: Vec<QueueItem>,
    pub compacting: bool,
}

/// `host.tick`: a liveness beat while a run is active; it carries nothing.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct HostTick {}

/// `notify`: a notification escape the host built (`registerNotify`); the client writes it unchanged between frames.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct NotifyFrame {
    pub sequence: String,
}

// ---------------------------------------------------------------------------------------------------------------
// ui.request / ui.dismiss (RpcExtensionUIRequest / RpcExtensionUIDismiss, verbatim inside the frame)
// ---------------------------------------------------------------------------------------------------------------

/// `PermissionPrompt` (`core/features/types/ui.ts`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionPrompt {
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    pub action: Option<String>,
    pub targets: Vec<String>,
    pub allow_once: String,
    pub reject_once: String,
}

/// `AskView.options[]`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct AskViewOption {
    pub label: String,
    pub description: Option<String>,
    pub recommended: Option<bool>,
    /// `"danger"`.
    pub tone: Option<String>,
}

/// `AskView` (`core/features/types/ui.ts`): the structured card of a permission prompt.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskView {
    pub question: String,
    #[serde(default)]
    pub meta: Vec<String>,
    pub body: Option<super::application::QuestionBody>,
    #[serde(default)]
    pub notes: Vec<super::application::Note>,
    pub options: Vec<AskViewOption>,
    pub write_in: Option<super::application::WriteIn>,
    pub multi_select: Option<bool>,
    pub timeout_seconds: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SelectRequest {
    pub id: String,
    pub title: String,
    pub options: Vec<String>,
    /// Milliseconds.
    pub timeout: Option<u64>,
    pub permission: Option<PermissionPrompt>,
    pub approval: Option<bool>,
    pub ask: Option<AskView>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ConfirmRequest {
    pub id: String,
    pub title: String,
    pub message: String,
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct InputRequest {
    pub id: String,
    pub title: String,
    pub placeholder: Option<String>,
    /// Hide what is typed.
    #[serde(default)]
    pub secret: bool,
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EditorRequest {
    pub id: String,
    pub title: String,
    pub prefill: Option<String>,
    /// Milliseconds until the host closes the dialog (`DialogOptions.timeout`).
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct AskRequest {
    pub id: String,
    pub questions: Vec<Question>,
    pub approval: Option<bool>,
    /// A subagent's approval header; never shown.
    pub header: Option<String>,
    pub timeout: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyRequest {
    pub id: String,
    pub message: String,
    /// `info` | `warning` | `error`.
    pub notify_type: Option<String>,
    /// Who said it: a notice with the owner of the transcript's last row replaces that row.
    pub owner: Option<String>,
    /// A link drawn after `message`.
    pub link: Option<StatusLink>,
}

/// `TerminalStatusLinkSchema` (`StatusLink`): an http(s) URL drawn as an OSC 8 hyperlink, `label` shown instead of
/// the URL. The schema admits only a URL without spaces or controls; the client checks it again before drawing it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct StatusLink {
    pub url: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetWidgetRequest {
    pub id: String,
    pub widget_key: String,
    /// Absent removes the widget.
    pub widget_lines: Option<Vec<String>>,
    /// `aboveEditor` (default) | `belowEditor`.
    pub widget_placement: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SetTitleRequest {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SetEditorTextRequest {
    pub id: String,
    pub text: String,
    /// `text` goes ahead of the draft (`prependToEditorDraft`) instead of replacing it.
    #[serde(default)]
    pub prepend: bool,
}

/// `open_view`: opens one of the client's own views (`SlashOpen`), as a submit's `open` outcome does.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct OpenViewRequest {
    pub id: String,
    pub view: String,
    pub query: Option<String>,
}

/// `run_foreground`: a terminal program (a terminal editor) the client runs in the foreground, like `$EDITOR`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RunForegroundRequest {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// `setWorkingMessage`: absent `message` restores the default working text.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SetWorkingMessageRequest {
    pub id: String,
    pub message: Option<String>,
}

/// `setWorkingIndicator`: no fields restores the default spinner; `frames: []` hides the indicator.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetWorkingIndicatorRequest {
    pub id: String,
    pub frames: Option<Vec<String>>,
    pub interval_ms: Option<u64>,
}

/// One answer row of the folder-trust prompt.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct TrustRow {
    pub label: String,
    /// Empty when the row has none (the worktree prompt's rows).
    #[serde(default)]
    pub note: String,
    /// `folder` | `parent` | `grandparent` | `refuse` | `not-now`: the answer `value`.
    pub value: String,
}

/// `trust`: the folder-trust prompt. The first row is `Not now`; Enter is inert for `arm_delay_ms`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustRequest {
    pub id: String,
    pub title: String,
    pub subject: String,
    pub body: Vec<String>,
    pub detail: String,
    pub footnote: Option<String>,
    pub rows: Vec<TrustRow>,
    pub arm_delay_ms: u64,
}

/// One row of the theme select: its `value` names the theme the cursor previews.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ThemeSelectRow {
    pub label: String,
    /// Empty when the row has none.
    #[serde(default)]
    pub note: String,
    pub value: String,
}

/// `themeSelect`: a list whose cursor previews each row as a theme (`theme.set{preview}`); Enter answers the `value`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ThemeSelectRequest {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub body: Vec<String>,
    pub rows: Vec<ThemeSelectRow>,
}

/// `pickSession`: the session picker; rows come through `sessions.list{picker}`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickSessionRequest {
    pub id: String,
    /// `current` | `all`.
    pub initial_scope: String,
    pub initial_query: Option<String>,
    pub only_sessions: Option<Vec<String>>,
    /// The labels of the host's session actions (answered as `action`).
    #[serde(default)]
    pub actions: Vec<String>,
}

/// `PageFact`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PageFact {
    pub label: String,
    pub value: String,
}

/// `PageRow`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PageRow {
    pub id: String,
    pub name: String,
    pub detail: Option<String>,
    pub badge: Option<String>,
    /// `accent` | `running` | `success` | `muted` | `warning` | `error`.
    pub tone: Option<String>,
    /// Single keys that work on this row: key -> verb.
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
}

/// `PageSection`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PageSection {
    pub heading: String,
    pub rows: Vec<PageRow>,
    pub empty: Option<String>,
}

/// `RankedHint`: `[key, verb]` or `[key, verb, rank]`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PageHint(pub String, pub String, #[serde(default)] pub Option<f64>);

/// `page`: a native command page (`ManagePageOptions` without its callbacks).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRequest {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub notes: Vec<String>,
    #[serde(default)]
    pub alerts: Vec<String>,
    #[serde(default)]
    pub facts: Vec<PageFact>,
    pub sections: Vec<PageSection>,
    pub hints: Option<Vec<PageHint>>,
    pub nested: Option<bool>,
    /// `EnterVerb`.
    pub enter: Option<String>,
    /// `ready` | `attention` | `broken` | `off`.
    #[serde(default)]
    pub legend: Vec<String>,
    pub initial_id: Option<String>,
    #[serde(default)]
    pub keys: Vec<String>,
    /// Keys that close the page and are typed into the prompt editor instead (the no-model page leaves on `/`).
    #[serde(default)]
    pub leave_on: Vec<String>,
}

/// `terminal_diagnostics`: asks the client for its live renderer self-check lines.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct TerminalDiagnosticsRequest {
    pub id: String,
}

tagged_union! {
    /// `RpcExtensionUIRequest` (`modes/rpc/rpc-types.ts`), tagged by `method`.
    #[derive(Debug, Clone, PartialEq)]
    pub enum UiRequest, raw RawUiRequest, tag "method" {
        "select" => Select(Box<SelectRequest>),
        "confirm" => Confirm(ConfirmRequest),
        "input" => Input(InputRequest),
        "editor" => Editor(EditorRequest),
        "ask" => Ask(AskRequest),
        "notify" => Notify(NotifyRequest),
        "setWidget" => SetWidget(SetWidgetRequest),
        "setTitle" => SetTitle(SetTitleRequest),
        "set_editor_text" => SetEditorText(SetEditorTextRequest),
        "open_view" => OpenView(OpenViewRequest),
        "run_foreground" => RunForeground(RunForegroundRequest),
        "setWorkingMessage" => SetWorkingMessage(SetWorkingMessageRequest),
        "setWorkingIndicator" => SetWorkingIndicator(SetWorkingIndicatorRequest),
        "trust" => Trust(Box<TrustRequest>),
        "themeSelect" => ThemeSelect(Box<ThemeSelectRequest>),
        "pickSession" => PickSession(PickSessionRequest),
        "page" => Page(Box<PageRequest>),
        "terminal_diagnostics" => TerminalDiagnostics(TerminalDiagnosticsRequest),
    }
}

impl UiRequest {
    /// The request id (`extension_ui_request.id`).
    pub fn id(&self) -> &str {
        match self {
            Self::Select(r) => &r.id,
            Self::Confirm(r) => &r.id,
            Self::Input(r) => &r.id,
            Self::Editor(r) => &r.id,
            Self::Ask(r) => &r.id,
            Self::Notify(r) => &r.id,
            Self::SetWidget(r) => &r.id,
            Self::SetTitle(r) => &r.id,
            Self::SetEditorText(r) => &r.id,
            Self::OpenView(r) => &r.id,
            Self::RunForeground(r) => &r.id,
            Self::SetWorkingMessage(r) => &r.id,
            Self::SetWorkingIndicator(r) => &r.id,
            Self::Trust(r) => &r.id,
            Self::ThemeSelect(r) => &r.id,
            Self::PickSession(r) => &r.id,
            Self::Page(r) => &r.id,
            Self::TerminalDiagnostics(r) => &r.id,
            Self::Unknown { raw, .. } => raw.get("id").and_then(Value::as_str).unwrap_or(""),
        }
    }
}

/// `ui.request`: one `RpcExtensionUIRequest`, verbatim.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct UiRequestFrame {
    pub request: UiRequest,
}

/// `ui.dismiss`: the host closed dialog `id` (answered elsewhere, aborted, or timed out).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct UiDismissFrame {
    pub id: String,
}

// ---------------------------------------------------------------------------------------------------------------
// response
// ---------------------------------------------------------------------------------------------------------------

/// `response{id, ok, data?, error?}`: the reply to every client request that carries an `id`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ResponseFrame {
    pub id: String,
    pub ok: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// Response payloads the client interprets
// ---------------------------------------------------------------------------------------------------------------

/// One row of `sessions.list` (`SessionInfo` without `allMessagesText`; dates are ISO strings).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub path: String,
    pub id: String,
    pub cwd: String,
    pub name: Option<String>,
    pub name_source: Option<String>,
    pub parent_session_path: Option<String>,
    pub created: String,
    pub modified: String,
    pub message_count: u64,
    pub first_message: String,
}

/// `sessions.list` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct SessionList {
    pub sessions: Vec<SessionInfo>,
    /// By session id, for a picker's listing (`SessionExtras`).
    pub extras: BTreeMap<String, SessionExtras>,
}

/// `SessionExtras` (`core/session-picker.ts`): what the host knows about a session beyond its transcript.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct SessionExtras {
    pub live: Option<bool>,
    /// `working` | `waiting` | `error` | `idle`.
    pub activity: Option<String>,
    pub branch: Option<String>,
    pub checkout: Option<String>,
    pub cost: Option<String>,
    pub files: Option<u64>,
    pub items: Vec<String>,
    pub agent: Option<String>,
    pub children: Option<u64>,
    /// With a `sessions.list` query: the session's messages match it, not only its name or first message.
    #[serde(rename = "matchedTranscript")]
    pub matched_transcript: Option<bool>,
    /// The checkout of the session's folder: `main`, `worktree <name>`, or `worktree <name> (gone)`.
    pub worktree: Option<String>,
}

/// `sessions.remove` response data (`SessionRemoval`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct SessionRemoval {
    /// `path` of each removed session.
    pub removed: Vec<String>,
    /// One line per session kept or not removed.
    pub problems: Vec<String>,
    /// `trash` | `unlink`.
    pub method: Option<String>,
}

/// `open` response data: empty when the host opened the target.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct OpenResult {
    /// A terminal editor the client runs in the foreground, like `$EDITOR`.
    pub run: Option<OpenRun>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct OpenRun {
    pub command: String,
    pub args: Vec<String>,
}

fn deserialize_arc_str<'de, D>(deserializer: D) -> Result<std::sync::Arc<str>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    String::deserialize(deserializer).map(std::sync::Arc::from)
}

/// `asset.read` response data (`ApplicationAssetPayload`): text as `utf8`, images and other bytes as `base64`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct AssetPayload {
    pub asset: super::application::Asset,
    /// `base64` | `utf8`.
    pub encoding: String,
    #[serde(deserialize_with = "deserialize_arc_str")]
    pub data: std::sync::Arc<str>,
}

/// `get_fork_messages` response data entry.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkMessage {
    pub entry_id: String,
    pub text: String,
}

/// `get_available_thinking_levels` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct ThinkingLevels {
    pub levels: Vec<ThinkingLevel>,
}

/// `clear_queue` response data: every message that left, whole (the session's queues, then the held lines of each kind).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClearedQueue {
    pub steering: Vec<String>,
    pub follow_up: Vec<String>,
}

impl ClearedQueue {
    /// The messages in delivery order, a blank line between them: what goes back to the editor
    /// (`restoreQueuedMessagesToEditor`).
    pub fn text(&self) -> String {
        self.steering
            .iter()
            .chain(&self.follow_up)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// `history` response data (`ApplicationHistory`).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct History {
    pub messages: Vec<super::application::Message>,
    pub tools: Vec<super::application::Tool>,
    pub before: Option<String>,
    pub has_more: bool,
    pub activities: Vec<Activity>,
    pub activity_before: Option<String>,
    pub has_more_activities: Option<bool>,
}

/// One row of `settings.list` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingItem {
    pub key: String,
    pub label: String,
    pub description: String,
    /// `boolean` | `enum` | `number` | `string` | `json` (a structured setting: `value` is its JSON text, read-only).
    pub kind: String,
    pub value: Value,
    /// For `enum`: the values Enter cycles through.
    pub values: Vec<Value>,
    pub section: Option<String>,
    /// For `number`: the bounds, and whether only whole numbers fit.
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
    pub integer: bool,
    /// For `string`: the longest value.
    pub max_length: Option<u64>,
}

/// `settings.list` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct SettingsList {
    pub settings: Vec<SettingItem>,
}

/// One row of `themes.list` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct ThemeEntry {
    pub name: String,
    pub path: Option<String>,
    pub appearance: Option<String>,
}

/// `themes.list` response data.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct ThemeList {
    pub current: String,
    pub themes: Vec<ThemeEntry>,
    /// The light/dark pair the theme setting names, when it names one.
    pub auto: Option<ThemePair>,
}

/// `ThemePairSchema`: the pair a `light/dark` theme setting names (`themes.list.auto`, `theme.set.auto`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThemePair {
    pub light_theme: String,
    pub dark_theme: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SlashRan {
    /// The command that ran, without the slash.
    pub command: String,
    /// One line to show as an info notice.
    pub message: Option<String>,
    /// The notice's owner: one with the owner of the transcript's last row replaces that row.
    pub owner: Option<String>,
    /// A link drawn after `message`.
    pub link: Option<StatusLink>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SlashOpen {
    /// `model` | `thinking` | `tree` | `fork` | `settings` | `theme` | `hotkeys` | `queue` | `commands` | `search` |
    /// `links` (`TERMINAL_OPEN_VIEWS`; the host does not send `theme`).
    pub view: String,
    /// The command's arguments, e.g. a search query for the picker.
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SlashText {
    pub text: String,
}

/// An empty payload (the tag alone).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct NoFieldsMsg {}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SubmitQueued {
    /// `steer` | `followUp`.
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SubmitReport {
    pub title: String,
    pub markdown: String,
    /// A later `report` frame with this id replaces the cell.
    pub id: Option<String>,
}

/// `report` (`TerminalReportSchema`): a report block the host keeps writing (`/btw`, `/context`); a frame whose `id`
/// the client already shows replaces that block.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ReportFrame {
    pub id: String,
    pub title: String,
    pub markdown: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SubmitMouse {
    /// Absent toggles mouse capture.
    pub capture: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct SubmitRefused {
    /// Shown as a warning; the text stays in the editor.
    pub message: String,
}

tagged_union! {
    /// `submit` response data (`TerminalSubmitOutcomeSchema`): what the host did with a typed line.
    #[derive(Debug, Clone, PartialEq)]
    pub enum SubmitOutcome, raw RawSubmitOutcome, tag "kind" {
        /// Sent as a prompt: clear the editor, add the line to history.
        "sent" => Sent(NoFieldsMsg),
        /// Queued while streaming.
        "queued" => Queued(SubmitQueued),
        /// Held during compaction; `host.queue` shows it.
        "held" => Held(NoFieldsMsg),
        /// The host ran a command; `message` is an info notice.
        "ran" => Ran(SlashRan),
        /// A local report cell, not part of the session.
        "report" => Report(SubmitReport),
        /// The client opens one of its own views.
        "open" => Open(SlashOpen),
        /// Copy the last assistant message from the transcript (full text through `asset.read`).
        "copy" => Copy(NoFieldsMsg),
        /// Set mouse capture and show the matching notice.
        "mouse" => Mouse(SubmitMouse),
        /// Replace the editor text.
        "editor" => Editor(SlashText),
        /// Exit (WIRE.md 3.9).
        "exit" => Exit(NoFieldsMsg),
        /// Keep the text in the editor and show `message` as a warning.
        "refused" => Refused(SubmitRefused),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// host.widgets
// ---------------------------------------------------------------------------------------------------------------

/// One queued delivery message shown above the editor (`octocode-queued`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryItem {
    pub label: String,
    pub preview: String,
}

/// Structured `octocode-queued` delivery widget payload.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryWidget {
    pub items: Vec<DeliveryItem>,
    pub more: Option<u32>,
}

/// State of one row in the below-editor `octocode-agents` widget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentRowState {
    Running,
    Waiting,
    #[default]
    Pending,
    Done,
    Failed,
    Stopped,
}

/// One row in the structured `octocode-agents` widget.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    pub prefix: Option<String>,
    pub name: String,
    pub role: Option<String>,
    pub model: Option<String>,
    pub state: AgentRowState,
    pub detail: Option<String>,
    pub sublines: Vec<String>,
    pub tokens: Option<u64>,
    pub cost: Option<f64>,
    pub started_at: Option<f64>,
    pub duration_ms: Option<f64>,
    pub clickable: Option<bool>,
    pub line_index: Option<u32>,
}

/// Structured `octocode-agents` widget payload.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentsWidget {
    pub header: Option<String>,
    pub totals: Option<String>,
    pub rows: Vec<AgentRow>,
    pub more: Option<u32>,
    pub footer: Option<String>,
}

/// `host.widgets`: structured built-in status widgets rendered natively by the client.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HostWidgets {
    pub agents: Option<AgentsWidget>,
    pub delivery: Option<DeliveryWidget>,
}

// ---------------------------------------------------------------------------------------------------------------
// The frame union
// ---------------------------------------------------------------------------------------------------------------

/// Transient, bound to a single terminal submission. Never a transcript event.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostNextSteps {
    pub session_id: String,
    pub submit_id: String,
    pub run_id: String,
    pub message_id: String,
    pub steps: [octocode_core_contracts::next_steps::NextStep; 3],
}

tagged_union! {
    /// Every host -> client frame.
    #[derive(Debug, Clone, PartialEq)]
    pub enum HostFrame, raw RawHostFrame, tag "type" {
        "snapshot" => Snapshot(Box<SnapshotFrame>),
        "event" => Event(Box<EventFrame>),
        "resumed" => Resumed(ResumedFrame),
        "resync" => Resync(ResyncFrame),
        "host.meta" => HostMeta(Box<HostMeta>),
        "host.footer" => HostFooter(Box<HostFooter>),
        "host.commands" => HostCommands(HostCommands),
        "ui.request" => UiRequest(Box<UiRequestFrame>),
        "ui.dismiss" => UiDismiss(UiDismissFrame),
        "response" => Response(ResponseFrame),
        "host.nextSteps" => HostNextSteps(Box<HostNextSteps>),
        "host.queue" => HostQueue(HostQueue),
        "host.tick" => HostTick(HostTick),
        "host.widgets" => HostWidgets(Box<HostWidgets>),
        "notify" => Notify(NotifyFrame),
        "report" => Report(ReportFrame),
    }
}
