//! The application contract, mirrored from `packages/contracts/src/application.ts` and the modules it imports.
//!
//! Field names follow the TypeScript schema exactly
//! (camelCase on the wire). A field the schema marks required is required here, so a contract change that drops one
//! fails decoding loudly; optional fields are `Option` or default to empty.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// `ApplicationCursorSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub session_id: String,
    pub epoch: String,
    pub sequence: u64,
}

// ---------------------------------------------------------------------------------------------------------------
// String enums
// ---------------------------------------------------------------------------------------------------------------

string_enum! {
    /// `SessionCompactionSchema.reason`: asked for, the context reached its threshold, or a reply overflowed it.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum CompactionReasonWire {
        #[default]
        "manual" => Manual,
        "threshold" => Threshold,
        "overflow" => Overflow,
    }
}

string_enum! {
    /// `ApplicationRunOutcomeSchema.status`.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum RunOutcomeStatus {
        #[default]
        "completed" => Completed,
        "failed" => Failed,
        "aborted" => Aborted,
        "truncated" => Truncated,
    }
}

string_enum! {
    /// `ApplicationStartupModelSchema.source`: which settings decide the startup default.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum StartupModelSource {
        #[default]
        "global" => Global,
        "project" => Project,
        "run" => Run,
    }
}

string_enum! {
    /// `SessionStatusSchema`.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum SessionStatus {
        #[default]
        "idle" => Idle,
        "compacting" => Compacting,
        "retrying" => Retrying,
        "stalled" => Stalled,
    }
}

string_enum! {
    /// `MessageSchema.status`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum MessageStatus {
        "streaming" => Streaming,
        "completed" => Completed,
        "failed" => Failed,
        "aborted" => Aborted,
        "interrupted" => Interrupted,
    }
}

string_enum! {
    /// `ApplicationToolSchema.status`.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum ToolStatus {
        #[default]
        "running" => Running,
        "completed" => Completed,
        "failed" => Failed,
    }
}

string_enum! {
    /// `ApplicationErrorKindSchema`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ErrorKind {
        "credential" => Credential,
        "rate_limit" => RateLimit,
        "quota" => Quota,
        "overloaded" => Overloaded,
        "invalid_request" => InvalidRequest,
        "context_overflow" => ContextOverflow,
    }
}

string_enum! {
    /// `APPLICATION_THINKING_LEVELS`, lowest first.
    #[derive(Debug, Clone, PartialEq, Eq, Hash)]
    pub enum ThinkingLevel {
        "off" => Off,
        "minimal" => Minimal,
        "low" => Low,
        "medium" => Medium,
        "high" => High,
        "xhigh" => Xhigh,
        "max" => Max,
    }
}

string_enum! {
    /// `ApplicationBillingSchema`.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum Billing {
        #[default]
        "plan" => Plan,
        "metered" => Metered,
    }
}

string_enum! {
    /// `ApplicationProviderKindSchema`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ProviderKind {
        "subscription" => Subscription,
        "API key" => ApiKey,
        "account" => Account,
        "CLI" => Cli,
        "local" => Local,
    }
}

string_enum! {
    /// `ApplicationCapabilitySchema`.
    #[derive(Debug, Clone, PartialEq, Eq, Hash)]
    pub enum Capability {
        "prompt" => Prompt,
        "steer" => Steer,
        "followUp" => FollowUp,
        "abort" => Abort,
        "answer" => Answer,
        "setModel" => SetModel,
        "setThinking" => SetThinking,
    }
}

string_enum! {
    /// `ReceiptSchema.status`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ReceiptStatus {
        "accepted" => Accepted,
        "completed" => Completed,
        "failed" => Failed,
    }
}

string_enum! {
    /// `ApplicationActivitySchema.source`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ActivitySource {
        "session" => Session,
        "live" => Live,
    }
}

string_enum! {
    /// `AwaitingSchema.kind`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum AwaitingKind {
        "approval" => Approval,
        "question" => Question,
    }
}

string_enum! {
    /// The tone of an ask card's note (`details[].tone`, `notes[].tone`).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum NoteTone {
        "muted" => Muted,
        "warning" => Warning,
    }
}

string_enum! {
    /// `QUESTION_TYPES`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum QuestionType {
        "text" => Text,
        "choice" => Choice,
        "multi" => Multi,
        "confirm" => Confirm,
        "approval" => Approval,
    }
}

