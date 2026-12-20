//! The session tree (`/tree`): entries of RPC `get_tree` (the bridge's flat `{nodes, leafId}`) with the
//! branch art (`├─ └─ │`, `⊟` foldable, `⊞` folded), `•` on the active path, `[label]`, entry texts by type, the five
//! filters (`app.tree.filter.*`, cycle forward and back), fold and branch jumps (`app.tree.foldOrUp`/`unfoldOrDown`),
//! label timestamps (local time), copy, typed search (every token must occur). A new query or filter drops the folds
//! and keeps the highlighted entry, or its nearest shown ancestor. The selected row takes the `selectedBg` fill.
//! Enter sends `invoke navigateTree [entryId]`; the host asks the branch-summary question itself
//! (`ui.request select`).
//!
//! `app.tree.editLabel` (shift+l) edits the
//! highlighted entry's label in a one-line input under the list (Enter saves, an empty label removes it) with
//! `invoke setEntryLabel [entryId, label | null]`, then fetches the tree again; the rows pan sideways together when the
//! selected entry's text would otherwise start too far right to read (`renderHorizontalViewport`).

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyEvent, KeyEventKind};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::keymap::cmd;
use crate::protocol::{InvokeOp, RpcCommand, TreeData, TreeEntry, TreeNode, TreeToolCall};
use crate::store::{Action, Outgoing, Store};
use crate::text::{civil_local, parse_iso_ms};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Ctx, Hint};
use crate::ui::editor::line::{LineEvent, LineInput};
use crate::ui::{CursorRequest, ViewState};

use super::picker::{
    Entry, PickSource, Select, cap_utf16, hint, inner_width, key_text, move_hint, plain,
};

/// The longest label the host takes (`setEntryLabel`), in UTF-16 code units as its schema counts them.
const MAX_LABEL: usize = 200;

/// The five filters, in cycle order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Filter {
    #[default]
    Default,
    NoTools,
    UserOnly,
    LabeledOnly,
    All,
}

impl Filter {
    const CYCLE: [Self; 5] = [
        Self::Default,
        Self::NoTools,
        Self::UserOnly,
        Self::LabeledOnly,
        Self::All,
    ];

    /// The filter the `treeFilterMode` setting names; an unknown name is the default.
    fn from_setting(mode: &str) -> Self {
        match mode {
            "no-tools" => Self::NoTools,
            "user-only" => Self::UserOnly,
            "labeled-only" => Self::LabeledOnly,
            "all" => Self::All,
            _ => Self::Default,
        }
    }

    /// The title suffix that names the filter.
    fn suffix(self) -> &'static str {
        match self {
            Self::Default => "",
            Self::NoTools => " [no-tools]",
            Self::UserOnly => " [user]",
            Self::LabeledOnly => " [labeled]",
            Self::All => " [all]",
        }
    }

    fn step(self, forward: bool) -> Self {
        let at = Self::CYCLE
            .iter()
            .position(|mode| *mode == self)
            .unwrap_or(0);
        let next = if forward {
            at + 1
        } else {
            at + Self::CYCLE.len() - 1
        };
        Self::CYCLE[next % Self::CYCLE.len()]
    }
}

/// Entries in display order: the branch holding the active leaf first at every fork.
fn order(tree: &TreeData) -> Vec<usize> {
    let mut has_active = vec![false; tree.nodes.len()];
    if let Some(leaf) = tree.leaf {
        has_active[leaf] = true;
    }
    for index in (0..tree.nodes.len()).rev() {
        if has_active[index]
            && let Some(parent) = tree.nodes[index].parent
        {
            has_active[parent] = true;
        }
    }
    let prioritise = |ids: &[usize]| -> Vec<usize> {
        let mut out: Vec<usize> = ids.iter().copied().filter(|id| has_active[*id]).collect();
        out.extend(ids.iter().copied().filter(|id| !has_active[*id]));
        out
    };
    let mut out = Vec::with_capacity(tree.nodes.len());
    let mut stack: Vec<usize> = prioritise(&tree.roots).into_iter().rev().collect();
    while let Some(index) = stack.pop() {
        out.push(index);
        stack.extend(prioritise(&tree.nodes[index].children).into_iter().rev());
    }
    out
}

fn active_path(tree: &TreeData) -> HashSet<usize> {
    let mut path = HashSet::new();
    let mut at = tree.leaf;
    while let Some(index) = at {
        if !path.insert(index) {
            break;
        }
        at = tree.nodes[index].parent;
    }
    path
}

/// The whole text of a message entry: the host sends a typed line without the event loop's provenance header.
fn message_content(entry: &TreeEntry) -> String {
    entry.message.text.clone()
}

/// The text of a message entry, cut to 200 characters (`extractContent`).
fn message_snippet(entry: &TreeEntry) -> String {
    message_content(entry).chars().take(200).collect()
}

/// The text of a `custom_message`, cut to 200 characters (`extractContent`).
fn content_text(entry: &TreeEntry) -> String {
    entry.content.chars().take(200).collect()
}

/// `text` cut to `max` characters with `…` when it was longer.
fn cut(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().nth(max).is_some() {
        out.push_str(glyphs::set().ellipsis);
    }
    out
}

/// A tool call as a tool result's row shows it (`formatToolCall`): `[bash: command]`, else `[name: {args}]`.
fn format_tool_call(call: &TreeToolCall) -> String {
    if call.name == "bash" {
        let flat = call.command.replace(['\n', '\t'], " ");
        return format!("[bash: {}]", cut(flat.trim(), 50));
    }
    format!("[{}: {}]", call.name, cut(&call.args_json, 40))
}

/// Tool calls of assistant messages by call id, as `formatToolCall` shows them.
fn tool_calls(tree: &TreeData) -> HashMap<String, String> {
    let mut calls = HashMap::new();
    for node in &tree.nodes {
        if node.entry.message.role != "assistant" {
            continue;
        }
        for call in &node.entry.message.tool_calls {
            calls.insert(call.id.clone(), plain(&format_tool_call(call)));
        }
    }
    calls
}

/// The text a search matches (labels, roles, contents), lowercased.
fn searchable(node: &TreeNode) -> String {
    let entry = &node.entry;
    let mut parts: Vec<String> = Vec::new();
    if let Some(label) = &node.label {
        parts.push(label.clone());
    }
    match entry.kind.as_str() {
        "message" => {
            let role = entry.message.role.as_str();
            parts.push(role.to_string());
            parts.push(message_snippet(entry));
            if role == "bashExecution" && !entry.message.command.is_empty() {
                parts.push(entry.message.command.clone());
            }
        }
        "custom_message" => {
            parts.push(entry.custom_type.clone());
            parts.push(content_text(entry));
        }
        "compaction" => parts.push("compaction".to_string()),
        "branch_summary" => {
            parts.push("branch summary".to_string());
            parts.push(entry.summary.clone());
        }
        "session_info" => {
            parts.push("title".to_string());
            parts.push(entry.name.clone());
        }
        "model_change" => {
            parts.push("model".to_string());
            parts.push(entry.model_id.clone());
        }
        "thinking_level_change" => {
            parts.push("thinking".to_string());
            parts.push(entry.thinking_level.clone());
        }
        "custom" => {
            parts.push("custom".to_string());
            parts.push(entry.custom_type.clone());
        }
        "label" => {
            parts.push("label".to_string());
            parts.push(entry.label.clone().unwrap_or_default());
        }
        "context_edit" => {
            parts.push("context edit".to_string());
            parts.push(if entry.omits { "omit" } else { "replace" }.to_string());
            parts.push(entry.target_id.clone());
        }
        _ => {}
    }
    parts.join(" ").to_lowercase()
}

