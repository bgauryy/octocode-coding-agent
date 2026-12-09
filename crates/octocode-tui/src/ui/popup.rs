//! The autocomplete popup: `@` files and `/` commands (host catalog), under the editor box.
//!
//! A port of the Node
//! autocomplete (`packages/tui/src/autocomplete.ts`, `components/editor/autocomplete*.ts`, `components/select-list.ts`):
//!
//! - `@` tokens list files and directories from the workspace index (fuzzy path ranking, 50 results, scoped paths
//!   `src/x`, `../x`, `~/x`, `/abs/x`, directory drill, `Indexing… N files` and `No files found` rows).
//! - A leading `/name` lists the host's command catalog (aliases fold into one row, `[tag]` source tags, exact match
//!   first); after `/name ` the command's `argumentValues` or, for `argumentKind: "path"`, a directory listing. A `/`
//!   at a token start inside the text lists skills only.
//! - Tab forces a file list (one match inserts at once). Enter runs the first command row or inserts a completion;
//!   Right on a directory drills in; Esc closes the list and keeps an `@` token closed until the cursor leaves it.
//!
//! The list opens only after typing a trigger (or Tab), not after cursor moves, history recall or a paste, as in Node:
//! a key that `typingTriggersAutocomplete` accepts (a trigger character, a letter, digit, `.`, `-`, `_` or CJK letter,
//! a character delete) "arms" the next editor change. An open list follows every change a key or a click makes; a
//! change of the text no key made (a paste, the host, `$EDITOR`) closes it (`handlePaste` cancels). State is derived
//! from the editor text and cursor on every change.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Widget};
use unicode_segmentation::UnicodeSegmentation;

use crate::files::{self, IndexStatus};
use crate::keymap::{KeyContext, cmd};
use crate::protocol::{CommandEntry, CommandSource};
use crate::store::{Action, EditorAction, ExtensionAction, Store, SubmitKind};
use crate::text::fuzzy::{self, PathMatcher};
use crate::text::{clip, grapheme_width, str_width, truncate};
use crate::theme::{Theme, Token, glyphs};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, KeyOutcome};
use crate::ui::interact::{Accepts, HoverStyle, Region, Target};

/// What the popup completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PopupKind {
    /// `@` files and directories.
    File,
    /// `/name` at the start of the input.
    Command,
    /// `/name` at a token start inside the text: skills only.
    Skill,
    /// The argument of a command (`argumentValues`).
    Argument,
    /// A path (a path argument, or Tab completion).
    Path,
    /// Rows the host's shell completion made for a `!` line (`editor.completions`): the list closes with the next
    /// change of the draft.
    Shell,
}

/// What a row stands for (how it is drawn).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Command,
    File,
    Directory,
    Plain,
}

/// One row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopupItem {
    /// What completes the prefix (a command name without the slash, a `@path`, an argument).
    pub value: String,
    pub label: String,
    pub description: String,
    pub kind: ItemKind,
    /// Character indexes into `label` the query matched.
    pub matches: Vec<usize>,
}

/// Built-in commands offered before the host sends its catalog (`--demo`, an older bridge).
const FALLBACK_COMMANDS: &[(&str, &str)] = &[
    ("compact", "Compact the conversation"),
    ("help", "Show commands"),
    ("model", "Pick a model"),
    ("new", "Start a new session"),
    ("quit", "Exit"),
    ("resume", "Resume a session"),
    ("settings", "Settings"),
    ("tree", "Session tree"),
];

/// Rows an `@` list holds (`MAX_PATH_SUGGESTIONS`).
pub const MAX_PATH_SUGGESTIONS: usize = 50;
/// The key hint under an `@` list.
const FILE_HINT: &str = "tab/enter insert · esc close";
/// Slash-list label column bounds (`SLASH_COMMAND_SELECT_LIST_LAYOUT`); other lists use the fixed default.
const COLUMN_MIN: usize = 12;
const COLUMN_MAX: usize = 32;
/// `DEFAULT_PRIMARY_COLUMN_WIDTH`: argument lists (no slash prefix) get no layout, so min and max are both 32.
const COLUMN_DEFAULT: usize = 32;
const COLUMN_GAP: usize = 2;
const MIN_DESCRIPTION: usize = 10;
/// The indexing row (and a miss waiting for a rebuild) refreshes this often (`INDEXING_REFRESH_MS`).
const INDEXING_TICK: Duration = Duration::from_millis(150);
/// The rows sit under the box, aligned with its text (`│ ` on the left; `decorateEditor`).
const BOX_INSET: u16 = 2;

// ---------------------------------------------------------------------------------------------------------------
// Context detection (a port of `CombinedAutocompleteProvider.getSuggestions`)
// ---------------------------------------------------------------------------------------------------------------

/// Which requests the text may answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// A trigger was typed: `@`, a leading `/`, a skill `/`, or letters inside those tokens.
    Natural,
    /// The list is open: it re-evaluates on every change, plain paths included.
    Open,
    /// Tab: a file list, never commands or skills.
    Force,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Context {
    At(String),
    CommandName(String),
    Argument { command: String, text: String },
    Skill(String),
    Path(String),
}

const WRAPPERS: [(char, char); 5] = [('(', ')'), ('[', ']'), ('{', '}'), ('<', '>'), ('`', '`')];

fn is_delimiter(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '"' | '\'' | '=') || files::is_separator(ch)
}

/// Byte index just after the last delimiter, or 0.
fn token_start(text: &str) -> usize {
    text.char_indices()
        .rev()
        .find(|(_, ch)| is_delimiter(*ch))
        .map_or(0, |(at, ch)| at + ch.len_utf8())
}

/// `"(~/Dev"` as `"~/Dev"`; a wrapper stays when the token also holds its closer (`app/[slug]/pa`).
fn strip_wrappers(token: &str) -> &str {
    let mut rest = token;
    while let Some(first) = rest.chars().next() {
        let Some((_, closer)) = WRAPPERS.iter().find(|(open, _)| *open == first) else {
            break;
        };
        if rest[first.len_utf8()..].contains(*closer) {
            break;
        }
        rest = &rest[first.len_utf8()..];
    }
    rest
}

fn unclosed_quote(text: &str) -> Option<usize> {
    let mut open = None;
    for (at, ch) in text.char_indices() {
        if ch == '"' {
            open = if open.is_some() { None } else { Some(at) };
        }
    }
    open
}

fn ends_at_boundary(text: &str) -> bool {
    text.chars().next_back().is_none_or(files::is_separator)
}

fn is_token_start(text: &str, index: usize) -> bool {
    let mut start = index;
    while let Some(prev) = text[..start].chars().next_back() {
        if WRAPPERS.iter().any(|(open, _)| *open == prev) {
            start -= prev.len_utf8();
        } else {
            break;
        }
    }
    text[..start].chars().next_back().is_none_or(is_delimiter)
}

fn quoted_prefix(text: &str) -> Option<&str> {
    let quote = unclosed_quote(text)?;
    if quote > 0 && text[..quote].ends_with('@') {
        return is_token_start(text, quote - 1).then(|| &text[quote - 1..]);
    }
    is_token_start(text, quote).then(|| &text[quote..])
}

fn at_prefix(before: &str) -> Option<String> {
    if let Some(quoted) = quoted_prefix(before)
        && quoted.starts_with("@\"")
    {
        return Some(quoted.to_string());
    }
    let token = strip_wrappers(&before[token_start(before)..]);
    token.starts_with('@').then(|| token.to_string())
}

fn path_prefix(before: &str, force: bool) -> Option<String> {
    if let Some(quoted) = quoted_prefix(before) {
        return Some(quoted.to_string());
    }
    let token = strip_wrappers(&before[token_start(before)..]);
    if force
        || token.contains('/')
        || token.starts_with('.')
        || token.starts_with("~/")
        || (token.is_empty() && !before.is_empty() && ends_at_boundary(before))
    {
        return Some(token.to_string());
    }
    None
}

