//! The session picker (`/resume`): the layer for `ui.request pickSession`. Rows come from
//! `sessions.list{picker, scope}` (`overlay.data.sessions` and `session_extras`); two-line rows (title with the
//! fork-tree art, then live activity, age, start time, extras and message count with the least useful parts dropped
//! to fit), group labels (local day buckets, or folders in the all-folders scope) while sorted by recency, the sorts
//! `threaded` / `recent` / `fuzzy`, the search syntax (`re:<regex>`, `"exact phrase"`, fuzzy tokens), scope
//! all/current (Tab, the list is fetched again), named filter, path toggle, marks, preview (Space), delete with its own
//! confirmation (`sessions.remove`), the host's actions menu (`ui.response{value: path, action}`), loading, failure
//! and empty texts. The highlighted session stays highlighted across searches, sorts, filters and reloads. Enter, or
//! a click on the selected row, answers `ui.response{value: path}`; a click never answers the delete question.
//! Ctrl+R names the highlighted session in a field in the list's place (`renamePanel`: Enter saves a non-empty name
//! through `sessions.rename`, Esc goes back); the renamed row the host answers replaces the listed one, and a refusal
//! shows `Failed to rename`.
//!
//! A search also goes to the host (`sessions.list{picker, scope, query}`), which alone has the sessions' message text:
//! a row that matches only there is kept and says `matched in transcript`. The host names each folder's checkout
//! (`extras.worktree`), which the row, the folder label and the preview show as the picker reads it from disk.

use std::collections::{HashMap, HashSet};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use crate::keymap::cmd;
use crate::protocol::{
    PickSessionRequest, SessionExtras, SessionInfo, UiAnswer, UiRequest, UiState,
};
use crate::store::{Action, Outgoing, OverlayAction, Purpose, Store};
use crate::text::duration::{duration_from_ms, format_duration_compact};
use crate::text::{
    WrapOptions, civil_local, format_age, fuzzy, local_days_between, parse_iso_ms, str_width,
    truncate, truncate_line, wrap_plain,
};
use crate::theme::{Token, glyphs};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::pointer::PointerEvent;

use super::list_kit::{draw_lines, draw_search, position};
use super::picker::{
    FrameSpec, Nav, PickRow, RowsSpec, Window, cap_utf16, draw_rows, empty_line, hint, hint_line,
    is_cancel, key_text, move_hint, nav, open, paste_into, plain, row_click, type_in, wheel,
};

mod format;
mod keys;
mod query;
mod render;
mod rows;
use format::*;
use query::*;

/// How the list is ordered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sort {
    Threaded,
    Recent,
    Relevance,
}

impl Sort {
    fn next(self) -> Self {
        match self {
            Self::Threaded => Self::Recent,
            Self::Recent => Self::Relevance,
            Self::Relevance => Self::Threaded,
        }
    }

    fn word(self) -> &'static str {
        match self {
            Self::Threaded => "threaded",
            Self::Recent => "recent",
            Self::Relevance => "fuzzy",
        }
    }
}

#[derive(Debug, Clone)]
enum Mode {
    List,
    Preview,
    /// Paths to delete, waiting for Enter.
    Confirm(Vec<String>),
    /// Waiting for the host: how many.
    Deleting(usize),
    /// The actions menu: the highlighted action.
    Actions(usize),
    /// Typing a new name for the session at `path` (`renamePanel`).
    Rename {
        path: String,
        input: Box<std::cell::RefCell<crate::ui::editor::line::LineInput>>,
    },
    /// Waiting for the host's `sessions.rename` answer; holds `sessions_rev` from when it was sent, so a renamed row
    /// landing tells success from a refusal.
    Renaming(u64),
}

impl PartialEq for Mode {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::List, Self::List) | (Self::Preview, Self::Preview) => true,
            (Self::Confirm(a), Self::Confirm(b)) => a == b,
            (Self::Deleting(a), Self::Deleting(b)) => a == b,
            (Self::Actions(a), Self::Actions(b)) => a == b,
            (
                Self::Rename {
                    path: p1,
                    input: i1,
                },
                Self::Rename {
                    path: p2,
                    input: i2,
                },
            ) => p1 == p2 && i1.borrow().value() == i2.borrow().value(),
            (Self::Renaming(a), Self::Renaming(b)) => a == b,
            _ => false,
        }
    }
}