/// Whether the node survives the hidden-entry rules, the filter and the search tokens.
fn passes(
    node: &TreeNode,
    leaf: Option<usize>,
    index: usize,
    filter: Filter,
    tokens: &[String],
) -> bool {
    let entry = &node.entry;
    let kind = entry.kind.as_str();
    if kind == "usage" {
        return false;
    }
    let is_leaf = leaf == Some(index);
    let role = entry.message.role.as_str();
    if kind == "message" && role == "assistant" && !is_leaf {
        let has_text = !message_snippet(entry).trim().is_empty();
        let stop = entry.message.stop_reason.as_str();
        let errored = !stop.is_empty() && stop != "stop" && stop != "toolUse";
        if !has_text && !errored {
            return false;
        }
    }
    let settings = matches!(
        kind,
        "label"
            | "context_edit"
            | "custom"
            | "model_change"
            | "thinking_level_change"
            | "session_info"
    );
    let passes_filter = match filter {
        Filter::UserOnly => kind == "message" && role == "user",
        Filter::NoTools => !settings && !(kind == "message" && role == "toolResult"),
        Filter::LabeledOnly => node.label.is_some(),
        Filter::All => true,
        Filter::Default => !settings,
    };
    if !passes_filter {
        return false;
    }
    if tokens.is_empty() {
        return true;
    }
    let text = searchable(node);
    tokens.iter().all(|token| text.contains(token.as_str()))
}

/// Indentation and connectors of the visible entries (`recalculateVisualStructure`).
#[derive(Debug, Clone, Default)]
struct Layout {
    indent: usize,
    connector: bool,
    last: bool,
    gutters: Vec<(usize, bool)>,
    virtual_root_child: bool,
}

struct Visible {
    /// Entries in display order, with their layout.
    entries: Vec<(usize, Layout)>,
    parent: HashMap<usize, Option<usize>>,
    children: HashMap<Option<usize>, Vec<usize>>,
    multiple_roots: bool,
}

fn structure(tree: &TreeData, shown: &[usize]) -> Visible {
    let ids: HashSet<usize> = shown.iter().copied().collect();
    let mut parent = HashMap::new();
    let mut children: HashMap<Option<usize>, Vec<usize>> = HashMap::new();
    for index in shown {
        let mut at = tree.nodes[*index].parent;
        let mut seen = 0usize;
        while let Some(candidate) = at {
            if ids.contains(&candidate) || seen > tree.nodes.len() {
                break;
            }
            at = tree.nodes[candidate].parent;
            seen += 1;
        }
        let found = at.filter(|candidate| ids.contains(candidate));
        parent.insert(*index, found);
        children.entry(found).or_default().push(*index);
    }
    let roots = children.get(&None).cloned().unwrap_or_default();
    let multiple_roots = roots.len() > 1;
    let mut layouts: HashMap<usize, Layout> = HashMap::new();
    type Item = (usize, usize, bool, bool, bool, Vec<(usize, bool)>, bool);
    let mut stack: Vec<Item> = Vec::new();
    for (position, root) in roots.iter().enumerate().rev() {
        let last = position == roots.len() - 1;
        stack.push((
            *root,
            usize::from(multiple_roots),
            multiple_roots,
            multiple_roots,
            last,
            Vec::new(),
            multiple_roots,
        ));
    }
    while let Some((index, indent, just_branched, connector, last, gutters, virtual_root_child)) =
        stack.pop()
    {
        let kids = children.get(&Some(index)).cloned().unwrap_or_default();
        let branches = kids.len() > 1;
        let child_indent = if branches || (just_branched && indent > 0) {
            indent + 1
        } else {
            indent
        };
        let shown_connector = connector && !virtual_root_child;
        let display_indent = if multiple_roots {
            indent.saturating_sub(1)
        } else {
            indent
        };
        let position = display_indent.saturating_sub(1);
        let mut child_gutters = gutters.clone();
        if shown_connector {
            child_gutters.push((position, !last));
        }
        layouts.insert(
            index,
            Layout {
                indent,
                connector,
                last,
                gutters,
                virtual_root_child,
            },
        );
        for (position, kid) in kids.iter().enumerate().rev() {
            stack.push((
                *kid,
                child_indent,
                branches,
                branches,
                position == kids.len() - 1,
                child_gutters.clone(),
                false,
            ));
        }
    }
    let entries = shown
        .iter()
        .filter_map(|index| layouts.remove(index).map(|layout| (*index, layout)))
        .collect();
    Visible {
        entries,
        parent,
        children,
        multiple_roots,
    }
}

impl Visible {
    fn foldable(&self, index: usize) -> bool {
        let Some(kids) = self.children.get(&Some(index)) else {
            return false;
        };
        if kids.is_empty() {
            return false;
        }
        match self.parent.get(&index).copied().flatten() {
            None => true,
            Some(parent) => self
                .children
                .get(&Some(parent))
                .is_some_and(|siblings| siblings.len() > 1),
        }
    }

    /// The entry a branch jump lands on (`findBranchSegmentStart`).
    fn segment_start(&self, from: usize, down: bool, position_of: &HashMap<usize, usize>) -> usize {
        let mut current = from;
        if down {
            loop {
                let kids = self
                    .children
                    .get(&Some(current))
                    .cloned()
                    .unwrap_or_default();
                match kids.len() {
                    0 => return current,
                    1 => current = kids[0],
                    _ => return kids[0],
                }
            }
        }
        let selected_position = position_of.get(&from).copied().unwrap_or(0);
        loop {
            let Some(parent) = self.parent.get(&current).copied().flatten() else {
                return current;
            };
            let siblings = self.children.get(&Some(parent)).map_or(0, Vec::len);
            if siblings > 1 && position_of.get(&current).copied().unwrap_or(0) < selected_position {
                return current;
            }
            current = parent;
        }
    }
}