/// `(?:^|\s)\/[^\s/]*$`: the text ends in a `/name` token that starts the text or follows whitespace.
fn ends_in_slash_token(before: &str) -> Option<&str> {
    let start = before
        .char_indices()
        .rev()
        .find(|(_, ch)| ch.is_whitespace())
        .map_or(0, |(at, ch)| at + ch.len_utf8());
    let word = &before[start..];
    (word.starts_with('/') && !word[1..].contains('/')).then_some(word)
}

/// Typing `@` opens a list only at a token start (`buildTriggerPattern`: the start or a separator, then opening
/// wrappers); `x=@a` or `"@a` lists only after Tab.
fn at_trigger_start(before: &str, prefix: &str) -> bool {
    let Some(head) = before.strip_suffix(prefix) else {
        return false;
    };
    ends_at_boundary(head.trim_end_matches(|ch| WRAPPERS.iter().any(|(open, _)| *open == ch)))
}

/// The list `before` (the line up to the cursor) asks for. `getSuggestions` has no line check: a `/name` at the start
/// of any line lists commands (Enter then only inserts it). Typing opens argument rows only on the first line
/// (`isInSlashCommandContext`); an open list follows on any line.
fn detect(
    before: &str,
    first_line: bool,
    mode: Mode,
    commands: &[CommandEntry],
) -> Option<Context> {
    if let Some(prefix) = at_prefix(before) {
        if mode == Mode::Natural && !at_trigger_start(before, &prefix) {
            return None;
        }
        return Some(Context::At(prefix));
    }
    if mode != Mode::Force {
        let command_text = before.trim_start();
        if let Some(rest) = command_text.strip_prefix('/') {
            match rest.find(|ch: char| ch.is_whitespace() || ch == '/') {
                None => return Some(Context::CommandName(command_text.to_string())),
                Some(end) => {
                    let boundary = rest[end..].chars().next();
                    if boundary.is_some_and(char::is_whitespace) {
                        if mode == Mode::Natural && !first_line {
                            return None;
                        }
                        let name = &rest[..end];
                        let text = &rest[end + boundary.map_or(1, char::len_utf8)..];
                        let command = commands.iter().find(|entry| entry.name == name)?;
                        let wants_path = command.argument_kind.as_deref() == Some("path");
                        if wants_path
                            || !command.argument_values.is_empty()
                            || command.name == "help"
                        {
                            return Some(Context::Argument {
                                command: command.name.clone(),
                                text: text.to_string(),
                            });
                        }
                        return None;
                    }
                }
            }
        }
        if let Some(word) = ends_in_slash_token(before) {
            return Some(Context::Skill(word.to_string()));
        }
    }
    if mode == Mode::Natural {
        return None;
    }
    path_prefix(before, mode == Mode::Force).map(Context::Path)
}

// ---------------------------------------------------------------------------------------------------------------
// Command catalog (`menuCommands`, `commandSuggestions`)
// ---------------------------------------------------------------------------------------------------------------

struct MenuCommand {
    name: String,
    aliases: Vec<String>,
    /// `[tag] description · also /alias · hint`.
    detail: String,
    skill: bool,
}