string_enum! {
    /// `OPTION_ROLES`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum OptionRole {
        "allow_once" => AllowOnce,
        "allow_session" => AllowSession,
        "allow_kind" => AllowKind,
        "allow_all" => AllowAll,
        "deny" => Deny,
        "deny_session" => DenySession,
        "deny_note" => DenyNote,
        "yes" => Yes,
        "no" => No,
    }
}

string_enum! {
    /// `CANCEL_REASONS`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum CancelReason {
        "declined" => Declined,
        "aborted" => Aborted,
        "unavailable" => Unavailable,
        "timeout" => Timeout,
    }
}

string_enum! {
    /// `QuotaReadingSchema.kind`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum QuotaKind {
        "plan" => Plan,
        "rate" => Rate,
    }
}

string_enum! {
    /// `QuotaReadingSchema.source`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum QuotaSource {
        "header" => Header,
        "event" => Event,
        "error" => Error,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Content (`content.ts`)
// ---------------------------------------------------------------------------------------------------------------

/// `ApplicationAssetSchema`: an opaque, session-scoped reference.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub id: String,
    pub mime_type: String,
    pub size: u64,
    pub revision: Option<String>,
    pub name: Option<String>,
}

/// `ContentAnnotationSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    #[serde(rename = "type")]
    pub kind: String,
    pub title: Option<String>,
    pub url: Option<String>,
    pub text: Option<String>,
    pub start_index: Option<f64>,
    pub end_index: Option<f64>,
    pub file_id: Option<String>,
    pub document_index: Option<f64>,
    pub start_page: Option<f64>,
    pub end_page: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextContent {
    pub id: String,
    pub text: String,
    /// Present when `text` is a preview; the asset holds all of it.
    pub full: Option<Asset>,
    #[serde(default)]
    pub annotations: Vec<Annotation>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingContent {
    pub id: String,
    pub text: String,
    pub full: Option<Asset>,
    pub redacted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageContent {
    pub id: String,
    pub asset: Asset,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaContent {
    pub id: String,
    pub mime_type: String,
    pub asset: Option<Asset>,
    pub uri: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceContent {
    pub id: String,
    pub uri: String,
    pub mime_type: Option<String>,
    pub name: Option<String>,
    pub text: Option<String>,
    pub full: Option<Asset>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallContent {
    pub id: String,
    pub tool_call_id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsupportedContent {
    pub id: String,
    pub provider_type: String,
    pub text: String,
    pub full: Option<Asset>,
}

tagged_union! {
    /// `ApplicationContentBlockSchema`.
    #[derive(Debug, Clone, PartialEq)]
    pub enum ContentBlock, raw RawContentBlock, tag "type" {
        "text" => Text(TextContent),
        "thinking" => Thinking(ThinkingContent),
        "image" => Image(ImageContent),
        "media" => Media(MediaContent),
        "resource" => Resource(ResourceContent),
        "toolCall" => ToolCall(ToolCallContent),
        "unsupported" => Unsupported(UnsupportedContent),
    }
}

impl ContentBlock {
    /// The block's text as `applicationContentText` describes it (one entry of the joined text).
    pub fn plain_text(&self) -> String {
        match self {
            Self::Text(block) => block.text.clone(),
            Self::Thinking(block) => {
                if block.redacted == Some(true) {
                    "[Reasoning redacted]".to_string()
                } else {
                    block.text.clone()
                }
            }
            Self::Image(block) => {
                format!(
                    "[Image: {}]",
                    block
                        .asset
                        .name
                        .as_deref()
                        .unwrap_or(&block.asset.mime_type)
                )
            }
            Self::Media(block) => format!(
                "[Media: {}]",
                block.name.as_deref().unwrap_or(&block.mime_type)
            ),
            Self::Resource(block) => match block.text.as_deref() {
                Some(text) if !text.is_empty() => text.to_string(),
                _ => format!(
                    "[Resource: {}]",
                    block.name.as_deref().unwrap_or(&block.uri)
                ),
            },
            Self::ToolCall(block) => format!("[Tool call: {}]", block.name),
            Self::Unsupported(block) => {
                if block.text.is_empty() {
                    format!("[Unsupported content: {}]", block.provider_type)
                } else {
                    block.text.clone()
                }
            }
            Self::Unknown { type_name, raw } => {
                raw.get("text").and_then(Value::as_str).map_or_else(
                    || format!("[Unsupported content: {type_name}]"),
                    str::to_string,
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Messages and tools
// ---------------------------------------------------------------------------------------------------------------

/// `MessageSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: String,
    pub text: String,
    pub complete: bool,
    /// Where the item first appeared among the session's messages and tools.
    pub order: Option<u64>,
    pub content: Option<Vec<ContentBlock>>,
    pub full: Option<Asset>,
    pub status: Option<MessageStatus>,
    pub timestamp: Option<f64>,
    pub duration_ms: Option<f64>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub response_id: Option<String>,
    pub stop_reason: Option<String>,
    pub error_message: Option<String>,
    pub error_kind: Option<ErrorKind>,
    /// A failed attempt the session sent again: kept with its error, not the turn's outcome.
    pub retried: Option<bool>,
    pub usage: Option<Value>,
    pub tool_call_id: Option<String>,
    pub custom_type: Option<String>,
    /// Host policy for context-only custom messages; a client must not display `false`.
    pub display: Option<bool>,
    pub details: Option<Value>,
    /// Who sent a user or custom message; its `text` is the body without the model's source header.
    pub origin: Option<Origin>,
    /// What a custom message is called on screen; the host decides (`customTypeLabel`, or the context row's name).
    pub label: Option<String>,
    /// `context`: injected or host-written context, not conversation; drawn as one dim row.
    pub collapse: Option<String>,
    /// How a notice ended (`error` or `warning`), from its producer's data; a toned notice is never folded into a group.
    pub tone: Option<String>,
    /// A custom message as the host's registered renderer describes it: tool-style cards (title, state, outcome, blocks),
    /// drawn in place of the default `[label]` box and wrapped to the client's width.
    pub cards: Option<Vec<super::display::ToolDisplay>>,
}

/// Who sent a message: `system:monitor` is kind `system`, id `monitor`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Origin {
    pub kind: String,
    pub id: String,
}

/// A notice the host itself wrote (a custom message whose origin is `system`, `hook`, `job` or `timer`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostNotice {
    /// Who wrote it, as the header names it: `monitor`, `team`, `job`.
    pub name: String,
    /// A failure or an alert: never folded into a group, so it stays on screen.
    pub failure: bool,
}

impl Message {
    /// The notice this custom message is, when the host drew it as a notice row (`collapse: "notice"`).
    pub fn host_notice(&self) -> Option<HostNotice> {
        if self.role != "custom" || self.collapse.as_deref() != Some("notice") {
            return None;
        }
        let name = self
            .origin
            .as_ref()
            .map(|origin| {
                if origin.kind == "system" && !origin.id.is_empty() {
                    &origin.id
                } else {
                    &origin.kind
                }
            })
            .or(self.label.as_ref())?;
        Some(HostNotice {
            name: name.clone(),
            failure: self.tone.is_some(),
        })
    }

    /// Whether a client may show this message (`display: false` must not be shown).
    pub fn is_displayed(&self) -> bool {
        self.display != Some(false)
    }

    /// Whether the message holds nothing to draw, as the reply of a wake that had nothing to say does.
    pub fn is_blank(&self) -> bool {
        self.text.trim().is_empty()
            && self.full.is_none()
            && self.error_message.is_none()
            && self.cards.as_ref().is_none_or(Vec::is_empty)
            && self.content.as_ref().is_none_or(Vec::is_empty)
    }
}

/// `ApplicationToolProgressSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProgress {
    pub progress: f64,
    pub total: Option<f64>,
    pub message: Option<String>,
}

impl ToolProgress {
    /// `toolProgressFraction`.
    pub fn fraction(&self) -> Option<f64> {
        match self.total {
            Some(total) if total > 0.0 => Some((self.progress / total).clamp(0.0, 1.0)),
            _ => None,
        }
    }

    /// `toolProgressText`: `3/10 (30%) · message`, or `3 · message` without a total.
    pub fn text(&self) -> String {
        let amount = match (self.fraction(), self.total) {
            (Some(fraction), Some(total)) => format!(
                "{}/{} ({}%)",
                format_js_number(self.progress),
                format_js_number(total),
                (fraction * 100.0).floor()
            ),
            _ => format_js_number(self.progress),
        };
        match &self.message {
            Some(message) => format!("{amount} · {message}"),
            None => amount,
        }
    }
}

/// Formats a number the way JavaScript's `${n}` does for the common cases (integers without `.0`).
pub fn format_js_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{value:.0}")
    } else {
        format!("{value}")
    }
}

/// The `toolData` fields shared by `ApplicationToolSchema` and the tool events.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolData {
    pub content: Option<Vec<ContentBlock>>,
    /// Set by partial updates of a running tool that reports progress; a later update or the result replaces it.
    pub progress: Option<ToolProgress>,
    /// How every surface draws the call, built on the host from the tool's arguments and result.
    pub display: Option<super::display::ToolDisplay>,
    /// When the call started running (ms since the epoch).
    pub started_at: Option<f64>,
    pub arguments: Option<Value>,
    pub parent_tool_call_id: Option<String>,
    pub message_id: Option<String>,
    pub duration_ms: Option<f64>,
    pub structured_content: Option<Value>,
    pub details: Option<Value>,
    pub usage: Option<Value>,
    pub full: Option<Asset>,
    /// With status `failed`: the tool never ran because its model response failed.
    pub not_run: Option<bool>,
}

/// `ApplicationToolSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub tool_call_id: String,
    pub order: Option<u64>,
    pub tool_name: String,
    pub hint: Option<String>,
    pub text: String,
    pub status: ToolStatus,
    #[serde(flatten)]
    pub data: ToolData,
}

/// `ReceiptSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub status: ReceiptStatus,
    pub message: Option<String>,
    /// A completed Stop: the queued messages it withdrew (guidance first, then follow-ups).
    pub withdrawn: Option<Vec<String>>,
}

/// `ApplicationErrorSchema` (also the `application.error` event).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationError {
    pub id: String,
    pub code: String,
    pub message: String,
}

/// `ApplicationActivitySchema`: a portable session notice.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: String,
    pub kind: String,
    pub at: f64,
    pub text: String,
    pub source: ActivitySource,
    pub entry_id: Option<String>,
    pub data: Option<Value>,
    pub full: Option<Asset>,
    pub full_text: Option<Asset>,
    /// `"failed"` when the activity reports a failure.
    pub outcome: Option<String>,
}