impl Eq for Mode {}

/// The longest session name the host takes (`sessions.rename`), in UTF-16 code units as its schema counts them.
const MAX_NAME: usize = 1000;

/// A line in the hint row's place: an info (accent) or error message.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Status {
    text: String,
    error: bool,
}

impl Status {
    fn info(text: impl Into<String>) -> Self {
        Self {
            text: plain(&text.into()),
            error: false,
        }
    }

    fn error(text: impl Into<String>) -> Self {
        Self {
            text: plain(&text.into()),
            error: true,
        }
    }
}

/// One displayed row.
struct Row<'a> {
    info: &'a SessionInfo,
    extras: Option<&'a SessionExtras>,
    /// The search matched only the session's messages (`isTranscriptOnlyMatch`, answered by the host).
    transcript_only: bool,
    modified: f64,
    /// The fork-tree art before the title.
    prefix: String,
    parent_title: Option<String>,
    group: Option<String>,
}

/// A session as the list sorts it: newest first.
#[derive(Clone, Copy)]
struct Listed<'a> {
    info: &'a SessionInfo,
    /// The session's place in the store's list, to find it again from the cached order.
    slot: usize,
    modified: f64,
    transcript_only: bool,
}

/// What the cached order was computed from: any change to one of these orders the rows again.
#[derive(Debug, Clone, PartialEq)]
struct OrderKey {
    query: String,
    sort: Sort,
    group: Option<bool>,
    named_only: bool,
    levels: usize,
    awaiting: bool,
    list_failed: bool,
    searched: Option<String>,
    sessions_rev: u64,
    removal_rev: u64,
    sessions: usize,
    extras: usize,
    only: Option<Vec<String>>,
}

type OrderRows = (Vec<(usize, f64, bool)>, std::rc::Rc<Vec<Node>>);

/// The rows' order for one `OrderKey`: which sessions, newest first or matched, and the fork tree over them. Painting
/// and every key press read it again, so the timestamps, sort and fuzzy match run once per change, not per frame.
struct CachedOrder {
    key: OrderKey,
    result: Result<OrderRows, String>,
}

/// One node of the flattened fork tree (`FlatSessionNode`).
struct Node {
    index: usize,
    depth: usize,
    last: bool,
    ancestors: Vec<bool>,
}

pub struct SessionLayer {
    id: u64,
    request_id: String,
    actions: Vec<String>,
    only: Option<HashSet<String>>,
    only_sorted: Option<Vec<String>>,
    scope_all: bool,
    /// A `sessions.list` answer is awaited; the rows wait for it (the old scope's rows are not shown).
    awaiting: bool,
    /// The last list request failed: the list is empty until the next one lands.
    list_failed: bool,
    seen_rev: u64,
    seen_removal: u64,
    sort: Sort,
    named_only: bool,
    show_path: bool,
    query: String,
    /// The search last sent to the host.
    search_sent: Option<String>,
    /// The search the listed rows' `matchedTranscript` marks answer: they count while the box still holds it.
    searched: Option<String>,
    selected: usize,
    /// The path of the session last highlighted, kept across every change of the rows (`keepingSelection`).
    selected_path: Option<String>,
    /// The user moved the cursor: a reload keeps the highlighted session instead of going back to the first.
    touched: bool,
    marks: HashSet<String>,
    mode: Mode,
    status: Option<Status>,
    window: Window,
    actions_window: Window,
    preview_scroll: std::cell::Cell<usize>,
    preview_max_scroll: std::cell::Cell<usize>,
    preview_page: std::cell::Cell<usize>,
    order_cache: std::cell::RefCell<Option<CachedOrder>>,
}