/// The label timestamp in local time (`formatLabelTimestamp`): `HH:MM` today, `M/D HH:MM` this year,
/// `YY/M/D HH:MM` before.
fn label_time(timestamp: &str, now_ms: f64) -> Option<String> {
    let at = civil_local(parse_iso_ms(timestamp)?);
    let now = civil_local(now_ms);
    let time = format!("{:02}:{:02}", at.hour, at.minute);
    Some(
        if (at.year, at.month, at.day) == (now.year, now.month, now.day) {
            time
        } else if at.year == now.year {
            format!("{}/{} {time}", at.month, at.day)
        } else {
            format!(
                "{:02}/{}/{} {time}",
                at.year.rem_euclid(100),
                at.month,
                at.day
            )
        },
    )
}

#[derive(Default)]
pub struct TreeSource {
    filter: Filter,
    folded: HashSet<usize>,
    label_times: bool,
    select: Option<Select>,
    /// The label being typed, for the entry at this node index.
    labeling: Option<(usize, RefCell<LineInput>)>,
    area_width: Cell<u16>,
}

impl TreeSource {
    /// A tree that opens with the filter the host's `treeFilterMode` setting names.
    pub fn new(store: &Store) -> Self {
        Self {
            filter: Filter::from_setting(&store.session.meta.settings.tree_filter_mode),
            ..Self::default()
        }
    }

    /// The display rows: entries after the filter and search, with folded subtrees hidden.
    fn view(&self, tree: &TreeData, query: &str) -> (Visible, Vec<usize>) {
        let tokens: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        let shown: Vec<usize> = order(tree)
            .into_iter()
            .filter(|index| passes(&tree.nodes[*index], tree.leaf, *index, self.filter, &tokens))
            .collect();
        let visible = structure(tree, &shown);
        let mut hidden: HashSet<usize> = HashSet::new();
        let mut rows = Vec::with_capacity(visible.entries.len());
        for (index, _) in &visible.entries {
            let parent = visible.parent.get(index).copied().flatten();
            let inside_fold = parent.is_some_and(|parent| {
                hidden.contains(&parent)
                    || self.folded.contains(&parent) && visible.foldable(parent)
            });
            if inside_fold {
                hidden.insert(*index);
            } else {
                rows.push(*index);
            }
        }
        (visible, rows)
    }

    fn entry_spans(
        ctx: &Ctx<'_>,
        node: &TreeNode,
        calls: &HashMap<String, String>,
    ) -> Vec<Span<'static>> {
        let theme = ctx.theme;
        let entry = &node.entry;
        let styled = |text: String, token: Token| Span::styled(text, theme.style(token));
        match entry.kind.as_str() {
            "message" => {
                let message = &entry.message;
                let text = plain(&message_snippet(entry));
                match message.role.as_str() {
                    "user" => vec![
                        styled("user: ".into(), Token::Accent),
                        styled(text, Token::Text),
                    ],
                    "assistant" => {
                        let head = styled("assistant: ".into(), Token::Success);
                        if !text.is_empty() {
                            vec![head, styled(text, Token::Text)]
                        } else if message.stop_reason == "aborted" {
                            vec![head, styled("(aborted)".into(), Token::Muted)]
                        } else if let Some(error) = &message.error_message {
                            let error: String = plain(error).chars().take(80).collect();
                            vec![head, styled(error, Token::Error)]
                        } else {
                            vec![head, styled("(no content)".into(), Token::Muted)]
                        }
                    }
                    "toolResult" => {
                        let shown =
                            calls
                                .get(&message.tool_call_id)
                                .cloned()
                                .unwrap_or_else(|| {
                                    let name = plain(&message.tool_name);
                                    format!("[{}]", if name.is_empty() { "tool" } else { &name })
                                });
                        vec![styled(shown, Token::Muted)]
                    }
                    "bashExecution" => {
                        let command = plain(&message.command);
                        vec![styled(format!("[bash]: {command}"), Token::Dim)]
                    }
                    other => vec![styled(format!("[{}]", plain(other)), Token::Dim)],
                }
            }
            "custom_message" => vec![
                styled(
                    format!("[{}]: ", plain(&entry.custom_type)),
                    Token::CustomMessageLabel,
                ),
                styled(plain(&content_text(entry)), Token::Text),
            ],
            "compaction" => vec![styled(
                format!(
                    "[compaction: {}k tokens]",
                    (entry.tokens_before / 1000.0).round()
                ),
                Token::BorderAccent,
            )],
            "branch_summary" => vec![
                styled("[branch summary]: ".into(), Token::Warning),
                styled(plain(&entry.summary), Token::Text),
            ],
            "model_change" => vec![styled(
                format!("[model: {}]", plain(&entry.model_id)),
                Token::Dim,
            )],
            "thinking_level_change" => vec![styled(
                format!("[thinking: {}]", plain(&entry.thinking_level)),
                Token::Dim,
            )],
            "custom" => vec![styled(
                format!("[custom: {}]", plain(&entry.custom_type)),
                Token::Dim,
            )],
            "context_edit" => vec![styled(
                format!(
                    "[context {}: {}]",
                    if entry.omits { "omit" } else { "replace" },
                    plain(&entry.target_id)
                ),
                Token::Dim,
            )],
            "label" => {
                let label = entry.label.as_deref().map(plain);
                vec![styled(
                    format!("[label: {}]", label.unwrap_or_else(|| "(cleared)".into())),
                    Token::Dim,
                )]
            }
            "session_info" => {
                let name = plain(&entry.name);
                vec![styled(
                    format!(
                        "[title: {}]",
                        if name.is_empty() {
                            "empty".to_string()
                        } else {
                            name
                        }
                    ),
                    Token::Dim,
                )]
            }
            _ => Vec::new(),
        }
    }
}

/// The text the copy key copies for an entry (`getEntryCopyText`); `None` when it has none worth copying.
fn copy_text(node: &TreeNode) -> Option<String> {
    let entry = &node.entry;
    let message = &entry.message;
    let text = match entry.kind.as_str() {
        "message" if message.role == "bashExecution" => message.command.clone(),
        "message" => {
            let text = message_content(entry);
            if text.is_empty() && message.role == "assistant" {
                message.error_message.clone().unwrap_or_default()
            } else {
                text
            }
        }
        "custom_message" => entry.content.clone(),
        "compaction" | "branch_summary" => entry.summary.clone(),
        _ => String::new(),
    };
    (!text.trim().is_empty()).then_some(text)
}