fn clean_line(text: &str) -> String {
    crate::ui::cells::notice::sanitize(text)
        .chars()
        .map(|ch| if matches!(ch, '\n' | '\t' | '\r') { ' ' } else { ch })
        .filter(|ch| {
            !matches!(
                ch,
                '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            )
        })
        .collect()
}

fn is_skill(entry: &CommandEntry) -> bool {
    entry.source == CommandSource::Skill || entry.name.starts_with("skill:")
}

/// The catalog as the `/` menu lists it: names that are another command's alias are no rows, skills come last.
fn menu_commands(store: &Store) -> Vec<MenuCommand> {
    let catalog = &store.session.commands;
    if catalog.is_empty() {
        return FALLBACK_COMMANDS
            .iter()
            .map(|(name, description)| MenuCommand {
                name: (*name).to_string(),
                aliases: Vec::new(),
                detail: (*description).to_string(),
                skill: false,
            })
            .collect();
    }
    let alias_names: Vec<&str> = catalog
        .iter()
        .flat_map(|entry| entry.aliases.iter().map(String::as_str))
        .collect();
    let mut rows: Vec<MenuCommand> = catalog
        .iter()
        .filter(|entry| is_skill(entry) || !alias_names.contains(&entry.name.as_str()))
        .map(|entry| {
            let mut description = clean_line(&entry.description).trim().to_string();
            if let Some(tag) = entry.source_tag.as_deref().filter(|tag| !tag.is_empty()) {
                description = if description.is_empty() {
                    format!("[{tag}]")
                } else {
                    format!("[{tag}] {description}")
                };
            }
            if !entry.aliases.is_empty() && !is_skill(entry) {
                let also = format!(
                    "also {}",
                    entry
                        .aliases
                        .iter()
                        .map(|alias| format!("/{alias}"))
                        .collect::<Vec<_>>()
                        .join(" ")
                );
                description = if description.is_empty() {
                    also
                } else {
                    format!("{description} · {also}")
                };
            }
            let hint = entry
                .argument_hint
                .as_deref()
                .map(|hint| clean_line(hint).trim().to_string())
                .filter(|hint| !hint.is_empty());
            let detail = match hint {
                Some(hint) if description.is_empty() => hint,
                Some(hint) => format!("{description} · {hint}"),
                None => description,
            };
            MenuCommand {
                name: entry.name.clone(),
                aliases: entry.aliases.clone(),
                detail,
                skill: is_skill(entry),
            }
        })
        .collect();
    // A stable partition: skills after everything else.
    rows.sort_by_key(|row| row.skill);
    rows
}

fn bare_name(name: &str) -> &str {
    name.strip_prefix("skill:").unwrap_or(name)
}

/// Rows for `query` over `commands`: bare-name matches, then `skill:` full-name matches, then alias matches; the
/// command the query names in full leads (Enter runs the first row).
fn command_rows(commands: &[MenuCommand], query: &str) -> Vec<usize> {
    let names: Vec<&str> = commands.iter().map(|row| bare_name(&row.name)).collect();
    let bare = fuzzy::fuzzy_filter(&names, query);
    let in_bare = |index: usize| bare.contains(&index);
    let full_candidates: Vec<usize> = (0..commands.len())
        .filter(|&index| commands[index].name.starts_with("skill:") && !in_bare(index))
        .collect();
    let full_names: Vec<&str> = full_candidates
        .iter()
        .map(|&index| commands[index].name.as_str())
        .collect();
    let full: Vec<usize> = fuzzy::fuzzy_filter(&full_names, query)
        .into_iter()
        .map(|at| full_candidates[at])
        .collect();
    let alias_candidates: Vec<usize> = (0..commands.len())
        .filter(|&index| {
            !commands[index].aliases.is_empty() && !in_bare(index) && !full.contains(&index)
        })
        .collect();
    let alias_texts: Vec<String> = alias_candidates
        .iter()
        .map(|&index| commands[index].aliases.join(" "))
        .collect();
    let aliased: Vec<usize> = fuzzy::fuzzy_filter(&alias_texts, query)
        .into_iter()
        .map(|at| alias_candidates[at])
        .collect();
    let mut ranked: Vec<usize> = bare.iter().copied().chain(full).chain(aliased).collect();
    if let Some(exact) = ranked.iter().position(|&index| {
        commands[index].name == query || commands[index].aliases.iter().any(|alias| alias == query)
    }) && exact > 0
    {
        let leader = ranked.remove(exact);
        ranked.insert(0, leader);
    }
    ranked
}

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct SyncKey {
    rev: u64,
    cursor: usize,
    /// Bumps whenever the popup adopts another index (the store's, or a background refresh).
    index_gen: u64,
    landed: u64,
    commands: usize,
    max_visible: usize,
    indexing: bool,
    count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Dismissed {
    start: usize,
}

/// A query that extended the previous one only needs the previous matches. `source` holds the ranked list itself, so
/// a later list can never share its address.
#[derive(Debug, Clone, Default)]
struct Narrow {
    source: Option<Arc<Vec<String>>>,
    range: (usize, usize),
    query: String,
    matched: Vec<usize>,
}

/// What the list holds once built.
struct Built {
    kind: PopupKind,
    prefix: String,
    items: Vec<PopupItem>,
    empty_text: Option<String>,
    indexing: bool,
}

/// An edit of the editor text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Edit {
    start: usize,
    end: usize,
    text: String,
    /// Where the cursor goes when not at the end of `text` (before a directory's closing quote).
    cursor: Option<usize>,
}

/// View state of the popup.
#[derive(Debug, Clone, Default)]
pub struct PopupState {
    pub kind: Option<PopupKind>,
    pub items: Vec<PopupItem>,
    pub selected: usize,
    /// Byte offset where the completed prefix starts.
    pub trigger: usize,
    /// The text being completed (`@src/ma`, `/he`, an argument).
    pub prefix: String,
    /// The row-less placeholder text (`No files found`, `Indexing… 12 files`).
    pub empty_text: Option<String>,
    /// The placeholder shows file index progress: Enter waits.
    pub indexing: bool,
    forced: bool,
    /// The next editor change may open a closed list (a trigger key, or a completion that continues).
    armed: bool,
    /// The next editor change comes from a key or from the popup's own edit (not a paste or the host).
    keyed: bool,
    /// An `@` query matched nothing while the index rebuilds: re-rank when the rebuild lands.
    awaiting_refresh: bool,
    dismissed: Option<Dismissed>,
    synced: Option<SyncKey>,
    /// The editor text at the last change, to tell a paste from a cursor move.
    seen_text: String,
    index: Arc<Vec<String>>,
    index_gen: u64,
    store_index_ptr: usize,
    narrow: Narrow,
    scope: Option<(PathBuf, bool, Arc<Vec<String>>)>,
    /// The index is stale (or an `@` query missed): the loop dispatches `Action::RefreshFiles`; the store
    /// decides whether a build starts.
    refresh_wanted: bool,
    /// The host answer (`store.extension.answer_seq`) this list last followed.
    shell_seq: u64,
    /// The editor `(revision, cursor)` a `Shell` list opened at.
    shell_at: Option<(u64, usize)>,
}

/// `autocompleteMaxVisible`, clamped to 3..=20 as `Editor` does (the host default is 5).
fn max_visible(store: &Store) -> usize {
    usize::from(store.session.meta.settings.autocomplete_max_visible).clamp(3, 20)
}

impl PopupState {
    pub fn is_open(&self) -> bool {
        self.kind.is_some()
    }

    pub fn close(&mut self) {
        self.kind = None;
        self.items.clear();
        self.selected = 0;
        self.prefix.clear();
        self.empty_text = None;
        self.indexing = false;
        self.forced = false;
        self.awaiting_refresh = false;
    }

    /// Rows the open list takes under the editor box (the root layout reserves them, pushing the footer down as Node
    /// does): its window and foot, or the one placeholder row.
    pub fn height(&self, store: &Store) -> u16 {
        if !self.is_open() {
            return 0;
        }
        if self.items.is_empty() {
            return 1;
        }
        let rows = max_visible(store).min(self.items.len());
        let foot = self.items.len() > rows || self.prefix.starts_with('@');
        u16::try_from(rows + usize::from(foot)).unwrap_or(u16::MAX)
    }

    /// Moves the selection one row, wrapping at both ends (keys).
    pub fn move_selection(&mut self, delta: i32) {
        if self.items.is_empty() {
            return;
        }
        let len = self.items.len() as i64;
        let next = (self.selected as i64 + i64::from(delta)).rem_euclid(len);
        self.selected = usize::try_from(next).unwrap_or(0);
    }

    /// The wheel: one row per notch in its direction, stopping at the ends (`ListView.handleMouse`).
    pub fn scroll(&mut self, dy: i32) {
        if self.items.is_empty() || dy == 0 {
            return;
        }
        self.selected = if dy < 0 {
            self.selected.saturating_sub(1)
        } else {
            (self.selected + 1).min(self.items.len() - 1)
        };
    }

    /// Whether the last sync asked for a refresh (the index is stale), taken by the loop.
    pub fn take_refresh(&mut self) -> bool {
        std::mem::take(&mut self.refresh_wanted)
    }

    /// Recomputes the list when the editor, the index or the catalog changed.
    pub fn sync(&mut self, store: &Store) {
        let status = store.session.files_status.view(store.now);
        self.sync_with(store, status);
    }

    /// Follows the host's completion answer: its rows open the list, an answer without rows falls back to the file
    /// completion, and the list closes when the draft or the cursor moves. True while this decided the sync.
    fn sync_shell(&mut self, store: &Store, status: IndexStatus, cursor: usize) -> bool {
        let ext = &store.extension;
        if ext.answer_seq != self.shell_seq {
            self.shell_seq = ext.answer_seq;
            let Some(list) = ext.list.as_ref() else {
                return false;
            };
            self.dismissed = None;
            if list.items.is_empty() {
                let text = store.editor.text();
                let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
                let before = &text[line_start..cursor];
                match detect(
                    before,
                    line_start == 0,
                    Mode::Force,
                    &store.session.commands,
                ) {
                    Some(context) => self.apply(context, store, status, cursor, true),
                    None => self.close(),
                }
                return true;
            }
            self.close();
            self.kind = Some(PopupKind::Shell);
            self.prefix.clone_from(&list.prefix);
            self.trigger = cursor.saturating_sub(list.prefix.len());
            self.items = list
                .items
                .iter()
                .map(|item| PopupItem {
                    value: item.insert.clone(),
                    label: item.label.clone(),
                    description: item.description.clone().unwrap_or_default(),
                    kind: match item.kind.as_deref() {
                        Some("directory") => ItemKind::Directory,
                        Some("file") => ItemKind::File,
                        _ => ItemKind::Plain,
                    },
                    matches: Vec::new(),
                })
                .collect();
            self.selected = 0;
            self.shell_at = Some((store.editor.rev, cursor));
            return true;
        }
        if self.kind == Some(PopupKind::Shell) {
            if self.shell_at == Some((store.editor.rev, cursor)) {
                return true;
            }
            self.close();
            self.shell_at = None;
        }
        false
    }

    fn adopt_index(&mut self, store: &Store) {
        let ptr = Arc::as_ptr(&store.session.files) as usize;
        if ptr != self.store_index_ptr {
            self.store_index_ptr = ptr;
            self.index = store.session.files.clone();
            self.index_gen += 1;
        }
    }

    fn sync_with(&mut self, store: &Store, status: IndexStatus) {
        self.adopt_index(store);
        // Only a first build shows progress (`indexingStatus` is `building` until an index exists); a refresh keeps
        // ranking the old index.
        let indexing = self.index.is_empty() && status.first_build;
        let text = store.editor.text();
        let cursor = char_floor(text, store.editor.buffer.cursor());
        if self.sync_shell(store, status, cursor) {
            return;
        }
        let key = SyncKey {
            rev: store.editor.rev,
            cursor,
            index_gen: self.index_gen,
            landed: files::slow::landed(),
            commands: store.session.commands.len(),
            max_visible: max_visible(store),
            indexing,
            count: if indexing { status.count } else { 0 },
        };
        // What the last key armed applies to the change that key made, never to a later one.
        let from_key = std::mem::take(&mut self.keyed);
        let armed = std::mem::take(&mut self.armed);
        if self.synced.as_ref() == Some(&key) {
            return;
        }
        let rev_changed = self
            .synced
            .as_ref()
            .is_none_or(|prev| prev.rev != key.rev || prev.cursor != key.cursor);
        self.synced = Some(key);
        let was_open = self.is_open();
        if rev_changed {
            // `isDismissed`: the mark clears once the cursor has left the closed token.
            if self
                .dismissed
                .is_some_and(|dismissed| !inside_token(text, dismissed.start, cursor))
            {
                self.dismissed = None;
            }
            let text_changed = self.seen_text != text;
            if text_changed {
                self.seen_text.clear();
                self.seen_text.push_str(text);
            }
            // A paste (or the host replacing the draft) closes the list and does not reopen it.
            if was_open && text_changed && !from_key {
                self.close();
                return;
            }
        }
        if !was_open && !(rev_changed && from_key && armed) {
            return;
        }
        let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
        let before = &text[line_start..cursor];
        let mode = match (was_open, self.forced) {
            (true, true) => Mode::Force,
            (true, false) => Mode::Open,
            _ => Mode::Natural,
        };
        let Some(context) = detect(before, line_start == 0, mode, &store.session.commands) else {
            self.close();
            return;
        };
        if self.dismissed.is_some() {
            self.close();
            return;
        }
        self.apply(context, store, status, cursor, mode == Mode::Force);
    }

    fn apply(
        &mut self,
        context: Context,
        store: &Store,
        status: IndexStatus,
        cursor: usize,
        forced: bool,
    ) {
        let Some(built) = self.build(&context, store, status) else {
            self.close();
            return;
        };
        let same = self.kind == Some(built.kind) && self.prefix == built.prefix;
        self.trigger = cursor.saturating_sub(built.prefix.len());
        self.forced = forced;
        self.kind = Some(built.kind);
        self.empty_text = built.empty_text;
        self.indexing = built.indexing;
        self.items = built.items;
        let best = best_match(&self.items, &built.prefix);
        self.prefix = built.prefix;
        self.selected = if same {
            self.selected.min(self.items.len().saturating_sub(1))
        } else {
            best.unwrap_or(0)
        };
    }

    fn build(&mut self, context: &Context, store: &Store, status: IndexStatus) -> Option<Built> {
        self.awaiting_refresh = false;
        match context {
            Context::At(prefix) => {
                let (items, indexing) = self.file_items(prefix, store, status);
                let empty_text = items.is_empty().then(|| {
                    if indexing {
                        format!("Indexing… {} files", group_thousands(status.count))
                    } else {
                        no_files_text(prefix)
                    }
                });
                Some(Built {
                    kind: PopupKind::File,
                    prefix: prefix.clone(),
                    items,
                    empty_text,
                    indexing,
                })
            }
            Context::CommandName(prefix) => {
                let menu = menu_commands(store);
                let items = command_rows(&menu, &prefix[1..])
                    .into_iter()
                    .map(|index| command_item(&menu[index]))
                    .collect::<Vec<_>>();
                (!items.is_empty()).then(|| Built {
                    kind: PopupKind::Command,
                    prefix: prefix.clone(),
                    items,
                    empty_text: None,
                    indexing: false,
                })
            }
            Context::Skill(prefix) => {
                let menu: Vec<MenuCommand> = menu_commands(store)
                    .into_iter()
                    .filter(|row| row.skill)
                    .collect();
                let items = command_rows(&menu, &prefix[1..])
                    .into_iter()
                    .map(|index| command_item(&menu[index]))
                    .collect::<Vec<_>>();
                (!items.is_empty()).then(|| Built {
                    kind: PopupKind::Skill,
                    prefix: prefix.clone(),
                    items,
                    empty_text: None,
                    indexing: false,
                })
            }
            Context::Argument { command, text } => {
                let entry = store
                    .session
                    .commands
                    .iter()
                    .find(|entry| &entry.name == command)?;
                let items = if entry.argument_kind.as_deref() == Some("path") {
                    Self::path_items(store, text)
                } else {
                    argument_items(store, entry, text)
                };
                let kind = if entry.argument_kind.as_deref() == Some("path") {
                    PopupKind::Path
                } else {
                    PopupKind::Argument
                };
                (!items.is_empty()).then(|| Built {
                    kind,
                    prefix: text.clone(),
                    items,
                    empty_text: None,
                    indexing: false,
                })
            }
            Context::Path(prefix) => {
                let items = Self::path_items(store, prefix);
                (!items.is_empty()).then(|| Built {
                    kind: PopupKind::Path,
                    prefix: prefix.clone(),
                    items,
                    empty_text: None,
                    indexing: false,
                })
            }
        }
    }

    fn path_items(store: &Store, prefix: &str) -> Vec<PopupItem> {
        let cwd = cwd_path(store);
        files::suggest_paths(&cwd, home_dir(store), prefix)
            .into_iter()
            .map(|suggestion| PopupItem {
                label: clean_line(&suggestion.label),
                description: String::new(),
                kind: if suggestion.is_dir {
                    ItemKind::Directory
                } else {
                    ItemKind::File
                },
                matches: Vec::new(),
                value: suggestion.value,
            })
            .collect()
    }

    /// `@` rows: the index (or a directory outside the workspace) ranked against the query.
    fn file_items(
        &mut self,
        prefix: &str,
        store: &Store,
        status: IndexStatus,
    ) -> (Vec<PopupItem>, bool) {
        let indexing = self.index.is_empty() && status.first_build;
        let (raw, _, quoted) = files::parse_path_prefix(prefix);
        let cwd = cwd_path(store);
        let home = home_dir(store);
        let scoped = resolve_scoped(&cwd, home, raw);
        let query = scoped.as_ref().map_or(raw, |scope| scope.query.as_str());

        // The entries to rank: a contiguous slice of a sorted list, each with the scope prefix cut off.
        let (list, range, strip, inside) = match &scoped {
            None => (self.index.clone(), 0..self.index.len(), 0, true),
            Some(scope) => match scope.inside {
                Some(ref relative) => {
                    let list = self.index.clone();
                    let wanted = if relative.is_empty() {
                        String::new()
                    } else {
                        format!("{relative}/")
                    };
                    let start = list.partition_point(|entry| entry.as_str() < wanted.as_str());
                    let end = start
                        + list[start..]
                            .iter()
                            .take_while(|entry| entry.starts_with(&wanted))
                            .count();
                    (list, start..end, wanted.len(), true)
                }
                None => {
                    let deep = !scope.query.is_empty();
                    let cached = self
                        .scope
                        .as_ref()
                        .filter(|(dir, was_deep, _)| *dir == scope.base_dir && *was_deep == deep)
                        .map(|(_, _, list)| list.clone());
                    let list = cached.unwrap_or_else(|| {
                        // A walk that has not landed shows no rows and is not kept: the loop wakes when it does.
                        let Some(walked) = files::walk_scope_within(&scope.base_dir, deep) else {
                            return Arc::new(Vec::new());
                        };
                        let list = Arc::new(walked);
                        self.scope = Some((scope.base_dir.clone(), deep, list.clone()));
                        list
                    });
                    let len = list.len();
                    (list, 0..len, 0, false)
                }
            },
        };

        let entry = |index: usize| -> Option<(&str, bool)> {
            let full = list.get(range.start + index)?.get(strip..)?;
            let path = full.trim_end_matches('/');
            (!path.is_empty()).then_some((path, full.ends_with('/')))
        };
        let count = range.len();
        let mut ranked: Vec<usize> = Vec::new();
        if query.is_empty() {
            let mut top: Vec<(usize, &str, bool)> = (0..count)
                .filter_map(|index| entry(index).map(|(path, dir)| (index, path, dir)))
                .filter(|(_, path, _)| !path.contains('/'))
                .collect();
            top.sort_by(|a, b| {
                b.2.cmp(&a.2)
                    .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
                    .then_with(|| a.1.cmp(b.1))
            });
            ranked.extend(
                top.into_iter()
                    .take(MAX_PATH_SUGGESTIONS)
                    .map(|(index, ..)| index),
            );
            self.narrow = Narrow::default();
        } else {
            let span = (range.start, range.end);
            let narrowed = self
                .narrow
                .source
                .as_ref()
                .is_some_and(|source| Arc::ptr_eq(source, &list))
                && self.narrow.range == span
                && !self.narrow.query.is_empty()
                && query.starts_with(&self.narrow.query);
            let candidates: Vec<usize> = if narrowed {
                self.narrow.matched.clone()
            } else {
                (0..count).collect()
            };
            let case_sensitive = query != query.to_lowercase();
            let wanted: Vec<char> = if case_sensitive {
                query.chars().collect()
            } else {
                query.to_lowercase().chars().collect()
            };
            let mut matcher = PathMatcher::default();
            let mut matched = Vec::new();
            let mut scored: Vec<(usize, f64, bool, usize)> = Vec::new();
            for index in candidates {
                let Some((path, dir)) = entry(index) else {
                    continue;
                };
                if !contains_subsequence(path, &wanted, case_sensitive) {
                    continue;
                }
                let Some(hit) = matcher.match_path(query, path) else {
                    continue;
                };
                matched.push(index);
                // `path.length` counts UTF-16 units.
                let length = path.chars().map(char::len_utf16).sum::<usize>();
                scored.push((index, hit.score, dir, length));
            }
            // `compareRanked`: higher score, then directories, shorter paths, then by name. Paths are unique, so the
            // order is total and only the best 50 need sorting (`insertTop`).
            let compare = |a: &(usize, f64, bool, usize), b: &(usize, f64, bool, usize)| {
                b.1.total_cmp(&a.1)
                    .then_with(|| b.2.cmp(&a.2))
                    .then_with(|| a.3.cmp(&b.3))
                    .then_with(|| entry(a.0).map(|e| e.0).cmp(&entry(b.0).map(|e| e.0)))
            };
            if scored.len() > MAX_PATH_SUGGESTIONS {
                scored.select_nth_unstable_by(MAX_PATH_SUGGESTIONS - 1, compare);
                scored.truncate(MAX_PATH_SUGGESTIONS);
            }
            scored.sort_by(compare);
            ranked.extend(scored.iter().map(|hit| hit.0));
            self.narrow = Narrow {
                source: Some(list.clone()),
                range: span,
                query: query.to_string(),
                matched,
            };
        }

        let mut matcher = PathMatcher::default();
        let items: Vec<PopupItem> = ranked
            .into_iter()
            .filter_map(|index| {
                let (path, dir) = entry(index)?;
                let positions = if query.is_empty() {
                    Vec::new()
                } else {
                    matcher.match_path(query, path)?.positions
                };
                let display = match &scoped {
                    Some(scope) if scope.display_base == "/" => format!("/{path}"),
                    Some(scope) => format!("{}{path}", scope.display_base),
                    None => path.to_string(),
                };
                let completion = if dir {
                    format!("{display}/")
                } else {
                    display.clone()
                };
                let base_start = path
                    .chars()
                    .rev()
                    .position(|ch| ch == '/')
                    .map_or(0, |back| path.chars().count() - back);
                let matches = positions
                    .into_iter()
                    .filter(|&at| at >= base_start)
                    .map(|at| at - base_start)
                    .collect();
                let name = path.rsplit('/').next().unwrap_or(path);
                Some(PopupItem {
                    value: files::completion_value(&completion, true, quoted),
                    label: format!("{}{}", clean_line(name), if dir { "/" } else { "" }),
                    description: clean_line(&display),
                    kind: if dir {
                        ItemKind::Directory
                    } else {
                        ItemKind::File
                    },
                    matches,
                })
            })
            .collect();

        // A stale index is rebuilt in the background (`getFileIndex`); a miss inside the workspace waits for the
        // rebuild and ranks again (`refreshFileIndexNow`): the list re-ranks when the new index lands.
        self.awaiting_refresh = false;
        if inside && !indexing {
            let miss = items.is_empty();
            let due = files::refresh_due(&store.session.files_status, store.now);
            if due {
                self.refresh_wanted = true;
            }
            self.awaiting_refresh = miss && (due || status.building);
        }
        (items, indexing)
    }
}

/// The query's characters appear in order (the cheap test before the aligned match).
fn contains_subsequence(path: &str, wanted: &[char], case_sensitive: bool) -> bool {
    let mut next = 0usize;
    for ch in path.chars() {
        let Some(&want) = wanted.get(next) else {
            return true;
        };
        let have = if case_sensitive {
            ch
        } else {
            ch.to_lowercase().next().unwrap_or(ch)
        };
        if have == want {
            next += 1;
        }
    }
    next >= wanted.len()
}

fn home_dir(store: &Store) -> &str {
    store.session.meta.home.as_deref().unwrap_or("")
}

/// `at` clamped to the text and moved back to a character boundary.
fn char_floor(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The editor text and its cursor (a character boundary).
fn text_and_cursor(store: &Store) -> (&str, usize) {
    let text = store.editor.text();
    (text, char_floor(text, store.editor.buffer.cursor()))
}

fn cwd_path(store: &Store) -> PathBuf {
    match store.session.cwd() {
        "" => PathBuf::from("."),
        cwd => PathBuf::from(cwd),
    }
}

struct Scoped {
    base_dir: PathBuf,
    query: String,
    display_base: String,
    /// The directory relative to the working directory when it is inside it (`""` for the directory itself).
    inside: Option<String>,
}

/// `src/x`, `../x`, `~/x`, `/abs/x`: the directory part and the fuzzy rest (`resolveScopedFuzzyQuery`). `~/` needs
/// the host's home directory (`host.meta.home`); without one it is no scope.
fn resolve_scoped(cwd: &Path, home: &str, raw: &str) -> Option<Scoped> {
    let normalized = files::to_display_path(raw);
    let slash = normalized.rfind('/')?;
    let display_base = normalized[..=slash].to_string();
    let query = normalized[slash + 1..].to_string();
    let base_dir = if let Some(rest) = display_base.strip_prefix("~/") {
        if home.is_empty() {
            return None;
        }
        Path::new(home).join(rest)
    } else if display_base.starts_with('/') {
        PathBuf::from(&display_base)
    } else {
        cwd.join(&display_base)
    };
    if files::is_directory(&base_dir) != Some(true) {
        return None;
    }
    let inside = lexical_relative(cwd, &base_dir);
    Some(Scoped {
        base_dir,
        query,
        display_base,
        inside,
    })
}

/// `target` below `base` (lexically, `.` and `..` resolved): the relative path, or `None` outside it.
fn lexical_relative(base: &Path, target: &Path) -> Option<String> {
    fn parts(path: &Path) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for part in path.to_string_lossy().split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    out.pop();
                }
                other => out.push(other.to_string()),
            }
        }
        out
    }
    let base = parts(base);
    let target = parts(target);
    target
        .strip_prefix(base.as_slice())
        .map(|rest| rest.join("/"))
}

