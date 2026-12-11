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

mod commands;
mod detect;
mod draw;
mod keys;
mod paths;
use commands::*;
use detect::*;
pub use draw::*;
pub use keys::*;
use paths::*;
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
                    .iter()
                    .filter(|row| row.skill)
                    .cloned()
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

#[cfg(test)]
mod tests;
