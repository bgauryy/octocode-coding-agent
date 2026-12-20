//! The plain-words action line: what the run is doing, derived from the transcript when the host sent no words.

use super::*;

/// The derived action words, and whether they are generic (`Working`, `Thinking`, `Writing`: no running tool names
/// what happens), so a live checklist row may name the action instead.
pub(super) struct LiveAction {
    pub text: String,
    pub generic: bool,
}

/// Plain-words fallback when the host has not sent an explicit `working_message` or `phase.words`: inspects the
/// active turn's cells for running tools, streaming thinking or streaming prose, plus live tool/token count.
pub(super) fn derive_live_action(store: &crate::store::Store) -> LiveAction {
    let generic = |text: &str| LiveAction {
        text: text.to_string(),
        generic: true,
    };
    use crate::protocol::{ContentBlock, ToolStatus};
    use crate::store::transcript::CellBody;

    let cells = store.transcript.cells();
    if cells.is_empty() {
        return generic("Working");
    }
    let turn_start = cells
        .iter()
        .rposition(|cell| matches!(&cell.body, CellBody::Message(msg) if msg.role == "user"))
        .map_or(0, |idx| idx + 1);
    let turn_cells = cells.get(turn_start..).unwrap_or(&[]);
    if turn_cells.is_empty() {
        return generic("Thinking");
    }

    let mut turn_tools = 0u64;
    let mut last_running_tool: Option<&crate::protocol::Tool> = None;
    let mut streamed_chars = 0usize;
    let mut last_stage_thinking = false;
    let mut saw_assistant = false;

    for cell in turn_cells {
        match &cell.body {
            CellBody::Tool(tool) => {
                turn_tools += 1;
                if tool.status == ToolStatus::Running {
                    last_running_tool = Some(tool);
                }
            }
            CellBody::Message(msg) if msg.role == "assistant" => {
                saw_assistant = true;
                if msg.content.as_deref().is_none_or(<[_]>::is_empty) {
                    streamed_chars += msg.text.len();
                    last_stage_thinking = false;
                } else {
                    for block in msg.content.as_deref().unwrap_or(&[]) {
                        match block {
                            ContentBlock::Thinking(t) => {
                                streamed_chars += t.text.len();
                                last_stage_thinking = true;
                            }
                            ContentBlock::Text(t) => {
                                streamed_chars += t.text.len();
                                if !t.text.is_empty() {
                                    last_stage_thinking = false;
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let action = if let Some(tool) = last_running_tool {
        plain_tool_words(tool)
    } else if saw_assistant {
        if last_stage_thinking {
            "Thinking".to_string()
        } else {
            "Writing".to_string()
        }
    } else {
        "Working".to_string()
    };

    let sep = glyphs::set().sep;
    let text = if turn_tools > 0 {
        format!("{action}{sep}{}", crate::text::plural(turn_tools, "tool"))
    } else if streamed_chars > 0 {
        let est_tokens = (streamed_chars as u64).div_ceil(4).max(1);
        format!("{action}{sep}~{} tok", format_tokens(est_tokens))
    } else {
        action
    };
    LiveAction {
        text,
        generic: last_running_tool.is_none(),
    }
}

pub(super) fn plain_tool_words(tool: &crate::protocol::Tool) -> String {
    let display = tool.data.display.as_ref();
    let title = display
        .map(|d| d.title.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&tool.tool_name);
    let subject = display
        .and_then(|d| d.summary.as_deref())
        .filter(|s| !s.is_empty())
        .or_else(|| tool.hint.as_deref().filter(|s| !s.is_empty()))
        .unwrap_or("");
    let lower = title.to_ascii_lowercase();
    let (verb, fallback) = match lower.as_str() {
        "read" | "localfetch" => ("Reading", "Reading files"),
        "bash" => ("Running", "Running command"),
        "edit" | "write" | "file" => ("Editing", "Editing file"),
        "search" | "grep" | "glob" | "localsearch" => ("Searching", "Searching"),
        "agent" => ("Running agent:", "Running subagent"),
        _ => ("", ""),
    };
    if !verb.is_empty() {
        if subject.is_empty() {
            fallback.to_string()
        } else {
            format!("{verb} {subject}")
        }
    } else if subject.is_empty() {
        format!("Running {title}")
    } else {
        format!("{title} {subject}")
    }
}