fn group_thousands(count: usize) -> String {
    let digits = count.to_string();
    let mut out = String::new();
    for (at, ch) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(' ');
        }
        out.push(ch);
    }
    out
}

fn no_files_text(prefix: &str) -> String {
    let query = prefix[1..].strip_prefix('"').unwrap_or(&prefix[1..]);
    if query.is_empty() {
        "No files found".to_string()
    } else {
        format!("No files match \"{query}\"")
    }
}

fn command_item(row: &MenuCommand) -> PopupItem {
    PopupItem {
        value: row.name.clone(),
        label: clean_line(&row.name),
        description: row.detail.clone(),
        kind: ItemKind::Command,
        matches: Vec::new(),
    }
}

/// Argument rows: values starting with the text; with none, a fuzzy match. `/help` lists the commands themselves.
fn argument_items(store: &Store, entry: &CommandEntry, text: &str) -> Vec<PopupItem> {
    let plain = |value: &str, description: &str| PopupItem {
        value: value.to_string(),
        label: clean_line(value),
        description: clean_line(description).trim().to_string(),
        kind: ItemKind::Plain,
        matches: Vec::new(),
    };
    if entry.argument_values.is_empty() {
        if entry.name != "help" {
            return Vec::new();
        }
        let menu = menu_commands(store);
        let names: Vec<&str> = menu.iter().map(|row| row.name.as_str()).collect();
        return fuzzy::fuzzy_filter(&names, text)
            .into_iter()
            .map(|index| {
                let command = &store
                    .session
                    .commands
                    .iter()
                    .find(|c| c.name == menu[index].name);
                plain(
                    &menu[index].name,
                    command.map_or("", |command| command.description.as_str()),
                )
            })
            .collect();
    }
    let starting: Vec<&String> = entry
        .argument_values
        .iter()
        .filter(|value| value.starts_with(text))
        .collect();
    if !starting.is_empty() {
        return starting.into_iter().map(|value| plain(value, "")).collect();
    }
    fuzzy::fuzzy_filter(&entry.argument_values, text)
        .into_iter()
        .map(|index| plain(&entry.argument_values[index], ""))
        .collect()
}