impl SessionLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let request = request(store, request_id)?;
        let only: Option<HashSet<String>> = request
            .only_sessions
            .as_ref()
            .map(|paths| paths.iter().cloned().collect());
        let only_sorted = only.as_ref().map(|only| {
            let mut sorted: Vec<String> = only.iter().cloned().collect();
            sorted.sort();
            sorted
        });
        Some(Self {
            id,
            request_id: request_id.to_string(),
            actions: request.actions.clone(),
            only,
            only_sorted,
            scope_all: request.initial_scope == "all",
            awaiting: store.overlay.data.sessions.is_none(),
            list_failed: false,
            seen_rev: store.overlay.data.sessions_rev,
            seen_removal: store.overlay.data.session_removal_rev,
            sort: Sort::Recent,
            named_only: false,
            show_path: false,
            query: request.initial_query.clone().unwrap_or_default(),
            // The store asked the host for this search with the first listing.
            search_sent: request
                .initial_query
                .clone()
                .filter(|query| !query.trim().is_empty()),
            searched: None,
            selected: 0,
            selected_path: None,
            touched: false,
            marks: HashSet::new(),
            mode: Mode::List,
            status: None,
            window: Window::default(),
            actions_window: Window::default(),
            preview_scroll: std::cell::Cell::new(0),
            preview_max_scroll: std::cell::Cell::new(0),
            preview_page: std::cell::Cell::new(1),
            order_cache: std::cell::RefCell::new(None),
        })
    }

    fn is_current(store: &Store, info: &SessionInfo) -> bool {
        let meta = &store.session.meta;
        (!info.path.is_empty() && meta.session_file.as_deref() == Some(info.path.as_str()))
            || (meta.session_file.is_none() && meta.session_id.as_deref() == Some(info.id.as_str()))
    }

    fn group_mode(&self) -> Option<bool> {
        // Only a list in recency order is divided: by folder in the all-folders scope, else by day.
        (self.sort == Sort::Recent).then_some(self.scope_all)
    }

    fn count(&self, store: &Store) -> usize {
        if self.awaiting || self.list_failed {
            return 0;
        }
        if self.only.is_none() && !self.named_only && self.query.trim().is_empty() {
            return store.overlay.data.sessions.as_ref().map_or(0, Vec::len);
        }
        self.ordered(store, 0).map_or(0, |order| order.nodes.len())
    }

    fn paths<'a>(&self, store: &'a Store) -> Vec<&'a str> {
        let Ok(order) = self.ordered(store, 0) else {
            return Vec::new();
        };
        order
            .nodes
            .iter()
            .map(|node| order.list[node.index].info.path.as_str())
            .collect()
    }

    fn path_at(&self, store: &Store, index: usize) -> Option<String> {
        let order = self.ordered(store, 0).ok()?;
        Some(order.list[order.nodes.get(index)?.index].info.path.clone())
    }

    /// Runs a change to the rows, then highlights the session highlighted before (or the last one that was), else the
    /// same index, clamped (`keepingSelection`).
    fn keeping_selection(&mut self, store: &Store, change: impl FnOnce(&mut Self)) {
        let before = self
            .path_at(store, self.selected)
            .or(self.selected_path.clone());
        self.selected_path = before.clone();
        change(self);
        let paths = self.paths(store);
        self.selected = before
            .and_then(|path| paths.iter().position(|known| *known == path))
            .unwrap_or_else(|| self.selected.min(paths.len().saturating_sub(1)));
    }

    fn answer(&self, path: String, action: Option<String>) -> Action {
        let answer = UiAnswer::Value(path);
        match action {
            Some(action) => Action::Overlay(OverlayAction::AnswerUiAction {
                request_id: self.request_id.clone(),
                answer,
                action,
            }),
            None => Action::Overlay(OverlayAction::AnswerUi {
                request_id: self.request_id.clone(),
                answer,
            }),
        }
    }

    fn close(&self) -> Action {
        Action::Overlay(OverlayAction::Close(self.id))
    }

    /// Why a session cannot be deleted from the picker, or `None` (`deleteRefusal`).
    fn refusal(store: &Store, row: &Row<'_>) -> Option<&'static str> {
        if Self::is_current(store, row.info) {
            Some("Cannot delete the currently active session")
        } else if row.info.path.is_empty() {
            Some("This session has no file yet")
        } else if row.extras.is_some_and(|extras| extras.live == Some(true)) {
            Some("This session is open in another Octocode process; close it there first")
        } else {
            None
        }
    }

    fn facts(&self) -> Vec<(String, Token)> {
        let mut facts = vec![(
            if self.scope_all {
                "all folders"
            } else {
                "this folder"
            }
            .to_string(),
            Token::Muted,
        )];
        if self.awaiting {
            facts.push((
                format!("loading{}", crate::theme::glyphs::set().ellipsis),
                Token::Muted,
            ));
        }
        if self.named_only {
            facts.push(("named only".to_string(), Token::Muted));
        }
        if !self.marks.is_empty() {
            facts.push((format!("{} marked", self.marks.len()), Token::Error));
        }
        facts.push((self.sort.word().to_string(), Token::Muted));
        facts
    }

    fn apply_removal(&mut self, store: &Store) {
        let Some(removal) = store.overlay.data.session_removal.as_ref() else {
            return;
        };
        for path in &removal.removed {
            self.marks.remove(path);
        }
        let moved_to_trash = removal.method.as_deref() == Some("trash");
        let count = removal.removed.len();
        let done = match (count, moved_to_trash) {
            (0, _) => String::new(),
            (1, true) => "Session moved to trash".to_string(),
            (1, false) => "Session deleted".to_string(),
            (n, true) => format!("{n} sessions moved to trash"),
            (n, false) => format!("{n} sessions deleted"),
        };
        let kept = if removal.problems.is_empty() {
            String::new()
        } else {
            format!(
                "{} not deleted: {}",
                removal.problems.len(),
                removal.problems.join("; ")
            )
        };
        let text = [done, kept]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(glyphs::set().sep);
        self.status = (!text.is_empty()).then(|| {
            if removal.problems.is_empty() {
                Status::info(text)
            } else {
                Status::error(text)
            }
        });
        self.mode = Mode::List;
        let paths = self.paths(store);
        self.selected = self
            .selected_path
            .as_ref()
            .and_then(|path| paths.iter().position(|known| *known == path))
            .unwrap_or_else(|| self.selected.min(paths.len().saturating_sub(1)));
    }
}

