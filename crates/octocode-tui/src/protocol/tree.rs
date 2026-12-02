//! `get_tree` response data: the session tree as the bridge sends it (`TerminalTreeDataSchema` in
//! `packages/contracts/src/terminal-responses.ts`), decoded once into typed nodes.
//!
//! The wire form is flat: `{nodes, leafId}`, each node `{entry, label?, labelTimestamp?, parent}` in preorder with
//! `parent` the index of its parent in `nodes` (`null` for a root), so a long session never nests in the JSON.
//! Entries are session entries of many kinds; only the fields the tree view reads are kept. A field of another
//! type than the contract names reads as absent, never as an error, so one odd entry cannot hide the tree.

use serde_json::Value;

/// One tool call of an assistant message, reduced to what the tree row shows.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TreeToolCall {
    pub id: String,
    pub name: String,
    /// `arguments.command`, which a `bash` call shows.
    pub command: String,
    /// The first 41 characters of the arguments as compact JSON: enough to cut at 40 and know it was longer.
    pub args_json: String,
}

/// A message entry's `message`.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TreeMessage {
    pub role: String,
    /// Its `content`: the string, or the `text` blocks joined.
    pub text: String,
    pub stop_reason: String,
    pub error_message: Option<String>,
    pub tool_call_id: String,
    pub tool_name: String,
    /// `bashExecution`'s command.
    pub command: String,
    /// The `toolCall` blocks of its content.
    pub tool_calls: Vec<TreeToolCall>,
}

/// A session entry.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TreeEntry {
    pub id: String,
    /// The entry's `type`: `message`, `custom_message`, `compaction`, `branch_summary`, `label`, ...
    pub kind: String,
    pub message: TreeMessage,
    pub custom_type: String,
    /// A `custom_message`'s `content`, as text.
    pub content: String,
    pub summary: String,
    pub name: String,
    pub model_id: String,
    pub thinking_level: String,
    pub target_id: String,
    /// A `label` entry's label; `None` when it cleared it.
    pub label: Option<String>,
    /// A `context_edit` that drops its target (`replacement: null`) rather than replacing it.
    pub omits: bool,
    pub tokens_before: f64,
}

/// One node: the entry, its label and its place in the tree.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TreeNode {
    pub entry: TreeEntry,
    pub label: Option<String>,
    pub label_timestamp: Option<String>,
    /// Index of the parent in `nodes`, always before this node; `None` for a root.
    pub parent: Option<usize>,
    pub children: Vec<usize>,
}

/// A decoded `get_tree` answer.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TreeData {
    pub nodes: Vec<TreeNode>,
    pub roots: Vec<usize>,
    /// Index of the node whose entry is `leafId`.
    pub leaf: Option<usize>,
}

fn text(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_string)
}

/// The whole text of a message `content` (a string, or its `text` blocks joined).
fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect(),
        _ => String::new(),
    }
}

fn tool_call(block: &Value) -> TreeToolCall {
    let name = text(block.get("name"));
    let arguments = block.get("arguments");
    let command = text(arguments.and_then(|args| args.get("command")));
    let args_json = if name == "bash" {
        String::new()
    } else {
        let empty = Value::Object(serde_json::Map::new());
        serde_json::to_string(arguments.unwrap_or(&empty))
            .unwrap_or_default()
            .chars()
            .take(41)
            .collect()
    };
    TreeToolCall {
        id: text(block.get("id")),
        name,
        command,
        args_json,
    }
}

fn message(value: Option<&Value>) -> TreeMessage {
    let Some(value) = value else {
        return TreeMessage::default();
    };
    let content = value.get("content");
    TreeMessage {
        role: text(value.get("role")),
        text: content_text(content),
        stop_reason: text(value.get("stopReason")),
        error_message: string(value.get("errorMessage")),
        tool_call_id: text(value.get("toolCallId")),
        tool_name: text(value.get("toolName")),
        command: text(value.get("command")),
        tool_calls: content
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("toolCall"))
            .map(tool_call)
            .collect(),
    }
}