/// The first row whose value is the prefix, else the first whose value starts with it.
fn best_match(items: &[PopupItem], prefix: &str) -> Option<usize> {
    if prefix.is_empty() {
        return None;
    }
    if let Some(exact) = items.iter().position(|item| item.value == prefix) {
        return Some(exact);
    }
    items.iter().position(|item| item.value.starts_with(prefix))
}

/// True while the cursor is on the dismissed `@` token, after its `@` and before it ends.
fn inside_token(text: &str, start: usize, cursor: usize) -> bool {
    if cursor <= start || !text.is_char_boundary(start) || !text[start..].starts_with('@') {
        return false;
    }
    let segment = &text[start..cursor];
    let ended = match segment.strip_prefix("@\"") {
        Some(rest) => rest.contains('"'),
        None => segment.chars().any(char::is_whitespace),
    };
    !ended
}

// ---------------------------------------------------------------------------------------------------------------
// Accepting
// ---------------------------------------------------------------------------------------------------------------

impl PopupState {
    /// The edit that completes the prefix with `item` (`applyCompletion`); `None` when the text before the cursor no
    /// longer ends in the prefix.
    fn completion_edit(&self, item: &PopupItem, text: &str, cursor: usize) -> Option<Edit> {
        let start = cursor.checked_sub(self.prefix.len())?;
        if text.get(start..cursor)? != self.prefix {
            return None;
        }
        let after = text.get(cursor..)?;
        let quoted_prefix = self.prefix.starts_with('"') || self.prefix.starts_with("@\"");
        let trailing_quote = item.value.ends_with('"');
        // The quote the value closes replaces the one already after the cursor.
        let end = if quoted_prefix && trailing_quote && after.starts_with('"') {
            cursor + 1
        } else {
            cursor
        };
        let (insert, back) = match self.kind {
            Some(PopupKind::Command | PopupKind::Skill) => (format!("/{} ", item.value), 0),
            // A directory's closing quote stays after the cursor so the user keeps completing inside it.
            _ if item.kind == ItemKind::Directory => {
                (item.value.clone(), usize::from(trailing_quote))
            }
            // `@` files get a trailing space; arguments and plain paths insert the value alone.
            _ if self.prefix.starts_with('@') => (format!("{} ", item.value), 0),
            _ => (item.value.clone(), 0),
        };
        let cursor_after = (back > 0).then(|| start + insert.len() - back);
        Some(Edit {
            start,
            end,
            text: insert,
            cursor: cursor_after,
        })
    }
}

