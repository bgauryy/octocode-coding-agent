use crate::picker::{PickerKind, PickerState, fuzzy_match_files, match_slash_commands};
use crate::protocol::{
    ApplicationEvent, ApplicationMessage, ApplicationTool, AwaitingDialog, ContentBlock, ModelInfo,
    UsageInfo, WireMessage,
};
use crate::theme::Theme;

#[derive(Debug, Clone)]
pub enum ModalState {
    Awaiting {
        dialog: AwaitingDialog,
        selected: usize,
        free_text: String,
    },
    ModelSelector {
        selected: usize,
    },
}

#[derive(Debug, Clone)]
pub struct AppState {
    pub theme: Theme,
    pub session_id: String,
    pub host_version: String,
    pub host_cwd: String,
    pub git_branch: Option<String>,
    pub phase: String,
    pub status_detail: Option<String>,
    pub streaming: bool,
    pub model: Option<ModelInfo>,
    pub models: Vec<ModelInfo>,
    pub usage: Option<UsageInfo>,
    pub modal: Option<ModalState>,
    pub messages: Vec<ApplicationMessage>,
    pub tools: Vec<ApplicationTool>,
    pub steering: Vec<String>,
    pub follow_up: Vec<String>,
    pub notices: Vec<(String, String)>,
    pub input: String,
    pub cursor_byte: usize,
    pub undo_stack: Vec<(String, usize)>,
    pub scroll_from_bottom: u16,
    pub tools_expanded: bool,
    pub search_active: bool,
    pub search_query: String,
    pub workspace_files: Vec<String>,
    pub picker: Option<PickerState>,
    pub mouse_capture: bool,
    pub spinner_tick: usize,
    pub transcript_revision: u64,
    pub connected: bool,
    pub should_quit: bool,
    command_seq: u64,
}

impl AppState {
    pub fn new(theme: Theme, workspace_files: Vec<String>) -> Self {
        Self {
            theme,
            session_id: String::new(),
            host_version: "1.3.0".to_string(),
            host_cwd: std::env::current_dir()
                .map(|p| p.display().to_string())
                .unwrap_or_default(),
            git_branch: None,
            phase: "idle".to_string(),
            status_detail: None,
            streaming: false,
            model: None,
            models: Vec::new(),
            usage: None,
            modal: None,
            messages: Vec::new(),
            tools: Vec::new(),
            steering: Vec::new(),
            follow_up: Vec::new(),
            notices: Vec::new(),
            input: String::new(),
            cursor_byte: 0,
            undo_stack: Vec::new(),
            scroll_from_bottom: 0,
            tools_expanded: false,
            search_active: false,
            search_query: String::new(),
            workspace_files,
            picker: None,
            mouse_capture: true,
            spinner_tick: 0,
            transcript_revision: 0,
            connected: false,
            should_quit: false,
            command_seq: 0,
        }
    }