fn entry(value: &Value) -> TreeEntry {
    TreeEntry {
        id: text(value.get("id")),
        kind: text(value.get("type")),
        message: message(value.get("message")),
        custom_type: text(value.get("customType")),
        content: content_text(value.get("content")),
        summary: text(value.get("summary")),
        name: text(value.get("name")),
        model_id: text(value.get("modelId")),
        thinking_level: text(value.get("thinkingLevel")),
        target_id: text(value.get("targetId")),
        label: string(value.get("label")),
        omits: value.get("replacement").is_some_and(Value::is_null),
        tokens_before: value
            .get("tokensBefore")
            .and_then(Value::as_f64)
            .unwrap_or(0.0),
    }
}

impl TreeData {
    /// Decodes the flat `{nodes, leafId}` answer. A `parent` that does not come before its node makes that node a
    /// root; an answer without `nodes` is an empty tree.
    pub fn decode(data: &Value) -> Self {
        let mut nodes: Vec<TreeNode> = Vec::new();
        let mut roots = Vec::new();
        let wire = data.get("nodes").and_then(Value::as_array);
        for (index, node) in wire.into_iter().flatten().enumerate() {
            let parent = node
                .get("parent")
                .and_then(Value::as_u64)
                .and_then(|parent| usize::try_from(parent).ok())
                .filter(|parent| *parent < index);
            nodes.push(TreeNode {
                entry: node.get("entry").map(entry).unwrap_or_default(),
                label: string(node.get("label")),
                label_timestamp: string(node.get("labelTimestamp")),
                parent,
                children: Vec::new(),
            });
            match parent {
                Some(parent) => nodes[parent].children.push(index),
                None => roots.push(index),
            }
        }
        let leaf = data
            .get("leafId")
            .and_then(Value::as_str)
            .and_then(|id| nodes.iter().position(|node| node.entry.id == id));
        Self { nodes, roots, leaf }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn decodes_flat_nodes_with_parents_children_leaf_and_typed_fields() {
        let data = json!({
            "leafId": "b",
            "nodes": [
                {"entry": {"id": "a", "type": "message",
                    "message": {"role": "assistant", "stopReason": "toolUse",
                        "content": [{"type": "text", "text": "hi "}, {"type": "text", "text": "there"},
                            {"type": "toolCall", "id": "c1", "name": "bash", "arguments": {"command": "ls"}},
                            {"type": "toolCall", "id": "c2", "name": "read", "arguments": {"path": "x"}}]}},
                    "label": "L", "labelTimestamp": "2024-01-01T00:00:00Z", "parent": null},
                {"entry": {"id": "b", "type": "context_edit", "targetId": "a", "replacement": null,
                    "tokensBefore": 1500}, "parent": 0},
                {"entry": {"id": "c", "type": "label"}, "parent": 7},
            ]
        });
        let tree = TreeData::decode(&data);
        assert_eq!(tree.nodes.len(), 3);
        assert_eq!(tree.roots, vec![0, 2]);
        assert_eq!(tree.leaf, Some(1));
        assert_eq!(tree.nodes[0].children, vec![1]);
        assert_eq!(tree.nodes[1].parent, Some(0));
        assert_eq!(tree.nodes[2].parent, None);
        assert_eq!(tree.nodes[0].label.as_deref(), Some("L"));
        let message = &tree.nodes[0].entry.message;
        assert_eq!(message.text, "hi there");
        assert_eq!(message.tool_calls.len(), 2);
        assert_eq!(message.tool_calls[0].command, "ls");
        assert_eq!(message.tool_calls[1].args_json, r#"{"path":"x"}"#);
        let edit = &tree.nodes[1].entry;
        assert!(edit.omits);
        assert_eq!(edit.target_id, "a");
        assert_eq!(edit.tokens_before, 1500.0);
        assert!(!tree.nodes[2].entry.omits);
    }

    #[test]
    fn the_nested_shape_and_a_missing_leaf_decode_to_an_empty_tree() {
        let nested = json!({"leafId": "a", "tree": [{"entry": {"id": "a", "type": "message"}, "children": []}]});
        let tree = TreeData::decode(&nested);
        assert!(tree.nodes.is_empty() && tree.roots.is_empty() && tree.leaf.is_none());
        let flat = json!({"nodes": [{"entry": {"id": "a"}, "parent": null}], "leafId": "zzz"});
        assert_eq!(TreeData::decode(&flat).leaf, None);
    }
}