string_enum! {
    /// `ApplicationNoticeLevel`.
    #[derive(Debug, Clone, PartialEq, Eq, Default)]
    pub enum NoticeLevelWire {
        #[default]
        "info" => Info,
        "warning" => Warning,
        "error" => Error,
    }
}

/// `TERMINAL_ROW_ACTIVITY_KINDS` (`terminal-activity.ts`): activity kinds that are transcript rows whatever their data.
const TERMINAL_ROW_ACTIVITY_KINDS: [&str; 2] = ["notice", "bash_execution_update"];

/// `TERMINAL_ROW_CUSTOM_TYPES`: `custom` entries whose line is written for the user.
const TERMINAL_ROW_CUSTOM_TYPES: [&str; 3] = [
    "octocode-turn",
    "octocode-notice-line",
    "octocode-memory-pass",
];

impl Activity {
    /// `isTerminalActivityRow`: a terminal transcript draws this activity as a row (notices, failures, a user shell's
    /// live output, a retry series that did not succeed, a cancelled compaction and the lines features write
    /// for the user); the rest is the web activity log.
    pub fn is_terminal_row(&self) -> bool {
        if self.outcome.as_deref() == Some("failed")
            || TERMINAL_ROW_ACTIVITY_KINDS.contains(&self.kind.as_str())
        {
            return true;
        }
        let field = |name: &str| self.data.as_ref().and_then(|data| data.get(name));
        match self.kind.as_str() {
            // A success shows as the reply itself; a cancel or a final failure says so.
            "auto_retry_end" => field("success").and_then(Value::as_bool) != Some(true),
            // The user's own cancel; a finished compaction shows its summary instead.
            "compaction_end" => field("aborted").and_then(Value::as_bool) == Some(true),
            "custom" => {
                field("privateDataStored").is_none()
                    && field("customType")
                        .and_then(Value::as_str)
                        .is_some_and(|custom| TERMINAL_ROW_CUSTOM_TYPES.contains(&custom))
            }
            _ => false,
        }
    }