impl Edit {
    /// The editor actions: the replacement, then the cursor when it does not end the inserted text.
    fn actions(self) -> Vec<Action> {
        let mut actions = vec![Action::Editor(EditorAction::ReplaceRange {
            start: self.start,
            end: self.end,
            text: self.text,
        })];
        if let Some(cursor) = self.cursor {
            actions.push(Action::Editor(EditorAction::SetCursor(cursor)));
        }
        actions
    }
}

/// Accepts item `index` (a click, Tab, or Right on a directory): inserts it, then a directory in an `@` list reopens
/// on its children and a command continues with its arguments (`acceptCompletion`, `continueCommandCompletion`).
pub fn accept_index(view: &mut ViewState, index: usize, store: &Store) -> Vec<Action> {
    view.popup.sync(store);
    let popup = &mut view.popup;
    let Some(item) = popup.items.get(index).cloned() else {
        return Vec::new();
    };
    let (text, cursor) = text_and_cursor(store);
    let Some(edit) = popup.completion_edit(&item, text, cursor) else {
        popup.close();
        return Vec::new();
    };
    let drill = popup.prefix.starts_with('@') && item.kind == ItemKind::Directory;
    // The text before the cursor once inserted: a slash command (first line) that ends in whitespace lists arguments.
    let line_start = text[..edit.start].rfind('\n').map_or(0, |at| at + 1);
    let head = &text[line_start..edit.start];
    let continues = line_start == 0
        && format!("{head}{}", edit.text).trim_start().starts_with('/')
        && edit.text.ends_with(char::is_whitespace);
    popup.close();
    popup.dismissed = None;
    popup.armed = drill || continues;
    popup.keyed = true;
    edit.actions()
}

fn plain_chars(key: &KeyEvent) -> Option<char> {
    match key.code {
        KeyCode::Char(ch)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            Some(ch)
        }
        _ => None,
    }
}

/// The draft starts with `!` and the cursor is on its first line: the host's shell completion applies.
fn is_shell_line(store: &Store) -> bool {
    let (text, cursor) = text_and_cursor(store);
    text.trim_start().starts_with('!') && !text[..cursor].contains('\n')
}

/// Tab with no list: a command list inside a slash command, else a forced file list (one match inserts at once).
fn tab_completion(view: &mut ViewState, store: &Store) -> KeyOutcome {
    let status = store.session.files_status.view(store.now);
    let popup = &mut view.popup;
    popup.dismissed = None;
    popup.adopt_index(store);
    let (text, cursor) = text_and_cursor(store);
    let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
    let before = &text[line_start..cursor];
    let first_line = line_start == 0;
    let slash_context = first_line && before.trim_start().starts_with('/');
    let (context, forced) = if slash_context {
        (
            detect(before, first_line, Mode::Open, &store.session.commands),
            false,
        )
    } else {
        let trimmed = before.trim();
        if trimmed.starts_with('/') && !trimmed.contains(' ') {
            return KeyOutcome::consumed();
        }
        (
            detect(before, first_line, Mode::Force, &store.session.commands),
            true,
        )
    };
    let Some(context) = context else {
        return KeyOutcome::consumed();
    };
    let Some(built) = popup.build(&context, store, status) else {
        return KeyOutcome::consumed();
    };
    if forced && built.items.len() == 1 {
        // An explicit Tab with one match inserts it at once (`insertCompletion` only: no list follows).
        popup.prefix = built.prefix;
        popup.kind = Some(built.kind);
        let item = built.items[0].clone();
        let edit = popup.completion_edit(&item, text, cursor);
        popup.close();
        popup.keyed = true;
        return edit.map_or_else(KeyOutcome::consumed, |edit| {
            KeyOutcome::Consumed(edit.actions())
        });
    }
    popup.apply(context, store, status, cursor, forced);
    KeyOutcome::consumed()
}

/// CJK letters (`cjkBreakRegex`: Han, Hiragana, Katakana, Hangul, Bopomofo, with their punctuation).
fn is_cjk(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x1100..=0x11FF
            | 0x2E80..=0x2FFF
            | 0x3000..=0x31FF
            | 0x3200..=0x9FFF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7FF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x3FFFF
    )
}

/// The key may open a closed list with the change it makes (`typingTriggersAutocomplete`, and
/// `refreshAutocompleteAfterDelete` for character deletes); `detect` then decides whether the text asks for one.
fn arms(key: &KeyEvent, store: &Store) -> bool {
    if let Some(ch) = plain_chars(key) {
        return matches!(ch, '/' | '@' | '#' | '.' | '-' | '_')
            || ch.is_ascii_alphanumeric()
            || is_cjk(ch);
    }
    store
        .keymap
        .command(KeyContext::Editor, key)
        .is_some_and(|command| command == cmd::DELETE_BACK || command == cmd::DELETE_FORWARD)
}