    /// Returns `(glyph, is_running)` matching Octocode's state-light contract:
    /// running = ◒◐◓◑ spinner, idle/done/error/needs-you = ⏺.
    pub fn state_light(&self) -> &'static str {
        const SPINNER: [&str; 4] = ["◒", "◐", "◓", "◑"];
        if self.is_busy() {
            SPINNER[self.spinner_tick % SPINNER.len()]
        } else {
            "⏺"
        }
    }

    pub fn bump_transcript(&mut self) {
        self.transcript_revision = self.transcript_revision.wrapping_add(1);
    }

    pub fn next_command_id(&mut self) -> String {
        self.command_seq += 1;
        format!("rust-tui-{}", self.command_seq)
    }

    pub fn is_busy(&self) -> bool {
        self.streaming
            || matches!(
                self.phase.as_str(),
                "running" | "streaming" | "thinking" | "tool" | "working"
            )
    }

    pub fn apply_wire(&mut self, msg: WireMessage) {
        match msg {
            WireMessage::HostMeta {
                version,
                cwd,
                git_branch,
            } => {
                if !version.is_empty() {
                    self.host_version = version;
                }
                if !cwd.is_empty() {
                    self.host_cwd = cwd;
                }
                self.git_branch = git_branch;
            }
            WireMessage::Snapshot { snapshot } => {
                self.connected = true;
                self.session_id = snapshot.session_id;
                self.streaming = snapshot.streaming;
                if let Some(p) = snapshot.phase.or(snapshot.status) {
                    self.phase = p;
                } else if self.streaming {
                    self.phase = "running".to_string();
                }
                self.status_detail = snapshot.status_detail;
                self.model = snapshot.model;
                if !snapshot.models.is_empty() {
                    self.models = snapshot.models;
                }
                self.usage = snapshot.usage;
                self.messages = snapshot.messages;
                self.tools = snapshot.tools;
                self.steering = snapshot.steering;
                self.follow_up = snapshot.follow_up;
                self.bump_transcript();
                if let Some(dialog) = snapshot.awaiting {
                    self.modal = Some(ModalState::Awaiting {
                        dialog,
                        selected: 0,
                        free_text: String::new(),
                    });
                }
            }
            WireMessage::Event { event } => {
                self.connected = true;
                self.apply_event(event);
            }
            WireMessage::Receipt { ok, error } => {
                if !ok && let Some(err) = error {
                    self.push_notice("error", err);
                }
            }
            WireMessage::Resumed {} | WireMessage::Heartbeat {} | WireMessage::Unknown => {
                self.connected = true;
            }
        }
    }

    pub fn apply_event(&mut self, event: ApplicationEvent) {
        match event {
            ApplicationEvent::MessageStarted { message }
            | ApplicationEvent::MessageCompleted { message } => {
                if let Some(existing) = self.messages.iter_mut().find(|m| m.id == message.id) {
                    *existing = message;
                } else {
                    self.messages.push(message);
                }
                self.bump_transcript();
            }
            ApplicationEvent::MessageDelta {
                message_id,
                delta,
                block,
                text,
                content,
            } => {
                let idx = if let Some(pos) = self.messages.iter().position(|m| m.id == message_id) {
                    pos
                } else {
                    self.messages.push(ApplicationMessage {
                        id: message_id,
                        role: "assistant".to_string(),
                        content: Vec::new(),
                        text: None,
                        error_message: None,
                    });
                    self.messages.len() - 1
                };
                let msg = &mut self.messages[idx];
                if let Some(full_content) = content {
                    msg.content = full_content;
                } else if let Some(b) = block {
                    while msg.content.len() <= b.index {
                        msg.content.push(ContentBlock::Text {
                            text: String::new(),
                        });
                    }
                    match &mut msg.content[b.index] {
                        ContentBlock::Text { text: t } => t.push_str(&delta),
                        ContentBlock::Thinking { thinking, text: t } => {
                            if let Some(ts) = t {
                                ts.push_str(&delta);
                            } else {
                                thinking.push_str(&delta);
                            }
                        }
                        _ => {}
                    }
                } else if !delta.is_empty() && text.is_none() {
                    if let Some(ContentBlock::Text { text: t }) = msg.content.last_mut() {
                        t.push_str(&delta);
                    } else {
                        msg.content.push(ContentBlock::Text { text: delta });
                    }
                }
                if let Some(full_text) = text {
                    msg.text = Some(full_text);
                }
                self.bump_transcript();
            }
            ApplicationEvent::ToolStarted {
                tool_call_id,
                tool_name,
                hint,
                text,
            } => {
                let tool = ApplicationTool {
                    tool_call_id: tool_call_id.clone(),
                    tool_name,
                    hint,
                    text: text.unwrap_or_default(),
                    status: "running".to_string(),
                    duration_ms: None,
                };
                if let Some(existing) = self
                    .tools
                    .iter_mut()
                    .find(|t| t.tool_call_id == tool_call_id)
                {
                    *existing = tool;
                } else {
                    self.tools.push(tool);
                }
                self.bump_transcript();
            }
            ApplicationEvent::ToolProgress {
                tool_call_id,
                tool_name,
                hint,
                text,
            } => {
                if let Some(existing) = self
                    .tools
                    .iter_mut()
                    .find(|t| t.tool_call_id == tool_call_id)
                {
                    if let Some(h) = hint {
                        existing.hint = Some(h);
                    }
                    if let Some(t) = text {
                        existing.text = t;
                    }
                } else {
                    self.tools.push(ApplicationTool {
                        tool_call_id,
                        tool_name,
                        hint,
                        text: text.unwrap_or_default(),
                        status: "running".to_string(),
                        duration_ms: None,
                    });
                }
                self.bump_transcript();
            }
            ApplicationEvent::ToolCompleted {
                tool_call_id,
                tool_name,
                hint,
                text,
                failed,
                duration_ms,
            } => {
                let status = if failed.unwrap_or(false) {
                    "failed".to_string()
                } else {
                    "completed".to_string()
                };
                if let Some(existing) = self
                    .tools
                    .iter_mut()
                    .find(|t| t.tool_call_id == tool_call_id)
                {
                    existing.status = status;
                    if let Some(h) = hint {
                        existing.hint = Some(h);
                    }
                    if let Some(t) = text {
                        existing.text = t;
                    }
                    existing.duration_ms = duration_ms;
                } else {
                    self.tools.push(ApplicationTool {
                        tool_call_id,
                        tool_name,
                        hint,
                        text: text.unwrap_or_default(),
                        status,
                        duration_ms,
                    });
                }
                self.bump_transcript();
            }
            ApplicationEvent::SessionPhase { phase } => {
                self.phase = phase;
            }
            ApplicationEvent::SessionStatus { status, detail } => {
                self.phase = status;
                self.status_detail = detail;
            }
            ApplicationEvent::SessionModel { model } => {
                self.model = model;
            }
            ApplicationEvent::SessionModels { models } => {
                self.models = models;
            }
            ApplicationEvent::SessionUsage { usage } => {
                self.usage = Some(usage);
            }
            ApplicationEvent::SessionAwaiting { awaiting } => {
                self.modal = awaiting.map(|dialog| ModalState::Awaiting {
                    dialog,
                    selected: 0,
                    free_text: String::new(),
                });
            }
            ApplicationEvent::SessionReset { messages, tools } => {
                self.messages = messages;
                self.tools = tools;
                self.bump_transcript();
            }
            ApplicationEvent::RunStarted {} => {
                self.streaming = true;
                self.phase = "running".to_string();
            }
            ApplicationEvent::RunSettled { aborted } => {
                self.streaming = false;
                self.phase = if aborted {
                    "aborted".to_string()
                } else {
                    "idle".to_string()
                };
            }
            ApplicationEvent::QueueChanged {
                steering,
                follow_up,
            } => {
                self.steering = steering;
                self.follow_up = follow_up;
            }
            ApplicationEvent::ApplicationError { message } => {
                self.push_notice("error", message);
            }
            ApplicationEvent::Other => {}
        }
    }

    pub fn push_notice(&mut self, level: &str, message: String) {
        self.notices.push((level.to_string(), message));
        if self.notices.len() > 20 {
            self.notices.remove(0);
        }
    }

    pub fn last_assistant_text(&self) -> Option<String> {
        for msg in self.messages.iter().rev() {
            if msg.role == "assistant" {
                let mut parts = Vec::new();
                if let Some(t) = &msg.text
                    && !t.is_empty()
                {
                    parts.push(t.clone());
                }
                for block in &msg.content {
                    if let ContentBlock::Text { text } = block
                        && !text.is_empty()
                    {
                        parts.push(text.clone());
                    }
                }
                if !parts.is_empty() {
                    return Some(parts.join("\n"));
                }
            }
        }
        None
    }

    // --- Editor operations (100% local, zero IPC latency) ---

    fn push_undo(&mut self) {
        self.undo_stack.push((self.input.clone(), self.cursor_byte));
        if self.undo_stack.len() > 64 {
            self.undo_stack.remove(0);
        }
    }

    pub fn undo(&mut self) {
        if let Some((prev_input, prev_cursor)) = self.undo_stack.pop() {
            self.input = prev_input;
            self.cursor_byte = prev_cursor.min(self.input.len());
            self.refresh_picker();
        }
    }

    pub fn kill_line(&mut self) {
        if self.cursor_byte == 0 {
            return;
        }
        self.push_undo();
        self.input.drain(..self.cursor_byte);
        self.cursor_byte = 0;
        self.refresh_picker();
    }

    pub fn kill_word(&mut self) {
        if self.cursor_byte == 0 {
            return;
        }
        self.push_undo();
        let before = &self.input[..self.cursor_byte];
        let trimmed = before.trim_end();
        let start = trimmed
            .rfind(|c: char| c.is_whitespace())
            .map(|i| i + 1)
            .unwrap_or(0);
        self.input.drain(start..self.cursor_byte);
        self.cursor_byte = start;
        self.refresh_picker();
    }

    pub fn insert_char(&mut self, c: char) {
        self.push_undo();
        self.input.insert(self.cursor_byte, c);
        self.cursor_byte += c.len_utf8();
        self.refresh_picker();
    }

    pub fn insert_str(&mut self, s: &str) {
        self.push_undo();
        self.input.insert_str(self.cursor_byte, s);
        self.cursor_byte += s.len();
        self.refresh_picker();
    }

    pub fn backspace(&mut self) {
        if self.cursor_byte == 0 {
            return;
        }
        self.push_undo();
        let prev = self.input[..self.cursor_byte]
            .char_indices()
            .next_back()
            .map(|(i, _)| i)
            .unwrap_or(0);
        self.input.drain(prev..self.cursor_byte);
        self.cursor_byte = prev;
        self.refresh_picker();
    }

    pub fn move_left(&mut self) {
        if self.cursor_byte == 0 {
            return;
        }
        self.cursor_byte = self.input[..self.cursor_byte]
            .char_indices()
            .next_back()
            .map(|(i, _)| i)
            .unwrap_or(0);
    }

    pub fn move_right(&mut self) {
        if self.cursor_byte >= self.input.len() {
            return;
        }
        if let Some(c) = self.input[self.cursor_byte..].chars().next() {
            self.cursor_byte += c.len_utf8();
        }
    }

    pub fn take_input(&mut self) -> Option<String> {
        let trimmed = self.input.trim().to_string();
        if trimmed.is_empty() {
            return None;
        }
        self.input.clear();
        self.cursor_byte = 0;
        self.picker = None;
        self.scroll_from_bottom = 0;
        Some(trimmed)
    }

    // --- Autocomplete picker (@ files & / slash commands) ---

    pub fn refresh_picker(&mut self) {
        let prefix = &self.input[..self.cursor_byte];
        if prefix.starts_with('/') && !prefix.contains(char::is_whitespace) {
            let query = &prefix[1..];
            let items = match_slash_commands(query);
            if items.is_empty() {
                self.picker = None;
            } else {
                self.picker = Some(PickerState {
                    kind: PickerKind::Command,
                    trigger_byte: 0,
                    query: query.to_string(),
                    items,
                    selected: 0,
                });
            }
            return;
        }

        if let Some(at_pos) = prefix.rfind('@') {
            let preceded_ok = at_pos == 0
                || prefix[..at_pos]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_whitespace);
            let query = &prefix[at_pos + 1..];
            if preceded_ok && !query.contains(char::is_whitespace) {
                let items = fuzzy_match_files(&self.workspace_files, query, 8);
                if items.is_empty() {
                    self.picker = None;
                } else {
                    self.picker = Some(PickerState {
                        kind: PickerKind::File,
                        trigger_byte: at_pos,
                        query: query.to_string(),
                        items,
                        selected: 0,
                    });
                }
                return;
            }
        }

        self.picker = None;
    }

    pub fn accept_picker(&mut self) -> bool {
        let Some(picker) = self.picker.take() else {
            return false;
        };
        let Some(item) = picker.items.get(picker.selected) else {
            return false;
        };
        self.push_undo();
        self.input
            .replace_range(picker.trigger_byte..self.cursor_byte, &item.insert);
        self.cursor_byte = picker.trigger_byte + item.insert.len();
        true
    }

    pub fn scroll_up(&mut self, lines: u16) {
        self.scroll_from_bottom = self.scroll_from_bottom.saturating_add(lines);
    }

    pub fn scroll_down(&mut self, lines: u16) {
        self.scroll_from_bottom = self.scroll_from_bottom.saturating_sub(lines);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_message_deltas_incrementally() {
        let mut state = AppState::new(Theme::default(), vec![]);
        state.apply_event(ApplicationEvent::MessageDelta {
            message_id: "m1".into(),
            delta: "Hello ".into(),
            block: Some(crate::protocol::DeltaBlock { index: 0 }),
            text: None,
            content: None,
        });
        state.apply_event(ApplicationEvent::MessageDelta {
            message_id: "m1".into(),
            delta: "Ratatui!".into(),
            block: Some(crate::protocol::DeltaBlock { index: 0 }),
            text: None,
            content: None,
        });

        assert_eq!(state.messages.len(), 1);
        match &state.messages[0].content[0] {
            ContentBlock::Text { text } => assert_eq!(text, "Hello Ratatui!"),
            other => panic!("unexpected block: {other:?}"),
        }
    }

    #[test]
    fn editor_handles_utf8_cursor_backspace_and_undo() {
        let mut state = AppState::new(Theme::default(), vec![]);
        state.insert_str("hi 🦀!");
        state.move_left();
        state.backspace();
        assert_eq!(state.input, "hi !");
        state.undo();
        assert_eq!(state.input, "hi 🦀!");
    }

    #[test]
    fn picker_triggers_on_at_and_accepts() {
        let mut state = AppState::new(
            Theme::default(),
            vec!["crates/octocode-tui/src/ui.rs".to_string()],
        );
        state.insert_str("check @ui");
        assert!(state.picker.is_some());
        assert!(state.accept_picker());
        assert_eq!(state.input, "check @crates/octocode-tui/src/ui.rs ");
    }
}
