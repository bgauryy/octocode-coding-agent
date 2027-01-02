//! The plain-words action line: what the run is doing, derived from the transcript when the host sent no words.

use super::*;

/// Plain-words fallback when the host has not sent an explicit `working_message` or `phase.words`: inspects the
/// active turn's cells for running tools, streaming thinking or streaming prose, plus live tool/token count.
pub(super) fn derive_live_action(store: &crate::store::Store) -> String {
    use crate::protocol::{ContentBlock, ToolStatus};
    use crate::store::transcript::CellBody;

    let cells = store.transcript.cells();
    if cells.is_empty() {
        return "Working".to_string();
    }
    let turn_start = cells
        .iter()
        .rposition(|cell| matches!(&cell.body, CellBody::Message(msg) if msg.role == "user"))
        .map_or(0, |idx| idx + 1);
    let turn_cells = cells.get(turn_start..).unwrap_or(&[]);
    if turn_cells.is_empty() {
        return "Thinking".to_string();
    }

    let mut turn_tools = 0u64;
    let mut running_tools = 0u64;
    let mut last_running_tool: Option<&crate::protocol::Tool> = None;
    let mut streamed_chars = 0usize;
    let mut last_stage_thinking = false;
    let mut last_tool_call: Option<&str> = None;
    let mut saw_assistant = false;
    let mut empty_tail = false;

    for cell in turn_cells {
        match &cell.body {
            CellBody::Tool(tool) => {
                turn_tools += 1;
                if tool.status == ToolStatus::Running {
                    running_tools += 1;
                    last_running_tool = Some(tool);
                }
            }
            CellBody::Message(msg) if msg.role == "assistant" => {
                saw_assistant = true;
                empty_tail = match msg.content.as_deref().and_then(|c| c.last()) {
                    Some(ContentBlock::Thinking(t)) => {
                        t.redacted == Some(true) || t.text.trim().is_empty()
                    }
                    Some(ContentBlock::Text(t)) => t.text.trim().is_empty(),
                    _ => false,
                };
                if msg.content.as_deref().is_none_or(<[_]>::is_empty) {
                    streamed_chars += msg.text.len();
                    last_stage_thinking = false;
                    last_tool_call = None;
                } else {
                    for block in msg.content.as_deref().unwrap_or(&[]) {
                        match block {
                            ContentBlock::Thinking(t) if t.redacted != Some(true) => {
                                streamed_chars += t.text.len();
                                last_stage_thinking = true;
                                last_tool_call = None;
                            }
                            ContentBlock::Text(t) => {
                                streamed_chars += t.text.len();
                                if !t.text.is_empty() {
                                    last_stage_thinking = false;
                                    last_tool_call = None;
                                }
                            }
                            ContentBlock::ToolCall(tc) => {
                                if turn_tools == 0 {
                                    streamed_chars += tc.name.len() + approx_json_len(&tc.arguments);
                                }
                                last_stage_thinking = false;
                                if !tc.name.is_empty() {
                                    last_tool_call = Some(tc.name.as_str());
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

    // Each running tool's own card names it, so several are only counted, as the host's words do.
    if running_tools > 1 {
        return format!(
            "Working{}{}",
            glyphs::set().sep,
            crate::text::plural(running_tools, "tool")
        );
    }

    let action = if let Some(tool) = last_running_tool {
        plain_tool_words(tool)
    } else if empty_tail {
        return "Working".to_string();
    } else if saw_assistant {
        if last_stage_thinking {
            "Thinking".to_string()
        } else if let Some(name) = last_tool_call {
            format!("Preparing {name}")
        } else {
            "Writing".to_string()
        }
    } else {
        "Working".to_string()
    };

    let sep = glyphs::set().sep;
    if turn_tools > 0 {
        format!("{action}{sep}{}", crate::text::plural(turn_tools, "tool"))
    } else if streamed_chars > 0 {
        let est_tokens = (streamed_chars as u64).div_ceil(4).max(1);
        format!("{action}{sep}~{} tok", format_tokens(est_tokens))
    } else {
        action
    }
}

/// Zero-allocation byte-length estimate of a JSON value for live `~N tok` streaming counters.
fn approx_json_len(value: &serde_json::Value) -> usize {
    use serde_json::Value;
    match value {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(n) => n.as_i64().map_or(8, |v| {
            if v == 0 {
                1
            } else {
                v.unsigned_abs().ilog10() as usize + 1 + usize::from(v < 0)
            }
        }),
        Value::String(s) => s.len(),
        Value::Array(items) => {
            2 + items.len().saturating_sub(1) + items.iter().map(approx_json_len).sum::<usize>()
        }
        Value::Object(map) => {
            2 + map.len().saturating_sub(1)
                + map
                    .iter()
                    .map(|(k, v)| k.len() + 3 + approx_json_len(v))
                    .sum::<usize>()
        }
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