/// `tui.select.cancel` closes the list unless another app action owns the key: Esc (`app.interrupt`) and Ctrl+C
/// (`app.clear`) yield to an open list, so the first press closes only the list and keeps the draft.
fn cancels(key: &KeyEvent, store: &Store) -> bool {
    store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL)
        && store
            .keymap
            .command(KeyContext::Global, key)
            .is_none_or(|global| matches!(global, cmd::INTERRUPT | cmd::CLEAR))
}

/// Exactly `ctrl+<ch>` (`matchesKey(data, "ctrl+p")`): `shift+ctrl+p` stays the model cycle.
fn is_ctrl(key: &KeyEvent, ch: char) -> bool {
    key.code == KeyCode::Char(ch) && key.modifiers == KeyModifiers::CONTROL
}

/// Popup keys: Tab with no list, and the list's keys while it is open.
pub fn handle_key(view: &mut ViewState, key: &KeyEvent, store: &Store) -> KeyOutcome {
    view.popup.sync(store);
    if key.kind == KeyEventKind::Release {
        return KeyOutcome::Pass;
    }
    // The change this key makes is typed (not a paste), and may open a closed list.
    view.popup.keyed = true;
    view.popup.armed = arms(key, store);
    if plain_chars(key).is_some_and(|ch| matches!(ch, '@' | '#')) {
        // A new trigger character reopens a list the user closed with Esc.
        view.popup.dismissed = None;
    }
    if !view.popup.is_open() {
        if store.keymap.command(KeyContext::Editor, key) == Some(cmd::TAB) {
            view.popup.armed = false;
            if store.extension.editor_complete && is_shell_line(store) {
                return KeyOutcome::action(Action::Extension(ExtensionAction::Complete));
            }
            return tab_completion(view, store);
        }
        return KeyOutcome::Pass;
    }

    if cancels(key, store) {
        let popup = &mut view.popup;
        if popup.prefix.starts_with('@') {
            popup.dismissed = Some(Dismissed {
                start: popup.trigger,
            });
        }
        popup.close();
        popup.armed = false;
        return KeyOutcome::consumed();
    }
    if is_ctrl(key, 'p') || is_ctrl(key, 'n') {
        view.popup
            .move_selection(if is_ctrl(key, 'p') { -1 } else { 1 });
        return KeyOutcome::consumed();
    }
    if let Some(command) = store.keymap.command(KeyContext::List, key) {
        match command {
            cmd::SELECT_UP => {
                view.popup.move_selection(-1);
                return KeyOutcome::consumed();
            }
            cmd::SELECT_DOWN => {
                view.popup.move_selection(1);
                return KeyOutcome::consumed();
            }
            cmd::SELECT_CONFIRM => return confirm(view, store),
            _ => {}
        }
    }
    let command = store.keymap.command(KeyContext::Editor, key);
    if command == Some(cmd::CURSOR_RIGHT) {
        let drill = (view.popup.prefix.starts_with('@')
            || view.popup.kind == Some(PopupKind::Path))
            && view
                .popup
                .items
                .get(view.popup.selected)
                .is_some_and(|item| item.kind == ItemKind::Directory);
        if drill {
            let selected = view.popup.selected;
            return KeyOutcome::Consumed(accept_index(view, selected, store));
        }
    }
    if command == Some(cmd::TAB) {
        if view.popup.items.get(view.popup.selected).is_some() {
            let selected = view.popup.selected;
            return KeyOutcome::Consumed(accept_index(view, selected, store));
        }
        return KeyOutcome::consumed();
    }
    KeyOutcome::Pass
}

/// Enter: inserts the selected row; a command name (or an argument typed in full) then runs. Nothing follows an
/// insert that does not run (`cancelAutocomplete`).
fn confirm(view: &mut ViewState, store: &Store) -> KeyOutcome {
    let popup = &mut view.popup;
    popup.armed = false;
    let Some(item) = popup.items.get(popup.selected).cloned() else {
        // An `@` list still indexing has nothing to insert; Enter must not send the half-typed prompt.
        return if popup.indexing {
            KeyOutcome::consumed()
        } else {
            KeyOutcome::Pass
        };
    };
    if item.kind == ItemKind::Directory {
        // A directory opens (its entries list next); it is never the finished answer.
        let selected = popup.selected;
        return KeyOutcome::Consumed(accept_index(view, selected, store));
    }
    let (text, cursor) = text_and_cursor(store);
    let Some(edit) = popup.completion_edit(&item, text, cursor) else {
        popup.close();
        return KeyOutcome::Pass;
    };
    let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
    let before = &text[line_start..cursor];
    let at_input_start = line_start == 0 && text[..edit.start].trim().is_empty();
    let mid_input_skill = !at_input_start && ends_in_slash_token(before).is_some();
    let command_argument = line_start == 0 && before.trim_start().starts_with('/');
    let mut inserted = String::with_capacity(text.len() + edit.text.len());
    inserted.push_str(&text[..edit.start]);
    inserted.push_str(&edit.text);
    inserted.push_str(&text[edit.end.min(text.len())..]);
    let exact = command_argument && inserted.trim_end() == text.trim_end();
    let runs =
        ((at_input_start || command_argument) && popup.prefix.starts_with('/') && !mid_input_skill)
            || exact;
    popup.close();
    popup.dismissed = None;
    let mut actions = edit.actions();
    if runs {
        actions.push(Action::Submit(SubmitKind::Default));
    }
    KeyOutcome::Consumed(actions)
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing (`SelectList.render`)
// ---------------------------------------------------------------------------------------------------------------

/// The end of `text` that fits `max`, with a leading `…` when it was cut (the nearest directories stay).
fn truncate_left(text: &str, max: usize) -> String {
    if str_width(text) <= max {
        return text.to_string();
    }
    let mut tail: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for grapheme in text.graphemes(true).rev() {
        let width = grapheme_width(grapheme);
        if used + width > max.saturating_sub(1) {
            break;
        }
        tail.push(grapheme);
        used += width;
    }
    tail.reverse();
    format!("…{}", tail.concat())
}

/// `src/ui/popup.rs` as `src/ui/`; empty at the top level.
fn parent_directory(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rfind('/').map_or("", |at| &trimmed[..=at])
}

struct RowStyles {
    selected: Style,
    selected_match: Style,
    plain: Style,
    matched: Style,
    directory: Style,
    description: Style,
}

impl RowStyles {
    fn new(theme: &Theme) -> Self {
        Self {
            selected: theme.style(Token::Accent),
            selected_match: theme.bold(Token::Accent),
            plain: Style::default(),
            matched: theme.bold(Token::Accent),
            directory: theme.style(Token::MdLink),
            description: theme.style(Token::Muted),
        }
    }
}

fn row_prefix(selected: bool) -> String {
    if selected {
        format!("{} ", glyphs::set().cursor)
    } else {
        "  ".to_string()
    }
}

fn command_row(
    item: &PopupItem,
    selected: bool,
    width: usize,
    column: usize,
    styles: &RowStyles,
) -> Vec<Span<'static>> {
    let prefix = row_prefix(selected);
    let prefix_width = str_width(&prefix);
    let style = if selected {
        styles.selected
    } else {
        styles.plain
    };
    if !item.description.is_empty() && width > 40 {
        let effective = column.min(width.saturating_sub(prefix_width + 4)).max(1);
        let max_primary = effective.saturating_sub(COLUMN_GAP).max(1);
        let value = clip(&item.label, max_primary);
        let value_width = str_width(&value);
        let spacing = " ".repeat(effective.saturating_sub(value_width).max(1));
        let start = prefix_width + value_width + spacing.len();
        let remaining = width as isize - start as isize - 2;
        if remaining > MIN_DESCRIPTION as isize {
            let description = truncate(&item.description, remaining as usize).into_owned();
            return if selected {
                vec![Span::styled(
                    format!("{prefix}{value}{spacing}{description}"),
                    styles.selected,
                )]
            } else {
                vec![
                    Span::styled(format!("{prefix}{value}"), style),
                    Span::styled(format!("{spacing}{description}"), styles.description),
                ]
            };
        }
    }
    let max_width = width.saturating_sub(prefix_width + 2).max(1);
    vec![Span::styled(
        format!("{prefix}{}", clip(&item.label, max_width)),
        style,
    )]
}