    /// The `customType` of a `custom` activity.
    pub fn custom_type(&self) -> Option<&str> {
        self.data
            .as_ref()
            .and_then(|data| data.get("customType"))
            .and_then(Value::as_str)
    }

    /// Whether this is the line a job ends with (`octocode-turn`).
    pub fn is_job_end(&self) -> bool {
        self.custom_type() == Some("octocode-turn")
    }

    /// Whether a job's line reports a plain success: it neither failed nor was cancelled, and left no item open.
    pub fn is_plain_job_end(&self) -> bool {
        let field = |name: &str| self.data.as_ref().and_then(|data| data.get(name));
        self.is_job_end()
            && !matches!(
                field("state").and_then(Value::as_str),
                Some("failed" | "cancelled")
            )
            && !field("open")
                .and_then(Value::as_array)
                .is_some_and(|open| !open.is_empty())
    }

    /// Whether the row stacks with its neighbours as one system block: a terminal row that is a line of text (not a
    /// job's `Done …` line, not a user shell's live output).
    pub fn is_system_line(&self) -> bool {
        self.is_terminal_row() && self.kind != "bash_execution_update" && !self.is_job_end()
    }

    /// Whether the same line twice in a row collapses into one with a count.
    pub fn collapses_repeats(&self) -> bool {
        self.is_system_line()
    }