/// A help item's keys (`formatHelpKeys`): the first key of each command, a shared modifier written once
/// (`ctrl+d/t/u`), arrows as glyphs.
fn help_keys(store: &Store, commands: &[&str]) -> String {
    let keys: Vec<String> = commands
        .iter()
        .filter_map(|command| {
            store
                .keymap
                .bindings()
                .iter()
                .find(|b| b.command == *command)
        })
        .filter_map(|binding| binding.specs.first().cloned())
        .collect();
    if keys.is_empty() {
        return String::new();
    }
    let split = |key: &str| -> (String, String) {
        match key.rfind('+') {
            Some(at) => (key[..=at].to_string(), key[at + 1..].to_string()),
            None => (String::new(), key.to_string()),
        }
    };
    let compact = if keys.len() == 1 {
        keys[0].clone()
    } else {
        let parts: Vec<(String, String)> = keys.iter().map(|key| split(key)).collect();
        let prefix = parts[0].0.clone();
        if !prefix.is_empty() && parts.iter().all(|(own, _)| *own == prefix) {
            format!(
                "{prefix}{}",
                parts
                    .iter()
                    .map(|(_, suffix)| suffix.as_str())
                    .collect::<Vec<_>>()
                    .join("/")
            )
        } else {
            keys.join("/")
        }
    };
    crate::keymap::format_key_text(&compact, store.keymap.platform())
        .split('/')
        .map(|key| {
            key.split('+')
                .map(|part| match part {
                    "up" => glyphs::set().arrow_up,
                    "down" => glyphs::set().arrow_down,
                    "left" => glyphs::set().arrow_left,
                    "right" => glyphs::set().arrow_right,
                    other => other,
                })
                .collect::<Vec<_>>()
                .join("+")
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Wraps the key reference on its ` · ` separators; a line starts two columns in when its first item fits so
/// (`TreeHelp`).
fn wrap_reference(parts: &[String], width: usize) -> Vec<String> {
    let width = width.max(1);
    let mut lines: Vec<String> = Vec::new();
    for part in parts {
        let indented = format!("  {part}");
        match lines.last_mut() {
            Some(line)
                if crate::text::str_width(line) + 3 + crate::text::str_width(part) <= width =>
            {
                line.push_str(glyphs::set().sep);
                line.push_str(part);
            }
            _ if crate::text::str_width(&indented) <= width => lines.push(indented),
            _ => lines.push(part.clone()),
        }
    }
    lines
}

impl PickSource for TreeSource {
    fn render_width(&self, area_width: u16) {
        self.area_width.set(area_width);
    }

    fn title(&self, _store: &Store) -> String {
        format!(
            "Session Tree{}{}",
            self.filter.suffix(),
            if self.label_times {
                " [+label time]"
            } else {
                ""
            }
        )
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        let store = ctx.store;
        let items: [(&[&str], &str, bool); 7] = [
            (&[cmd::CURSOR_LEFT, cmd::CURSOR_RIGHT], "page", false),
            (
                &[cmd::TREE_FOLD_OR_UP, cmd::TREE_UNFOLD_OR_DOWN],
                "branch",
                false,
            ),
            (&[cmd::MESSAGE_COPY], "copy", false),
            (&[cmd::TREE_EDIT_LABEL], "label", false),
            (&[cmd::TREE_TOGGLE_LABEL_TIMESTAMP], "label time", false),
            (
                &[
                    cmd::TREE_FILTER_DEFAULT,
                    cmd::TREE_FILTER_NO_TOOLS,
                    cmd::TREE_FILTER_USER_ONLY,
                    cmd::TREE_FILTER_LABELED_ONLY,
                    cmd::TREE_FILTER_ALL,
                ],
                "filters",
                true,
            ),
            (
                &[
                    cmd::TREE_FILTER_CYCLE_FORWARD,
                    cmd::TREE_FILTER_CYCLE_BACKWARD,
                ],
                "cycle",
                true,
            ),
        ];
        let parts: Vec<String> = items
            .iter()
            .map(|(commands, label, label_first)| {
                let keys = help_keys(store, commands);
                match (keys.is_empty(), label_first) {
                    (true, _) => (*label).to_string(),
                    (false, true) => format!("{label} {keys}"),
                    (false, false) => format!("{keys} {label}"),
                }
            })
            .collect();
        let cols = match self.area_width.get() {
            0 => store.app.cols,
            w => w,
        };
        wrap_reference(&parts, inner_width(cols))
            .into_iter()
            .map(|line| Line::from(Span::styled(line, ctx.theme.style(Token::Muted))))
            .collect()
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let tree = ctx.store.overlay.data.tree.as_ref()?;
        let calls = tool_calls(tree);
        let (visible, rows) = self.view(tree, query);
        let layouts: HashMap<usize, &Layout> = visible
            .entries
            .iter()
            .map(|(index, layout)| (*index, layout))
            .collect();
        let active = active_path(tree);
        let theme = ctx.theme;
        Some(
            rows.into_iter()
                .filter_map(|index| {
                    let layout = layouts.get(&index)?;
                    let node = &tree.nodes[index];
                    let display_indent = if visible.multiple_roots {
                        layout.indent.saturating_sub(1)
                    } else {
                        layout.indent
                    };
                    let connector = layout.connector && !layout.virtual_root_child;
                    let folded = self.folded.contains(&index) && visible.foldable(index);
                    let foldable = visible.foldable(index);
                    let set = glyphs::set();
                    let prefix =
                        crate::ui::widgets::guide::build((0..display_indent).map(|level| {
                            use crate::ui::widgets::guide::Level;
                            if let Some((_, show)) = layout
                                .gutters
                                .iter()
                                .find(|(position, _)| *position == level)
                            {
                                Level::Pipe(*show)
                            } else if connector && level == display_indent - 1 {
                                let mark = if folded {
                                    set.fold_closed
                                } else if foldable {
                                    set.fold_open
                                } else {
                                    set.rule
                                };
                                Level::Connector {
                                    last: layout.last,
                                    mark,
                                }
                            } else {
                                Level::Blank
                            }
                        }));
                    let mut spans = vec![Span::styled(prefix, theme.style(Token::Dim))];
                    if folded && !connector {
                        spans.push(Span::styled(
                            format!("{} ", set.fold_closed),
                            theme.style(Token::Accent),
                        ));
                    }
                    if active.contains(&index) {
                        spans.push(Span::styled(
                            format!("{} ", set.bullet),
                            theme.style(Token::Accent),
                        ));
                    }
                    if let Some(label) = &node.label {
                        spans.push(Span::styled(
                            format!("[{}] ", plain(label)),
                            theme.style(Token::Warning),
                        ));
                        if self.label_times
                            && let Some(time) = node
                                .label_timestamp
                                .as_deref()
                                .and_then(|ts| label_time(ts, ctx.wall_ms))
                        {
                            spans.push(Span::styled(format!("{time} "), theme.style(Token::Muted)));
                        }
                    }
                    let anchor = spans
                        .iter()
                        .map(|span| crate::text::str_width(&span.content))
                        .sum::<usize>();
                    spans.extend(Self::entry_spans(ctx, node, &calls));
                    let mut entry = Entry::new(index, Line::from(spans));
                    entry.anchor = anchor;
                    Some(entry)
                })
                .collect(),
        )
    }

    fn empty(&self, store: &Store, query: &str) -> (String, Option<String>) {
        let default_key = key_text(store, cmd::TREE_FILTER_DEFAULT);
        if !query.trim().is_empty() {
            (format!("No entries match \"{}\"", query.trim()), None)
        } else if self.filter != Filter::Default && !default_key.is_empty() {
            (
                "No entries".to_string(),
                Some(format!("{default_key} default view")),
            )
        } else {
            (
                format!(
                    "No entries yet{}send a message first",
                    crate::theme::glyphs::set().sep
                ),
                None,
            )
        }
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        // Every `get_tree` answer is a new revision of the tree.
        store.overlay.data.tree.as_ref()?;
        Some(store.overlay.data.tree_rev)
    }

    fn fill_selected(&self) -> bool {
        true
    }

    fn bold_selected(&self) -> bool {
        true
    }

    fn query_changed(&mut self) -> bool {
        // A new query drops the folds and keeps the entry that was selected (`setSearchQuery`).
        self.folded.clear();
        true
    }

    fn nearest(&self, store: &Store, entries: &[Entry], id: usize) -> Option<usize> {
        // The nearest shown ancestor (`findNearestVisibleIndex`).
        let tree = store.overlay.data.tree.as_ref()?;
        let mut at = tree.nodes.get(id).and_then(|node| node.parent);
        while let Some(index) = at {
            if let Some(position) = entries.iter().position(|entry| entry.id == index) {
                return Some(position);
            }
            at = tree.nodes[index].parent;
        }
        None
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        let Some(tree) = store.overlay.data.tree.as_ref() else {
            return Vec::new();
        };
        tree.nodes
            .get(id)
            .map(|node| {
                Action::Send(Outgoing::Invoke {
                    op: InvokeOp::NavigateTree,
                    args: vec![Value::String(node.entry.id.clone())],
                })
            })
            .into_iter()
            .collect()
    }

    fn key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        current: Option<usize>,
        query: &str,
    ) -> Option<Vec<Action>> {
        let keys = &store.keymap;
        if let Some((node, input)) = self.labeling.as_mut() {
            if key.kind == KeyEventKind::Release {
                return Some(Vec::new());
            }
            let event = input.borrow_mut().handle_key(key, keys);
            match event {
                LineEvent::Cancel => {
                    self.labeling = None;
                }
                LineEvent::Submit => {
                    let node = *node;
                    let raw = input.borrow().value().to_string();
                    let label = cap_utf16(raw.trim(), MAX_LABEL);
                    self.labeling = None;
                    let tree = store.overlay.data.tree.as_ref()?;
                    let id = tree.nodes.get(node)?.entry.id.clone();
                    let label = if label.is_empty() {
                        Value::Null
                    } else {
                        Value::String(label)
                    };
                    return Some(vec![
                        Action::Send(Outgoing::Invoke {
                            op: InvokeOp::SetEntryLabel,
                            args: vec![Value::String(id), label],
                        }),
                        // The host owns the tree: the row shows the label once it is fetched again.
                        Action::Send(Outgoing::Rpc(RpcCommand::GetTree)),
                    ]);
                }
                LineEvent::Changed => {
                    let mut guard = input.borrow_mut();
                    if guard.value().encode_utf16().count() > MAX_LABEL {
                        let capped = cap_utf16(guard.value(), MAX_LABEL);
                        guard.set_value(&capped);
                    }
                }
                LineEvent::Ignored => {}
            }
            return Some(Vec::new());
        }
        if keys.is(cmd::TREE_EDIT_LABEL, key) {
            let node = current?;
            let tree = store.overlay.data.tree.as_ref()?;
            let label = tree
                .nodes
                .get(node)?
                .label
                .as_deref()
                .map(|label| cap_utf16(&plain(label), MAX_LABEL))
                .unwrap_or_default();
            self.labeling = Some((node, RefCell::new(LineInput::new("").with_value(&label))));
            return Some(Vec::new());
        }
        let filter_keys = [
            (cmd::TREE_FILTER_DEFAULT, Filter::Default),
            (cmd::TREE_FILTER_NO_TOOLS, Filter::NoTools),
            (cmd::TREE_FILTER_USER_ONLY, Filter::UserOnly),
            (cmd::TREE_FILTER_LABELED_ONLY, Filter::LabeledOnly),
            (cmd::TREE_FILTER_ALL, Filter::All),
        ];
        // Pressing a mode's key again returns to the default view.
        let next = if let Some((_, mode)) = filter_keys
            .iter()
            .find(|(command, _)| keys.is(command, key))
        {
            Some(if self.filter == *mode {
                Filter::Default
            } else {
                *mode
            })
        } else if keys.is(cmd::TREE_FILTER_CYCLE_BACKWARD, key) {
            Some(self.filter.step(false))
        } else if keys.is(cmd::TREE_FILTER_CYCLE_FORWARD, key) {
            Some(self.filter.step(true))
        } else {
            None
        };
        if let Some(filter) = next {
            // A new filter drops the folds and keeps the selected entry, or its nearest shown ancestor
            // (`setFilterMode`, `applyFilter`).
            self.filter = filter;
            self.folded.clear();
            self.select = Some(current.map_or(Select::First, Select::Id));
            return Some(Vec::new());
        }
        if keys.is(cmd::TREE_TOGGLE_LABEL_TIMESTAMP, key) {
            self.label_times = !self.label_times;
            return Some(Vec::new());
        }
        if keys.is(cmd::CURSOR_LEFT, key) {
            self.select = Some(Select::PageUp);
            return Some(Vec::new());
        }
        if keys.is(cmd::CURSOR_RIGHT, key) {
            self.select = Some(Select::PageDown);
            return Some(Vec::new());
        }
        let tree = store.overlay.data.tree.as_ref()?;
        let up = keys.is(cmd::TREE_FOLD_OR_UP, key);
        let down = keys.is(cmd::TREE_UNFOLD_OR_DOWN, key);
        if up || down {
            let selected = current?;
            let (visible, rows) = self.view(tree, query);
            let position_of: HashMap<usize, usize> = rows
                .iter()
                .enumerate()
                .map(|(position, id)| (*id, position))
                .collect();
            let foldable = visible.foldable(selected);
            if up && foldable && !self.folded.contains(&selected) {
                self.folded.insert(selected);
                self.select = Some(Select::Id(selected));
            } else if down && self.folded.contains(&selected) {
                self.folded.remove(&selected);
                self.select = Some(Select::Id(selected));
            } else {
                self.select = Some(Select::Id(visible.segment_start(
                    selected,
                    down,
                    &position_of,
                )));
            }
            return Some(Vec::new());
        }
        if keys.is(cmd::MESSAGE_COPY, key) {
            let text = current
                .and_then(|id| tree.nodes.get(id))
                .and_then(copy_text);
            return Some(text.map(Action::Copy).into_iter().collect());
        }
        None
    }

    fn take_select(&mut self) -> Option<Select> {
        self.select.take()
    }

    fn initial(&self, store: &Store, entries: &[Entry]) -> usize {
        let Some(tree) = store.overlay.data.tree.as_ref() else {
            return 0;
        };
        // The leaf, or the nearest shown ancestor, else the last entry.
        let mut at = tree.leaf;
        while let Some(index) = at {
            if let Some(position) = entries.iter().position(|entry| entry.id == index) {
                return position;
            }
            at = tree.nodes[index].parent;
        }
        entries.len().saturating_sub(1)
    }

    fn detail(&self, ctx: &Ctx<'_>, _id: Option<usize>) -> Vec<Line<'static>> {
        let Some((_, input)) = self.labeling.as_ref() else {
            return Vec::new();
        };
        vec![
            Line::default(),
            Line::from(Span::styled(
                "  Label (empty to remove):",
                ctx.theme.style(Token::Muted),
            )),
            Line::from(vec![
                Span::raw("  "),
                Span::styled(
                    input.borrow().value().to_string(),
                    ctx.theme.style(Token::Text),
                ),
            ]),
        ]
    }

    fn pan_rows(&self) -> bool {
        true
    }

    fn editing(&self) -> bool {
        self.labeling.is_some()
    }

    fn draw_edit(
        &self,
        ctx: &Ctx<'_>,
        _selected_row: Option<Rect>,
        footer: Rect,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        let Some((_, input)) = self.labeling.as_ref() else {
            return;
        };
        if footer.height < 3 || footer.width <= 2 {
            return;
        }
        let input_rect = Rect {
            x: footer.x + 2,
            y: footer.y + 2,
            width: footer.width.saturating_sub(2),
            height: 1,
        };
        for x in input_rect.x..input_rect.right() {
            buf[(x, input_rect.y)].set_symbol(" ");
        }
        let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
        let pos = input
            .borrow_mut()
            .render(ctx.theme, buf, input_rect, ctx.focused, !hardware);
        if ctx.focused {
            view.cursor = pos.map(|position| CursorRequest { position });
        }
    }

    fn paste(&mut self, pasted: &str) {
        if let Some((_, input)) = self.labeling.as_mut() {
            let mut clean = String::new();
            super::picker::paste_into(&mut clean, pasted);
            let mut guard = input.borrow_mut();
            guard.handle_paste(&clean);
            if guard.value().encode_utf16().count() > MAX_LABEL {
                let capped = cap_utf16(guard.value(), MAX_LABEL);
                guard.set_value(&capped);
            }
        }
    }

    fn hints(&self, store: &Store, has_rows: bool, _query: &str) -> Vec<Hint> {
        let cancel = hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0);
        if self.labeling.is_some() {
            return vec![
                hint(key_text(store, cmd::SELECT_CONFIRM), "save", 1),
                cancel,
            ];
        }
        if !has_rows {
            return vec![cancel];
        }
        vec![
            move_hint(store, 2),
            hint(key_text(store, cmd::SELECT_CONFIRM), "select", 1),
            cancel,
        ]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::{KeyCode, KeyModifiers};
    use serde_json::json;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{ctrl, draw, key, screen, typed};
    use super::*;
    use crate::ui::component::{KeyOutcome, Layer};

    fn user(id: &str, text: &str, children: Vec<Value>) -> Value {
        json!({"entry": {"id": id, "type": "message", "message": {"role": "user", "content": text}}, "children": children})
    }

    fn assistant(id: &str, text: &str, children: Vec<Value>) -> Value {
        json!({"entry": {"id": id, "type": "message", "message": {"role": "assistant", "content": [{"type": "text", "text": text}], "stopReason": "stop"}}, "children": children})
    }

    fn store() -> Store {
        let mut store = Store::new();
        set_tree(
            &mut store,
            json!({
                "leafId": "a3",
                "tree": [user("u1", "first question", vec![
                    assistant("a1", "first answer", vec![
                        user("u2", "branch one", vec![assistant("a2", "answer one", vec![])]),
                        user("u3", "branch two", vec![assistant("a3", "answer two", vec![])]),
                    ]),
                ])]
            }),
        );
        store
    }

    fn layer(store: &Store) -> PickerLayer<TreeSource> {
        let mut layer = PickerLayer::new(8, TreeSource::default());
        layer.sync(store);
        layer
    }

    fn actions(outcome: KeyOutcome) -> Vec<Action> {
        match outcome {
            KeyOutcome::Consumed(actions) => actions,
            KeyOutcome::Pass => panic!("not consumed"),
        }
    }

    fn shift_l() -> KeyEvent {
        KeyEvent::new(KeyCode::Char('L'), KeyModifiers::SHIFT)
    }

    #[test]
    fn shift_l_edits_the_label_of_the_highlighted_entry_and_enter_saves_it() {
        let store = store();
        let mut layer = layer(&store);
        assert!(actions(layer.handle_key(&shift_l(), &store)).is_empty());
        typed(&mut layer, &store, "keep");
        let (rows, view) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("Label (empty to remove):"), "{text}");
        assert!(text.contains("keep"), "{text}");
        assert!(view.cursor.is_some(), "label input owns the cursor");
        assert!(text.contains("enter save · esc/ctrl+c cancel"), "{text}");
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent,
            vec![
                Action::Send(Outgoing::Invoke {
                    op: InvokeOp::SetEntryLabel,
                    args: vec![json!("a3"), json!("keep")]
                }),
                Action::Send(Outgoing::Rpc(RpcCommand::GetTree)),
            ]
        );
        // Back to the list: typing searches again.
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(!screen(&rows).contains("Label (empty to remove):"));
    }

    #[test]
    fn an_empty_label_removes_it_and_esc_leaves_the_entry_alone() {
        let mut store = store();
        set_tree(
            &mut store,
            json!({
                "leafId": "u1",
                "tree": [{"entry": {"id": "u1", "type": "message", "message": {"role": "user", "content": "q"}},
                          "label": "old", "children": []}]
            }),
        );
        let mut layer = layer(&store);
        layer.handle_key(&shift_l(), &store);
        let (rows, view) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("old"), "{}", screen(&rows));
        assert!(view.cursor.is_some());
        for _ in 0..3 {
            layer.handle_key(&key(KeyCode::Backspace), &store);
        }
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::Invoke {
                op: InvokeOp::SetEntryLabel,
                args: vec![json!("u1"), Value::Null]
            })
        );
        layer.handle_key(&shift_l(), &store);
        typed(&mut layer, &store, "zzz");
        let outcome = layer.handle_key(&key(KeyCode::Esc), &store);
        assert!(matches!(outcome, KeyOutcome::Consumed(ref sent) if sent.is_empty()));
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(!screen(&rows).contains("zzz"), "{}", screen(&rows));
    }

    #[test]
    fn the_label_input_takes_esc_pastes_and_clicks_before_the_search_and_the_list() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "answer");
        layer.handle_key(&shift_l(), &store);
        // A paste goes into the label, on one line.
        layer.handle_paste("line one\nline two", &store);
        let (rows, view) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("line one line two"),
            "{}",
            screen(&rows)
        );
        assert!(view.cursor.is_some());
        // A click on the highlighted row would navigate: the open input ignores it.
        let click = crate::ui::pointer::PointerEvent::Click {
            target: crate::ui::interact::Target::ListRow {
                layer: 8,
                index: layer.selected,
            },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&click, &store)).is_empty());
        // Esc closes the input and keeps the search.
        assert!(actions(layer.handle_key(&key(KeyCode::Esc), &store)).is_empty());
        assert_eq!(layer.query, "answer");
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            !screen(&rows).contains("Label (empty to remove):"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn a_label_is_cut_to_the_length_the_host_takes() {
        let mut store = store();
        let long = "🙂".repeat(150);
        set_tree(
            &mut store,
            json!({
                "leafId": "u1",
                "tree": [{"entry": {"id": "u1", "type": "message", "message": {"role": "user", "content": "q"}},
                          "label": long, "children": []}]
            }),
        );
        let mut layer = layer(&store);
        layer.handle_key(&shift_l(), &store);
        typed(&mut layer, &store, "more");
        layer.handle_paste(&"x".repeat(300), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        let Action::Send(Outgoing::Invoke { args, .. }) = &sent[0] else {
            panic!("{sent:?}");
        };
        let label = args[1].as_str().unwrap_or_default();
        // 100 emoji are 200 UTF-16 code units: the schema's `maxLength`.
        assert_eq!(label, "🙂".repeat(100));
    }

    #[test]
    fn deep_rows_pan_sideways_to_keep_the_selected_text_readable() {
        // A chain of branches deep enough that the selected row's text starts beyond the viewport.
        let mut node = assistant("leaf", "deep answer", vec![]);
        for depth in 0..30 {
            node = json!({"entry": {"id": format!("n{depth}"), "type": "message",
                "message": {"role": "user", "content": format!("step {depth}")}},
                "children": [node, assistant(&format!("s{depth}"), "side", vec![])]});
        }
        let mut store = Store::new();
        set_tree(&mut store, json!({"leafId": "leaf", "tree": [node]}));
        let (rows, _) = draw(&layer(&store), &store, 60, 24);
        let text = screen(&rows);
        assert!(text.contains("deep answer"), "{text}");
        assert!(rows.iter().all(|row| crate::text::str_width(row) <= 60));
    }

    #[test]
    fn draws_branch_art_and_marks_the_active_path() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("user: first question"), "{text}");
        assert!(
            text.contains("├⊟") || text.contains("├─") || text.contains("└─"),
            "{text}"
        );
        assert!(text.contains("• user: first question"), "{text}");
        assert!(text.contains("• assistant: answer two"), "{text}");
        assert!(!text.contains("• assistant: answer one"), "{text}");
    }

    #[test]
    fn the_branch_with_the_leaf_comes_first_and_starts_selected() {
        let store = store();
        let layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        let two = text.find("branch two").expect(&text);
        let one = text.find("branch one").expect(&text);
        assert!(two < one, "{text}");
        let entries = layer.source.entries(
            &Ctx::new(
                &store,
                &crate::theme::Theme::default(),
                std::time::Instant::now(),
                0.0,
            ),
            "",
        );
        let selected_id = entries
            .as_ref()
            .and_then(|e| e.get(layer.selected))
            .map(|e| e.id);
        assert_eq!(
            selected_id,
            Some(
                store
                    .overlay
                    .data
                    .tree
                    .as_ref()
                    .expect("tree")
                    .leaf
                    .expect("leaf")
            )
        );
    }

    /// The bridge's flat form of a nested `tree` answer: preorder nodes without `children`, each naming its `parent`.
    fn flat(data: &Value) -> Value {
        let mut nodes = Vec::new();
        let mut stack: Vec<(&Value, Value)> = data["tree"]
            .as_array()
            .expect("tree")
            .iter()
            .rev()
            .map(|node| (node, Value::Null))
            .collect();
        while let Some((node, parent)) = stack.pop() {
            let mut own = node.clone();
            own.as_object_mut().expect("node").remove("children");
            own["parent"] = parent;
            let index = nodes.len();
            nodes.push(own);
            for child in node["children"].as_array().into_iter().flatten().rev() {
                stack.push((child, json!(index)));
            }
        }
        json!({ "leafId": data["leafId"], "nodes": nodes })
    }

    /// Stores a `get_tree` answer the way the reducer does, written nested here for readability and sent flat.
    fn set_tree(store: &mut Store, nested: Value) {
        store.overlay.data.tree = Some(TreeData::decode(&flat(&nested)));
        store.overlay.data.tree_rev += 1;
    }

    #[test]
    fn a_nested_answer_is_no_tree() {
        let mut store = Store::new();
        store.overlay.data.tree = Some(TreeData::decode(
            &json!({"leafId": "u1", "tree": [user("u1", "hi", vec![])]}),
        ));
        let (rows, _) = draw(&layer(&store), &store, 100, 24);
        assert!(
            screen(&rows).contains("No entries yet · send a message first"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn a_five_thousand_entry_chain_decodes_and_opens_on_its_leaf() {
        // Nested, this chain is 10,000 levels deep: past the 128 the JSON reader takes. Flat, it is three.
        let nodes: Vec<Value> = (0..5_000)
            .map(|index| {
                json!({ "entry": { "id": format!("n{index}"), "type": "message",
                    "message": { "role": "user", "content": format!("step {index}") } },
                    "parent": if index == 0 { Value::Null } else { json!(index - 1) } })
            })
            .collect();
        let line = json!({ "type": "response", "id": "tui-1", "ok": true,
            "data": { "leafId": "n4999", "nodes": nodes } })
        .to_string();
        let crate::protocol::HostFrame::Response(response) =
            crate::protocol::decode_host_line(&line).expect("decodes")
        else {
            panic!("not a response");
        };
        let data = response.data.expect("data");
        let tree = TreeData::decode(&data);
        assert_eq!(tree.nodes.len(), 5_000);
        assert_eq!(tree.roots, vec![0]);
        assert_eq!(tree.leaf, Some(4_999));
        assert_eq!(tree.nodes[4_999].parent, Some(4_998));
    }

    #[test]
    fn enter_navigates_to_the_entry_id() {
        let store = store();
        let mut layer = layer(&store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::Invoke {
                op: InvokeOp::NavigateTree,
                args: vec![json!("a3")]
            })
        );
    }

    #[test]
    fn filters_hide_entries_and_the_same_key_returns_to_default() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('u'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("[user]"), "{text}");
        assert!(!text.contains("assistant:"), "{text}");
        layer.handle_key(&ctrl('u'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("assistant:"));
    }

    #[test]
    fn the_tree_opens_with_the_filter_the_setting_names() {
        let mut store = store();
        for (setting, suffix, hides_assistant) in [
            ("user-only", "[user]", true),
            ("no-tools", "[no-tools]", false),
            ("all", "[all]", false),
            ("default", "", false),
            ("nonsense", "", false),
        ] {
            store.session.meta.settings.tree_filter_mode = setting.to_string();
            let mut layer = PickerLayer::new(8, TreeSource::new(&store));
            layer.sync(&store);
            let (rows, _) = draw(&layer, &store, 100, 24);
            let text = screen(&rows);
            assert_eq!(
                !suffix.is_empty() && text.contains(suffix),
                !suffix.is_empty(),
                "{setting}: {text}"
            );
            assert_eq!(
                !text.contains("assistant:"),
                hides_assistant,
                "{setting}: {text}"
            );
        }
    }

    #[test]
    fn folding_hides_a_subtree_and_unfolding_restores_it() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Home), &store);
        let fold = KeyEvent::new(KeyCode::Left, KeyModifiers::ALT);
        layer.handle_key(&fold, &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("user: first question"), "{text}");
        assert!(!text.contains("branch two"), "{text}");
        layer.handle_key(&KeyEvent::new(KeyCode::Right, KeyModifiers::ALT), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("branch two"));
    }

    #[test]
    fn typing_requires_every_token_and_empty_results_say_so() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "branch one");
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(
            text.contains("branch one") && !text.contains("branch two"),
            "{text}"
        );
        typed(&mut layer, &store, " zzz");
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("No entries match"));
    }

    /// The row the cursor `›` is on.
    fn selected_row(rows: &[String]) -> String {
        rows.iter()
            .find(|row| row.contains('›'))
            .cloned()
            .unwrap_or_default()
    }

    #[test]
    fn a_filter_keeps_the_selected_entry_or_its_nearest_shown_ancestor() {
        let store = store();
        let mut layer = layer(&store);
        // From the leaf (`answer two`) up to its user message `branch two`.
        layer.handle_key(&key(KeyCode::Up), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            selected_row(&rows).contains("user: branch two"),
            "{}",
            screen(&rows)
        );
        layer.handle_key(&ctrl('u'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            selected_row(&rows).contains("user: branch two"),
            "{}",
            screen(&rows)
        );
        // The leaf is hidden by the user filter: its nearest shown ancestor is selected instead.
        let mut leaf = super::tests::layer(&store);
        leaf.handle_key(&ctrl('u'), &store);
        let (rows, _) = draw(&leaf, &store, 100, 24);
        assert!(
            selected_row(&rows).contains("user: branch two"),
            "{}",
            screen(&rows)
        );
        // Typing keeps it too.
        typed(&mut leaf, &store, "branch");
        let (rows, _) = draw(&leaf, &store, 100, 24);
        assert!(
            selected_row(&rows).contains("user: branch two"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn tool_results_read_as_node_formats_the_call_and_copy_takes_the_bash_command() {
        let mut store = Store::new();
        set_tree(
            &mut store,
            json!({
                "leafId": "r1",
                "tree": [{"entry": {"id": "a0", "type": "message", "message": {"role": "assistant", "stopReason": "toolUse",
                    "content": [{"type": "text", "text": "running"}, {"type": "toolCall", "id": "c1", "name": "bash",
                        "arguments": {"command": "ls -la\n  /tmp"}}]}},
                    "children": [{"entry": {"id": "r1", "type": "message", "message": {"role": "toolResult", "toolCallId": "c1"}},
                        "children": [{"entry": {"id": "b1", "type": "message", "message": {"role": "bashExecution", "command": "echo hi"}}, "children": []}]}]}]
            }),
        );
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('a'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("[bash: ls -la   /tmp]"), "{text}");
        layer.handle_key(&key(KeyCode::End), &store);
        let copied = actions(layer.handle_key(&ctrl('x'), &store));
        assert_eq!(copied, vec![Action::Copy("echo hi".to_string())]);
    }

    #[test]
    fn a_typed_line_shows_searches_and_copies_as_the_host_sent_it() {
        let mut store = Store::new();
        let line = "hi there";
        set_tree(
            &mut store,
            json!({
                "leafId": "u1",
                "tree": [{"entry": {"id": "u1", "type": "message", "message": {"role": "user", "content": line}},
                    "children": []}]
            }),
        );
        let mut layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("user: hi there"), "{text}");
        assert!(!text.contains("[src"), "{text}");
        let copied = actions(layer.handle_key(&ctrl('x'), &store));
        assert_eq!(copied, vec![Action::Copy("hi there".to_string())]);
        // Searching reads the shown text, not the header.
        typed(&mut layer, &store, "proven");
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            !screen(&rows).contains("user: hi there"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn the_key_reference_reads_as_tree_help() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 120, 24);
        let text = screen(&rows);
        assert!(
            text.contains("←/→ page · ctrl+←/→ branch · ctrl+x copy · shift+l label"),
            "{text}"
        );
        assert!(text.contains("shift+t label time"), "{text}");
        assert!(text.contains("filters ctrl+d/t/u/l/a"), "{text}");
        assert!(
            text.contains("↑/↓ move · enter select · esc/ctrl+c cancel"),
            "{text}"
        );
    }

    #[test]
    fn label_times_read_in_local_time() {
        let now = 1_700_000_000_000.0;
        let stamp = "2023-11-14T22:13:20.000Z";
        let local = civil_local(now);
        assert_eq!(
            label_time(stamp, now),
            Some(format!("{:02}:{:02}", local.hour, local.minute))
        );
        let older = label_time("2001-02-03T04:05:00.000Z", now).expect("time");
        assert!(older.starts_with("01/"), "{older}");
    }

    #[test]
    fn an_empty_tree_and_narrow_widths_render() {
        let mut empty = Store::new();
        set_tree(&mut empty, json!({"tree": [], "leafId": null}));
        let (rows, _) = draw(&layer(&empty), &empty, 80, 16);
        assert!(screen(&rows).contains("No entries yet · send a message first"));
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 26, 18);
        assert!(rows.iter().all(|row| crate::text::str_width(row) <= 26));
    }

    #[test]
    fn label_edit_owns_single_cursor_and_deletes_zwj_emoji_as_one_grapheme() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "answer");
        let (rows_before, view_before) = draw(&layer, &store, 100, 24);
        let search_y = view_before.cursor.expect("search cursor").position.y;
        assert!(rows_before[usize::from(search_y)].contains("⌕ answer"));

        layer.handle_key(&shift_l(), &store);
        layer.handle_paste("ok👨‍👩‍👧‍👦", &store);
        let (rows_edit, view_edit) = draw(&layer, &store, 100, 24);
        let edit_cursor = view_edit.cursor.expect("label cursor");
        assert!(
            edit_cursor.position.y > search_y,
            "view.cursor must move from search row ({search_y}) to label input ({}); screen:\n{}",
            edit_cursor.position.y,
            screen(&rows_edit)
        );
        // One Backspace removes the entire ZWJ emoji grapheme, leaving "ok".
        layer.handle_key(&key(KeyCode::Backspace), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::Invoke {
                op: InvokeOp::SetEntryLabel,
                args: vec![json!("a3"), json!("ok")],
            })
        );
    }
}