fn path_row(
    item: &PopupItem,
    selected: bool,
    width: usize,
    styles: &RowStyles,
) -> Vec<Span<'static>> {
    let prefix = row_prefix(selected);
    let prefix_width = str_width(&prefix);
    let shown = clip(&item.label, width.saturating_sub(prefix_width + 2).max(1));
    let base = if selected {
        styles.selected
    } else if item.kind == ItemKind::Directory {
        styles.directory
    } else {
        styles.plain
    };
    let highlight = if selected {
        styles.selected_match
    } else {
        styles.matched
    };
    let mut spans = vec![Span::styled(
        prefix,
        if selected {
            styles.selected
        } else {
            styles.plain
        },
    )];
    let mut run = String::new();
    let mut run_matched = false;
    for (offset, ch) in shown.chars().enumerate() {
        let is_match = item.matches.contains(&offset);
        if is_match != run_matched && !run.is_empty() {
            spans.push(Span::styled(
                std::mem::take(&mut run),
                if run_matched { highlight } else { base },
            ));
        }
        run_matched = is_match;
        run.push(ch);
    }
    if !run.is_empty() {
        spans.push(Span::styled(
            run,
            if run_matched { highlight } else { base },
        ));
    }
    let parent = parent_directory(&item.description);
    let room = width as isize - prefix_width as isize - str_width(&shown) as isize - 4;
    if !parent.is_empty() && room > 3 {
        spans.push(Span::styled(
            format!("  {}", truncate_left(parent, room as usize)),
            if selected {
                styles.selected
            } else {
                styles.description
            },
        ));
    }
    spans
}

/// The label column: the widest label in view plus a gap, within 12..=32 for a `/` list
/// (`SLASH_COMMAND_SELECT_LIST_LAYOUT`), else the fixed 32 of a list without a layout.
fn label_column(items: &[PopupItem], slash: bool) -> usize {
    let (min, max) = if slash {
        (COLUMN_MIN, COLUMN_MAX)
    } else {
        (COLUMN_DEFAULT, COLUMN_DEFAULT)
    };
    items
        .iter()
        .map(|item| str_width(&item.label) + COLUMN_GAP)
        .max()
        .unwrap_or(0)
        .clamp(min, max)
}

/// The rows in view: `[start, end)`, the selection centred.
fn window(selected: usize, count: usize, rows: usize) -> (usize, usize) {
    let top = (selected.saturating_sub(rows / 2)).min(count.saturating_sub(rows));
    (top, (top + rows).min(count))
}

/// The foot: `a–b/total` while the list scrolls, then the hint; none when neither shows.
fn foot_text(
    start: usize,
    end: usize,
    count: usize,
    hint: Option<&str>,
    width: usize,
) -> Option<String> {
    let position = (start > 0 || end < count).then(|| format!("{}–{end}/{count}", start + 1));
    let text = match (position, hint) {
        (None, None) => return None,
        (Some(position), Some(hint)) => format!("  {position}  {hint}"),
        (Some(text), None) => format!("  {text}"),
        (None, Some(text)) => format!("  {text}"),
    };
    Some(truncate(&text, width).into_owned())
}

/// The popup component (drawn over what is below or above the editor box).
pub struct Popup;

impl Component for Popup {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        0
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        view.popup.sync(ctx.store);
        let popup = &view.popup;
        if !popup.is_open() {
            return;
        }
        let editor = view.editor.area;
        if editor.width < 4 || editor.height == 0 {
            return;
        }
        // The editor's content columns: inside the box (`│ `) and its `editorPaddingX` (`Editor.render`).
        let geometry = super::editor::geometry(
            editor.width,
            ctx.store.session.meta.settings.editor_padding_x,
        );
        let inset = if geometry.boxed { BOX_INSET } else { 0 } + geometry.padding;
        let x = editor.x + inset;
        let width = geometry
            .content
            .min(editor.width.saturating_sub(inset))
            .max(1);
        let width_cells = usize::from(width);
        let theme = ctx.theme;
        let styles = RowStyles::new(theme);
        let rows = max_visible(ctx.store);
        let hint = popup.prefix.starts_with('@').then_some(FILE_HINT);

        // The lines: item rows (with their item index), then the foot; or the one placeholder row.
        let mut lines: Vec<(Line<'static>, Option<usize>)> = Vec::new();
        if popup.items.is_empty() {
            let text = popup.empty_text.clone().unwrap_or_default();
            lines.push((
                Line::from(Span::styled(
                    truncate(&format!("  {text}"), width_cells).into_owned(),
                    styles.description,
                )),
                None,
            ));
        } else {
            let (start, end) = window(popup.selected, popup.items.len(), rows);
            let column = label_column(&popup.items[start..end], popup.prefix.starts_with('/'));
            for index in start..end {
                let item = &popup.items[index];
                let selected = index == popup.selected;
                let spans = match item.kind {
                    ItemKind::File | ItemKind::Directory => {
                        path_row(item, selected, width_cells, &styles)
                    }
                    ItemKind::Command | ItemKind::Plain => {
                        command_row(item, selected, width_cells, column, &styles)
                    }
                };
                lines.push((Line::from(spans), Some(index)));
            }
            if let Some(foot) = foot_text(start, end, popup.items.len(), hint, width_cells) {
                let style = if hint.is_some() {
                    theme.style(Token::Dim)
                } else {
                    styles.description
                };
                lines.push((Line::from(Span::styled(foot, style)), None));
            }
        }

        // Under the box when it fits, else above it.
        let height = u16::try_from(lines.len()).unwrap_or(u16::MAX);
        let below_y = editor.y + editor.height;
        let room_below = buf.area.bottom().saturating_sub(below_y);
        let y0 = if height <= room_below {
            below_y
        } else if editor.y >= area.y + height {
            editor.y - height
        } else {
            return;
        };
        let bounds = Rect {
            x,
            y: y0,
            width,
            height,
        }
        .intersection(buf.area);
        if bounds.is_empty() {
            return;
        }
        Clear.render(bounds, buf);
        view.interact
            .add(Region::scrollable(bounds, Target::Popup).accepts(Accepts::SCROLL));
        let row_width = usize::from(bounds.width);
        for (offset, (line, item)) in lines.iter().enumerate().take(usize::from(bounds.height)) {
            let y = bounds.y + u16::try_from(offset).unwrap_or(0);
            let clipped = crate::text::truncate_line(line, row_width);
            buf.set_line(bounds.x, y, &clipped, bounds.width);
            if let Some(index) = item {
                view.interact.add(
                    Region::new(
                        Rect {
                            x: bounds.x,
                            y,
                            width: bounds.width,
                            height: 1,
                        },
                        Target::PopupItem(*index),
                    )
                    .hover(HoverStyle::Bg(Token::SelectedBg)),
                );
            }
        }
        // The progress row counts up, and a miss re-ranks when the rebuild lands: a timer, so only while focused
        // (`kind: "info"` ticks through reduced motion). An idle list asks for no frame.
        let waiting = view.popup.indexing
            || (view.popup.awaiting_refresh
                && view.popup.kind == Some(PopupKind::File)
                && ctx.store.session.files_status.building);
        if waiting && ctx.focused {
            view.request_frame_in(INDEXING_TICK);
        }
    }
}

#[cfg(test)]
mod tests;