    /// The host's notice that a model request went quiet (`topic: "model_stall"`): the terminal shows that quiet
    /// itself, so it never draws this one.
    pub fn is_stall_notice(&self) -> bool {
        self.kind == "notice"
            && self
                .data
                .as_ref()
                .and_then(|data| data.get("topic"))
                .and_then(Value::as_str)
                == Some("model_stall")
    }

    /// `applicationNotice`: the notice an activity repeats (`kind == "notice"`), else `None`.
    pub fn notice_level(&self) -> Option<NoticeLevelWire> {
        if self.kind != "notice" {
            return None;
        }
        let level = self
            .data
            .as_ref()
            .and_then(|data| data.get("level"))
            .and_then(Value::as_str);
        Some(match level {
            Some("warning") => NoticeLevelWire::Warning,
            Some("error") => NoticeLevelWire::Error,
            _ => NoticeLevelWire::Info,
        })
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Model, usage, quota (`application-model.ts`)
// ---------------------------------------------------------------------------------------------------------------

/// `ApplicationModelSchema`: the session's selected model.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub provider: String,
    pub id: String,
    pub name: String,
    /// `"text"` and/or `"image"`.
    pub input: Vec<String>,
    pub thinking_level: Option<ThinkingLevel>,
    pub thinking_levels: Option<Vec<ThinkingLevel>>,
    pub billing: Option<Billing>,
    pub kind: Option<ProviderKind>,
}

impl Model {
    /// Whether the model accepts image input.
    pub fn accepts_images(&self) -> bool {
        self.input.iter().any(|input| input == "image")
    }
}

/// `cost` of a model option: list price in US dollars per million tokens.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ModelCost {
    pub input: f64,
    pub output: f64,
}

/// `ApplicationModelOptionSchema`: one model `setModel` accepts. `Default` is for building rows in tests; the wire
/// always names the billing.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub billing: Billing,
    pub cost: Option<ModelCost>,
    pub reasoning: Option<bool>,
    pub context_window: Option<u64>,
    pub kind: Option<ProviderKind>,
    /// What the picker marks the model with: the startup default, new, deprecated.
    #[serde(default)]
    pub badges: Vec<ModelBadge>,
}

string_enum! {
    /// `ApplicationModelBadgeSchema`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ModelBadge {
        /// The model a new chat starts with.
        "default" => StartupDefault,
        "new" => New,
        "deprecated" => Deprecated,
        "off" => Off,
        "needs-key" => NeedsKey,
    }
}

/// `ApplicationUsageSchema`: the session's spend so far (US dollars).
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub metered: f64,
    pub plan_estimate: f64,
    pub unpriced: u64,
    pub context_percent: Option<f64>,
    pub context_window: Option<u64>,
    pub compact_at: Option<u64>,
}

/// `QuotaReadingSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaReading {
    pub provider: String,
    pub window: String,
    pub label: String,
    pub used_fraction: f64,
    pub resets_at: Option<f64>,
    pub kind: QuotaKind,
    pub source: QuotaSource,
    pub observed_at: f64,
}

/// `ApplicationStartupModelSchema`: the model a new chat starts with, and which settings decide it. A `provider`
/// without an `id` starts with that provider's automatic model; neither starts with the automatic choice.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(default)]
pub struct StartupModel {
    pub source: StartupModelSource,
    pub provider: Option<String>,
    pub id: Option<String>,
    #[serde(rename = "thinkingLevel")]
    pub thinking_level: Option<ThinkingLevel>,
}

// ---------------------------------------------------------------------------------------------------------------
// Phase (`application-phase.ts`)
// ---------------------------------------------------------------------------------------------------------------