/// The fork-tree art before a title (`treePrefix`).
fn tree_prefix(node: &Node) -> String {
    if node.depth == 0 {
        return String::new();
    }
    let set = glyphs::set();
    let mut text = String::new();
    if node.depth > node.ancestors.len() {
        text.push_str(set.ellipsis);
        text.push(' ');
    }
    text.push_str(&crate::ui::widgets::guide::prefix(
        &node.ancestors,
        node.last,
    ));
    text
}

impl Node {
    fn flat(index: usize) -> Self {
        Self {
            index,
            depth: 0,
            last: true,
            ancestors: Vec::new(),
        }
    }
}

impl Layer for SessionLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        let outcome = self.key(key, store);
        self.remember(store);
        outcome
    }

    fn handle_pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        let outcome = self.pointer(event, store);
        self.remember(store);
        outcome
    }

    fn handle_paste(&mut self, text: &str, store: &Store) -> KeyOutcome {
        if matches!(self.mode, Mode::List) {
            return self.edit_query(store, |query| paste_into(query, text));
        }
        if let Mode::Rename { input, .. } = &mut self.mode {
            let mut clean = String::new();
            paste_into(&mut clean, text);
            let mut guard = input.borrow_mut();
            guard.handle_paste(&clean);
            if guard.value().encode_utf16().count() > MAX_NAME {
                let capped = cap_utf16(guard.value(), MAX_NAME);
                guard.set_value(&capped);
            }
        }
        KeyOutcome::consumed()
    }

    fn sync(&mut self, store: &Store) {
        self.follow(store);
    }
}

#[cfg(test)]
mod tests;