/// A struct with no fields, for union members that carry only their tag.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
pub struct NoFields {}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PhaseBlocked {
    pub title: String,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PhaseWorking {
    pub activity: Option<String>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PhaseNames {
    pub agents: Vec<String>,
    pub bash: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PhaseWaiting {
    pub agents: u32,
    pub queued: u32,
    pub bash: u32,
    pub external: u32,
    /// The agents and bash jobs behind the counts, as short names.
    pub names: Option<PhaseNames>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PhaseResuming {
    pub label: Option<String>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhaseScheduled {
    pub timers: u32,
    pub id: String,
    pub due_at: Option<f64>,
    pub label: Option<String>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct PhaseStopped {
    pub open: Vec<String>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PhaseFailed {
    pub error: String,
    pub open: Option<Vec<String>>,
    /// The phase in the words a line shows, without a countdown (host-composed).
    pub words: Option<String>,
}

tagged_union! {
    /// `ApplicationPhaseSchema`: what the session is doing from the user's side.
    #[derive(Debug, Clone, PartialEq)]
    pub enum Phase, raw RawPhase, tag "state" {
        "blocked" => Blocked(PhaseBlocked),
        "working" => Working(PhaseWorking),
        "waiting" => Waiting(PhaseWaiting),
        "resuming" => Resuming(PhaseResuming),
        "scheduled" => Scheduled(PhaseScheduled),
        "stopped" => Stopped(PhaseStopped),
        "failed" => Failed(PhaseFailed),
        "done" => Done(NoFields),
        "idle" => Idle(NoFields),
    }
}

impl Phase {
    /// The words the host composed for this phase (`phaseWords`); `None` for a phase with none.
    pub fn words(&self) -> Option<&str> {
        match self {
            Self::Blocked(phase) => phase.words.as_deref(),
            Self::Working(phase) => phase.words.as_deref(),
            Self::Waiting(phase) => phase.words.as_deref(),
            Self::Resuming(phase) => phase.words.as_deref(),
            Self::Scheduled(phase) => phase.words.as_deref(),
            Self::Stopped(phase) => phase.words.as_deref(),
            Self::Failed(phase) => phase.words.as_deref(),
            Self::Done(_) | Self::Idle(_) | Self::Unknown { .. } => None,
        }
        .filter(|words| !words.is_empty())
    }

    /// `isPendingApplicationPhase`: no run is active but work or a wake will continue the job.
    pub fn is_pending(&self) -> bool {
        matches!(
            self,
            Self::Waiting(_) | Self::Resuming(_) | Self::Scheduled(_)
        )
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Questions (`question.ts`) and the awaiting dialog (`application-awaiting.ts`)
// ---------------------------------------------------------------------------------------------------------------

/// A quoted body under a question (`body`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionBody {
    pub text: String,
    pub label: Option<String>,
    pub collapsible: Option<bool>,
    pub preview_lines: Option<u32>,
}

/// One line of the details block (`details[]` on awaiting, `notes[]` on a question).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Note {
    pub text: String,
    pub tone: NoteTone,
}

/// `QuestionOptionSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub recommended: Option<bool>,
    /// `"danger"`.
    pub tone: Option<String>,
    pub role: Option<OptionRole>,
}

/// The write-in row of a question (`writeIn`), or `false` for none.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum WriteIn {
    Row(WriteInRow),
    Flag(bool),
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct WriteInRow {
    pub label: String,
    pub title: String,
    pub placeholder: Option<String>,
}

/// `QuestionSchema.approval`: the action the person is asked to allow.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionApproval {
    pub tool_call_id: Option<String>,
    pub tool_name: Option<String>,
    pub action: Option<String>,
    pub targets: Vec<String>,
}

/// `QuestionSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: QuestionType,
    pub question: String,
    pub header: Option<String>,
    #[serde(default)]
    pub meta: Vec<String>,
    pub body: Option<QuestionBody>,
    #[serde(default)]
    pub notes: Vec<Note>,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    pub write_in: Option<WriteIn>,
    pub timeout_seconds: Option<u32>,
    pub approval: Option<QuestionApproval>,
}

impl Question {
    /// The write-in row, if the question offers one.
    pub fn write_in_row(&self) -> Option<&WriteInRow> {
        match &self.write_in {
            Some(WriteIn::Row(row)) => Some(row),
            _ => None,
        }
    }
}

/// `ReplySchema`: the answer to one question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Reply {
    Cancelled {
        id: String,
        cancelled: CancelReason,
    },
    Answer {
        id: String,
        picks: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        auto: Option<bool>,
    },
}

/// `optionInfo[]` on awaiting: what each option does.
#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
pub struct OptionInfo {
    pub description: Option<String>,
    pub recommended: Option<bool>,
    pub danger: Option<bool>,
}

/// `AwaitingSchema`: a blocking dialog the run waits on.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Awaiting {
    pub kind: AwaitingKind,
    pub title: Option<String>,
    pub question: Option<String>,
    /// Without an id only the terminal can answer (the client shows it read-only).
    pub id: Option<String>,
    /// The choices `answer{choice}` accepts, verbatim. Empty for a typed-questions dialog.
    #[serde(default)]
    pub options: Vec<String>,
    pub allows_text: Option<bool>,
    #[serde(default)]
    pub meta: Vec<String>,
    pub body: Option<QuestionBody>,
    #[serde(default)]
    pub details: Vec<Note>,
    #[serde(default)]
    pub option_info: Vec<OptionInfo>,
    /// Typed questions: answer with `replies`, one per question id, picks by option id.
    pub questions: Option<Vec<Question>>,
    pub timeout_seconds: Option<u32>,
    /// The option that opens a free-text step instead of answering at once.
    pub write_in: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot, events, frames
// ---------------------------------------------------------------------------------------------------------------

/// `ApplicationSnapshotSchema`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default)]
    pub activities: Vec<Activity>,
    pub activity_before: Option<String>,
    pub has_more_activities: Option<bool>,
    pub model: Option<Model>,
    #[serde(default)]
    pub errors: Vec<ApplicationError>,
    #[serde(default)]
    pub tools: Vec<Tool>,
    pub status: Option<SessionStatus>,
    pub status_detail: Option<String>,
    /// When `status` ends on its own (ms since the epoch).
    pub status_until: Option<f64>,
    /// With `status: retrying`: which retry it is.
    pub status_retry: Option<SessionRetry>,
    /// With `status: compacting`: the compaction's reason and progress.
    pub status_compaction: Option<SessionCompaction>,
    pub awaiting: Option<Awaiting>,
    /// Absent until the host publishes one.
    pub phase: Option<Phase>,
    pub job_started_at: Option<f64>,
    pub session_id: String,
    pub run_id: Option<String>,
    pub messages: Vec<Message>,
    pub streaming: bool,
    pub steering: Vec<String>,
    pub follow_up: Vec<String>,
    pub receipts: Vec<Receipt>,
    pub capabilities: Vec<Capability>,
    pub usage: Option<Usage>,
    #[serde(default)]
    pub quota: Vec<QuotaReading>,
    #[serde(default)]
    pub models: Vec<ModelOption>,
    /// The model a new chat starts with; absent for a session without settings.
    pub startup_model: Option<StartupModel>,
}

/// `message.delta.block`: how an append-only delta extends one text or thinking block.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct BlockAppend {
    pub index: usize,
    /// The block's displayed text length (UTF-16 code units) before the append; a mismatch means resync.
    pub length: usize,
    pub full: Option<Asset>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ModelEvent {
    pub model: Option<Model>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ActivityEvent {
    pub activity: Activity,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetEvent {
    pub messages: Vec<Message>,
    pub tools: Vec<Tool>,
    #[serde(default)]
    pub errors: Vec<ApplicationError>,
    #[serde(default)]
    pub activities: Vec<Activity>,
    pub activity_before: Option<String>,
    pub has_more_activities: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MessageEvent {
    pub message: Message,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaEvent {
    pub message_id: String,
    pub delta: String,
    /// Append-only form: `delta` extends `content[index]`; `text`, `content` and `full` are omitted.
    pub block: Option<BlockAppend>,
    pub text: Option<String>,
    /// Authoritative ordered blocks, including reasoning and non-text updates.
    pub content: Option<Vec<ContentBlock>>,
    pub full: Option<Asset>,
}

/// `tool.started` / `tool.progress` / `tool.completed`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolEvent {
    pub tool_call_id: String,
    pub tool_name: String,
    pub order: Option<u64>,
    pub hint: Option<String>,
    pub text: Option<String>,
    pub failed: Option<bool>,
    #[serde(flatten)]
    pub data: ToolData,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStartedEvent {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSettledEvent {
    pub run_id: String,
    pub aborted: bool,
    /// How the run ended beyond its messages; absent from an older host.
    pub outcome: Option<RunOutcome>,
}

/// `ApplicationRunOutcomeSchema`: why a run failed or was cut off for good, and a warning about a run that still
/// produced its result.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub status: RunOutcomeStatus,
    pub error_message: Option<String>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueEvent {
    pub steering: Vec<String>,
    pub follow_up: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct StatusEvent {
    pub status: SessionStatus,
    pub detail: Option<String>,
    pub until: Option<f64>,
    /// With `retrying`: which retry it is.
    pub retry: Option<SessionRetry>,
    /// With `compacting`: the compaction's reason and progress.
    pub compaction: Option<SessionCompaction>,
}

/// `SessionRetrySchema`: which retry a `retrying` status is.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SessionRetry {
    /// `attempt` | `offline` | `cooldown`.
    pub kind: String,
    /// `attempt`: the next attempt; `offline`: the failures so far.
    pub attempt: Option<u32>,
    /// `attempt`: the most attempts (0 when unbounded).
    pub max: Option<u32>,
    /// The retry's name as a row shows it (`Retrying (2/5)`); Rust appends only the live countdown.
    pub label: Option<String>,
}

/// `SessionCompactionSchema`: a running compaction's reason and, once its summary streams, how long it has run and
/// how many characters arrived.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCompaction {
    pub reason: CompactionReasonWire,
    pub elapsed_ms: Option<f64>,
    pub received_chars: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct AwaitingEvent {
    /// The blocking dialog now open; absent when none is.
    pub awaiting: Option<Awaiting>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhaseEvent {
    pub phase: Phase,
    pub job_started_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ReceiptEvent {
    pub receipt: Receipt,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct UsageEvent {
    pub usage: Usage,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct QuotaEvent {
    pub quota: Vec<QuotaReading>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsEvent {
    pub models: Vec<ModelOption>,
    /// The startup default as it is now.
    pub startup_model: Option<StartupModel>,
}

tagged_union! {
    /// `ApplicationEventSchema`.
    #[derive(Debug, Clone, PartialEq)]
    pub enum ApplicationEvent, raw RawApplicationEvent, tag "type" {
        "application.error" => ApplicationError(ApplicationError),
        "session.model" => SessionModel(ModelEvent),
        "session.activity" => SessionActivity(ActivityEvent),
        "session.reset" => SessionReset(ResetEvent),
        "message.started" => MessageStarted(MessageEvent),
        "message.completed" => MessageCompleted(MessageEvent),
        "message.delta" => MessageDelta(DeltaEvent),
        "tool.started" => ToolStarted(ToolEvent),
        "tool.progress" => ToolProgress(ToolEvent),
        "tool.completed" => ToolCompleted(ToolEvent),
        "run.started" => RunStarted(RunStartedEvent),
        "run.settled" => RunSettled(RunSettledEvent),
        "queue.changed" => QueueChanged(QueueEvent),
        "session.status" => SessionStatus(StatusEvent),
        "session.awaiting" => SessionAwaiting(AwaitingEvent),
        "session.phase" => SessionPhase(PhaseEvent),
        "command.receipt" => CommandReceipt(ReceiptEvent),
        "session.usage" => SessionUsage(UsageEvent),
        "session.quota" => SessionQuota(QuotaEvent),
        "session.models" => SessionModels(ModelsEvent),
    }
}

/// `snapshot` frame.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFrame {
    pub protocol_version: u32,
    pub cursor: Cursor,
    pub at: f64,
    pub snapshot: Snapshot,
}

/// `event` frame.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventFrame {
    pub protocol_version: u32,
    pub cursor: Cursor,
    pub at: f64,
    /// Inclusive first sequence represented by a coalesced delta.
    pub from_sequence: Option<u64>,
    pub event: ApplicationEvent,
}

/// `resumed` frame.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumedFrame {
    pub protocol_version: u32,
    pub cursor: Cursor,
    pub at: f64,
}

string_enum! {
    /// `resync.reason`.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum ResyncReason {
        "overflow" => Overflow,
        "session-changed" => SessionChanged,
    }
}

/// `resync` frame: the host dropped events for this client; a fresh snapshot follows a reconnect.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResyncFrame {
    pub protocol_version: u32,
    pub cursor: Cursor,
    pub at: f64,
    pub reason: ResyncReason,
}

// ---------------------------------------------------------------------------------------------------------------
// Commands (client -> host, inside `app{id, command}`)
// ---------------------------------------------------------------------------------------------------------------

/// `ApplicationCommandSchema`: every command carries `id` and `sessionId`. `Deserialize` is for the fixture round
/// trip (`crates/octocode-tui/WIRE.md` 6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationCommand {
    pub id: String,
    pub session_id: String,
    #[serde(flatten)]
    pub body: CommandBody,
}

/// The action-specific part of an `ApplicationCommand`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CommandBody {
    Abort {
        run_id: String,
    },
    /// `persist`: also save the model as the startup default, in `scope` (global when absent).
    SetModel {
        provider: String,
        model_id: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        persist: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
    },
    /// `persist`: also save the level as the startup default, in `scope` (`global` when absent, `project`, or `model`
    /// for the current model only).
    SetThinking {
        level: ThinkingLevel,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        persist: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
    },
}

/// The `length` the contract measures: JavaScript string length (UTF-16 code units).
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}
