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
//! (`extras.worktree`), which the row, the folder label and the preview show as the Node picker reads it from disk.
//!
//! Source: `modes/interactive/components/session-selector.ts`, `session-selector/*.ts`,
//! `session-selector-search.ts`.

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
    FrameSpec, Nav, PickRow, RowsSpec, Window, cap_utf16, draw_rows, empty_line, field, hint,
    hint_line, is_cancel, key_text, move_hint, nav, one_line, open, paste_into, plain, row_click,
    type_in, wheel,
};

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

#[derive(Debug, Clone, PartialEq, Eq)]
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
        text: String,
    },
    /// Waiting for the host's `sessions.rename` answer; holds `sessions_rev` from when it was sent, so a renamed row
    /// landing tells success from a refusal.
    Renaming(u64),
}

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
    modified: f64,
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
    only: Option<Vec<String>>,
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
}

fn request(store: &Store, request_id: &str) -> Option<PickSessionRequest> {
    match store.overlay.ui_request(request_id)? {
        UiRequest::PickSession(request) => Some(request.clone()),
        _ => None,
    }
}

/// Whether the user named the session; generated titles and subagent goals do not count (`hasSessionName`).
fn has_name(info: &SessionInfo) -> bool {
    info.name
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty())
        && info.name_source.is_none()
}

/// One line fit for a title (`cleanTitle`): controls gone, whitespace collapsed, at most `max` graphemes with `…`.
fn clean_title(text: &str, max: usize) -> String {
    let flat = crate::text::sanitize::sanitize_terminal_text(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let graphemes: Vec<&str> = flat.graphemes(true).collect();
    if graphemes.len() > max {
        format!("{}…", graphemes[..max.saturating_sub(1)].concat())
    } else {
        flat
    }
}

/// What a session is called (`sessionTitle`): its name, else its first prompt.
fn title_of(info: &SessionInfo, max: usize) -> String {
    let name = info.name.as_deref().map(str::trim).unwrap_or_default();
    clean_title(
        if name.is_empty() {
            &info.first_message
        } else {
            name
        },
        max,
    )
}

/// The text a query searches (`getSessionSearchText` without the transcript, which the host does not send).
fn search_text(info: &SessionInfo) -> String {
    format!(
        "{} {} {} {}",
        info.id,
        info.name.as_deref().unwrap_or_default(),
        info.first_message,
        info.cwd
    )
}

/// The checkout the host named for a folder (`checkoutText`), and the label its folder shows (`checkoutLabel`, without
/// the `(gone)` of a removed worktree).
fn worktree_of(extras: Option<&SessionExtras>) -> Option<&str> {
    extras
        .and_then(|extras| extras.worktree.as_deref())
        .filter(|worktree| !worktree.is_empty())
}

fn checkout_label(worktree: &str) -> &str {
    worktree.strip_suffix(" (gone)").unwrap_or(worktree)
}

/// A folder with its checkout before it when both fit `budget`, else the checkout alone (`folderColumn`).
fn folder_column(folder: &str, checkout: Option<&str>, budget: usize) -> String {
    let Some(checkout) = checkout else {
        return folder.to_string();
    };
    let checkout = plain(checkout);
    let full = format!("{checkout} {folder}");
    if str_width(&full) <= budget {
        full
    } else {
        truncate(&checkout, budget.max(1)).into_owned()
    }
}

/// What a row and the preview show as the checkout: the host's reading of the folder, else the picker's extras.
fn checkout_of(extras: &SessionExtras) -> Option<&str> {
    extras.worktree.as_deref().or(extras.checkout.as_deref())
}

fn normalize(text: &str) -> String {
    text.to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// A parsed search box (`parseSearchQuery`).
enum Query {
    Regex(syntect::parsing::Regex),
    /// `(phrase, value)`: a quoted phrase must occur, a bare token must fuzzy-match.
    Tokens(Vec<(bool, String)>),
}

fn parse_query(query: &str) -> Result<Query, String> {
    let trimmed = query.trim();
    if let Some(pattern) = trimmed.strip_prefix("re:") {
        let pattern = pattern.trim();
        if pattern.is_empty() {
            return Err("Empty regex".to_string());
        }
        let source = format!("(?i){pattern}");
        if let Some(error) = syntect::parsing::Regex::try_compile(&source) {
            return Err(plain(&error.to_string()));
        }
        return Ok(Query::Regex(syntect::parsing::Regex::new(source)));
    }
    let mut tokens: Vec<(bool, String)> = Vec::new();
    let mut buffer = String::new();
    let mut in_quote = false;
    let flush = |buffer: &mut String, tokens: &mut Vec<(bool, String)>, phrase: bool| {
        let value = buffer.trim().to_string();
        buffer.clear();
        if !value.is_empty() {
            tokens.push((phrase, value));
        }
    };
    for ch in trimmed.chars() {
        if ch == '"' {
            flush(&mut buffer, &mut tokens, in_quote);
            in_quote = !in_quote;
            continue;
        }
        if !in_quote && ch.is_whitespace() {
            flush(&mut buffer, &mut tokens, false);
            continue;
        }
        buffer.push(ch);
    }
    // An unclosed quote falls back to plain whitespace tokens.
    if in_quote {
        return Ok(Query::Tokens(
            trimmed
                .split_whitespace()
                .map(|token| (false, token.to_string()))
                .collect(),
        ));
    }
    flush(&mut buffer, &mut tokens, false);
    Ok(Query::Tokens(tokens))
}

/// Whether `info` matches, with its score (lower is better; `matchSession`).
fn match_session(info: &SessionInfo, query: &Query) -> Option<f64> {
    let text = search_text(info);
    match query {
        Query::Regex(regex) => {
            let mut region = syntect::parsing::Region::new();
            regex
                .search(&text, 0, text.len(), Some(&mut region))
                .then(|| region.pos(0).map_or(0.0, |(start, _)| start as f64 * 0.1))
        }
        Query::Tokens(tokens) => {
            let mut total = 0.0;
            let mut normalized: Option<String> = None;
            for (phrase, value) in tokens {
                if *phrase {
                    let haystack = normalized.get_or_insert_with(|| normalize(&text));
                    let needle = normalize(value);
                    if needle.is_empty() {
                        continue;
                    }
                    total += haystack.find(&needle)? as f64 * 0.1;
                } else {
                    let hit = fuzzy::fuzzy_match(value, &text);
                    if !hit.matches {
                        return None;
                    }
                    total += hit.score;
                }
            }
            Some(total)
        }
    }
}

fn home_tilde(store: &Store, path: &str) -> String {
    crate::text::home_tilde(path, store.session.meta.home.as_deref())
}

/// Local calendar bucket of `modified` (`dateGroup`).
fn day_bucket(modified_ms: f64, now_ms: f64) -> &'static str {
    match local_days_between(modified_ms, now_ms) {
        days if days <= 0 => "Today",
        1 => "Yesterday",
        days if days < 7 => "This week",
        _ => "Older",
    }
}

/// When a session started, as precise as its age needs (`formatStart`, 24-hour clock): `14:32` today, `Mon 14:32`
/// within the week, `Oct 21 14:32` this year, `Oct 21, 2025 14:32` before.
fn format_start(start_ms: f64, now_ms: f64) -> String {
    let at = civil_local(start_ms);
    let clock = format!("{:02}:{:02}", at.hour, at.minute);
    let days = local_days_between(start_ms, now_ms);
    if days <= 0 {
        return clock;
    }
    if days < 7 {
        return format!("{} {clock}", at.weekday_name());
    }
    if at.year == civil_local(now_ms).year {
        format!("{} {} {clock}", at.month_name(), at.day)
    } else {
        format!("{} {}, {} {clock}", at.month_name(), at.day, at.year)
    }
}

/// A known start: a valid date after the epoch (`knownStart`).
fn known_start(info: &SessionInfo) -> Option<f64> {
    parse_iso_ms(&info.created).filter(|ms| *ms > 0.0)
}

/// `14:32 (1h 33m)` (`formatSessionTime`); empty when the start is unknown.
fn session_time(info: &SessionInfo, modified: f64, now_ms: f64) -> String {
    let Some(created) = known_start(info) else {
        return String::new();
    };
    let span = format_duration_compact(duration_from_ms(modified - created));
    let start = format_start(created, now_ms);
    if span.is_empty() {
        start
    } else {
        format!("{start} ({span})")
    }
}

/// `(glyph, word, token)` of a live session's activity (`activityBadge`: the light's glyph and tone). The glyph is the
/// active mark set's state light, so an ASCII locale gets its ASCII marks.
fn activity_badge(activity: &str) -> (&'static str, String, Token) {
    let (state, word, token) = match activity {
        "working" => (UiState::Running, "working", Token::Success),
        "waiting" => (UiState::Waiting, "needs you", Token::Warning),
        "error" => (UiState::Failed, "failed", Token::Error),
        _ => (UiState::Pending, "idle", Token::Muted),
    };
    let glyph = glyphs::light(&state);
    (glyph, format!("{glyph} {word}"), token)
}

impl SessionLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let request = request(store, request_id)?;
        Some(Self {
            id,
            request_id: request_id.to_string(),
            actions: request.actions.clone(),
            only: request.only_sessions.clone(),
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

    /// The rows for the current search, sort and filters, or the search error.
    fn rows<'a>(
        &self,
        store: &'a Store,
        width: usize,
        now_ms: f64,
    ) -> Result<Vec<Row<'a>>, String> {
        let query = if self.query.trim().is_empty() {
            None
        } else {
            Some(parse_query(&self.query)?)
        };
        if self.awaiting || self.list_failed {
            return Ok(Vec::new());
        }
        let Some(sessions) = store.overlay.data.sessions.as_ref() else {
            return Ok(Vec::new());
        };
        let extras = &store.overlay.data.session_extras;
        // Marks from the host's search count while the box still holds that search.
        let marks_current = self.searched.as_deref() == Some(self.query.as_str());
        let transcript_only = |info: &SessionInfo| {
            marks_current
                && extras
                    .get(&info.id)
                    .is_some_and(|extras| extras.matched_transcript == Some(true))
        };
        // A row that matches only in its messages ranks after the rows its title matches.
        let matched = |info: &SessionInfo, query: &Query| {
            match_session(info, query).or_else(|| transcript_only(info).then_some(f64::MAX))
        };
        let mut list: Vec<Listed<'a>> = sessions
            .iter()
            .filter(|info| {
                self.only
                    .as_ref()
                    .is_none_or(|only| only.contains(&info.path) || only.contains(&info.id))
            })
            .filter(|info| !self.named_only || has_name(info))
            .map(|info| Listed {
                info,
                modified: parse_iso_ms(&info.modified).unwrap_or(0.0),
            })
            .collect();
        list.sort_by(|a, b| b.modified.total_cmp(&a.modified));
        let nodes: Vec<Node> = match (&query, self.sort) {
            (None, Sort::Threaded) => Self::threaded(&list),
            (None, _) => (0..list.len()).map(Node::flat).collect(),
            // Recency keeps the order and filters; the other sorts rank by score, then by recency.
            (Some(query), Sort::Recent) => (0..list.len())
                .filter(|index| matched(list[*index].info, query).is_some())
                .map(Node::flat)
                .collect(),
            (Some(query), _) => {
                let mut scored: Vec<(usize, f64)> = (0..list.len())
                    .filter_map(|index| {
                        matched(list[index].info, query).map(|score| (index, score))
                    })
                    .collect();
                scored.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
                scored
                    .into_iter()
                    .map(|(index, _)| Node::flat(index))
                    .collect()
            }
        };
        let by_path: HashMap<&str, &SessionInfo> = list
            .iter()
            .map(|listed| (listed.info.path.as_str(), listed.info))
            .collect();
        let make = |node: &Node, group: Option<String>| {
            let listed = list[node.index];
            let info = listed.info;
            Row {
                info,
                extras: extras.get(&info.id),
                transcript_only: query.as_ref().is_some_and(|query| {
                    match_session(info, query).is_none() && transcript_only(info)
                }),
                modified: listed.modified,
                prefix: tree_prefix(node, width),
                parent_title: info
                    .parent_session_path
                    .as_deref()
                    .and_then(|parent| by_path.get(parent))
                    .map(|parent| title_of(parent, 80))
                    .filter(|title| !title.is_empty()),
                group,
            }
        };
        Ok(match self.group_mode() {
            None => nodes.iter().map(|node| make(node, None)).collect(),
            Some(false) => {
                let mut last = "";
                nodes
                    .iter()
                    .map(|node| {
                        let bucket = day_bucket(list[node.index].modified, now_ms);
                        let label = (bucket != last).then(|| bucket.to_string());
                        last = bucket;
                        make(node, label)
                    })
                    .collect()
            }
            Some(true) => {
                // A folder's sessions gather under one label, folders in order of their newest session.
                let mut folders: Vec<(&str, Vec<&Node>)> = Vec::new();
                for node in &nodes {
                    let cwd = list[node.index].info.cwd.as_str();
                    match folders.iter_mut().find(|(folder, _)| *folder == cwd) {
                        Some((_, group)) => group.push(node),
                        None => folders.push((cwd, vec![node])),
                    }
                }
                let mut rows = Vec::with_capacity(nodes.len());
                for (cwd, group) in folders {
                    let checkout = group
                        .first()
                        .and_then(|node| worktree_of(extras.get(&list[node.index].info.id)))
                        .map(checkout_label);
                    for (position, node) in group.into_iter().enumerate() {
                        let label = (position == 0).then(|| {
                            if cwd.is_empty() {
                                "(unknown folder)".to_string()
                            } else {
                                folder_column(
                                    &plain(&home_tilde(store, cwd)),
                                    checkout,
                                    width.saturating_sub(2).max(10),
                                )
                            }
                        });
                        rows.push(make(node, label));
                    }
                }
                rows
            }
        })
    }

    /// The fork forest (`buildSessionTree`, `flattenSessionTree`): roots and children by their latest activity
    /// (their own or a descendant's), newest first.
    fn threaded(list: &[Listed<'_>]) -> Vec<Node> {
        let by_path: HashMap<&str, usize> = list
            .iter()
            .enumerate()
            .map(|(index, listed)| (listed.info.path.as_str(), index))
            .collect();
        let mut children: Vec<Vec<usize>> = vec![Vec::new(); list.len()];
        let mut roots = Vec::new();
        for (index, listed) in list.iter().enumerate() {
            match listed
                .info
                .parent_session_path
                .as_deref()
                .and_then(|parent| by_path.get(parent))
                .filter(|parent| **parent != index)
            {
                Some(parent) => children[*parent].push(index),
                None => roots.push(index),
            }
        }
        // Latest activity per node, children before parents (an explicit stack: fork chains can be long).
        let mut latest: Vec<f64> = list.iter().map(|listed| listed.modified).collect();
        let mut ordered = Vec::with_capacity(list.len());
        let mut pending: Vec<usize> = roots.clone();
        let mut seen = vec![false; list.len()];
        while let Some(index) = pending.pop() {
            if std::mem::replace(&mut seen[index], true) {
                continue;
            }
            ordered.push(index);
            pending.extend(children[index].iter().copied());
        }
        for index in ordered.iter().rev() {
            let newest = children[*index]
                .iter()
                .map(|child| latest[*child])
                .fold(latest[*index], f64::max);
            latest[*index] = newest;
        }
        for kids in &mut children {
            kids.sort_by(|a, b| latest[*b].total_cmp(&latest[*a]));
        }
        roots.sort_by(|a, b| latest[*b].total_cmp(&latest[*a]));
        let mut out = Vec::with_capacity(list.len());
        let mut visited = vec![false; list.len()];
        let mut stack: Vec<Node> = roots
            .iter()
            .enumerate()
            .rev()
            .map(|(position, index)| Node {
                index: *index,
                depth: 0,
                last: position + 1 == roots.len(),
                ancestors: Vec::new(),
            })
            .collect();
        while let Some(node) = stack.pop() {
            if std::mem::replace(&mut visited[node.index], true) {
                continue;
            }
            let kids = &children[node.index];
            for (position, kid) in kids.iter().enumerate().rev() {
                let mut ancestors = node.ancestors.clone();
                ancestors.push(node.depth > 0 && !node.last);
                stack.push(Node {
                    index: *kid,
                    depth: node.depth + 1,
                    last: position + 1 == kids.len(),
                    ancestors,
                });
            }
            out.push(node);
        }
        out
    }

    fn count(&self, store: &Store) -> usize {
        self.rows(store, 80, 0.0).map_or(0, |rows| rows.len())
    }

    fn paths(&self, store: &Store) -> Vec<String> {
        self.rows(store, 80, 0.0)
            .map(|rows| rows.iter().map(|row| row.info.path.clone()).collect())
            .unwrap_or_default()
    }

    fn path_at(&self, store: &Store, index: usize) -> Option<String> {
        self.paths(store).get(index).cloned()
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
            facts.push(("loading…".to_string(), Token::Muted));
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
            .join(glyphs::SEPARATOR);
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
            .and_then(|path| paths.iter().position(|known| known == path))
            .unwrap_or_else(|| self.selected.min(paths.len().saturating_sub(1)));
    }

    fn detail_line(&self, ctx: &Ctx<'_>, row: &Row<'_>, room: usize, width: usize) -> String {
        let info = row.info;
        let extras = row.extras;
        let current = Self::is_current(ctx.store, info);
        let narrow = width <= 80;
        // (text, drop priority: higher drops first; None stays)
        let mut parts: Vec<(String, Option<u8>)> = Vec::new();
        // What another live session is doing comes first and never drops.
        if !current
            && let Some(extras) = extras.filter(|extras| extras.live == Some(true))
            && let Some(activity) = extras.activity.as_deref()
        {
            parts.push((activity_badge(activity).1, None));
        }
        parts.push((format_age(row.modified, ctx.wall_ms), None));
        let time = session_time(info, row.modified, ctx.wall_ms);
        if !time.is_empty() {
            parts.push((time, Some(0)));
        }
        if row.transcript_only {
            parts.push(("matched in transcript".to_string(), None));
        }
        if self.scope_all && self.group_mode().is_none() && !info.cwd.is_empty() {
            let checkout = worktree_of(extras).map(checkout_label);
            let folder = plain(&home_tilde(ctx.store, &info.cwd));
            parts.push((folder_column(&folder, checkout, 40), Some(5)));
        }
        if self.show_path && !info.path.is_empty() {
            parts.push((plain(&home_tilde(ctx.store, &info.path)), Some(4)));
        }
        if let Some(extras) = extras {
            if let Some(branch) = extras.branch.as_deref().filter(|b| !b.is_empty()) {
                parts.push((plain(branch), Some(7)));
            }
            if let Some(checkout) = checkout_of(extras).filter(|c| !c.is_empty() && *c != "main") {
                parts.push((plain(checkout), Some(6)));
            }
            if let Some(cost) = extras.cost.as_deref().filter(|c| !c.is_empty()) {
                parts.push((plain(cost), Some(2)));
            }
            if let Some(children) = extras.children.filter(|n| *n > 0) {
                parts.push((
                    format!("{children} agent{}", if children == 1 { "" } else { "s" }),
                    Some(3),
                ));
            }
            if let Some(files) = extras.files.filter(|n| *n > 0)
                && !narrow
            {
                parts.push((
                    format!("{files} file{}", if files == 1 { "" } else { "s" }),
                    Some(9),
                ));
            }
            if !extras.items.is_empty() {
                parts.push((plain(&extras.items.join(" ")), None));
            }
            if let Some(agent) = extras.agent.as_deref().filter(|a| !a.is_empty()) {
                parts.push((plain(agent), Some(8)));
            }
        }
        parts.push((format!("{} msgs", info.message_count), Some(1)));
        let join = |parts: &[(String, Option<u8>)]| {
            parts
                .iter()
                .map(|(text, _)| text.as_str())
                .collect::<Vec<_>>()
                .join(glyphs::SEPARATOR)
        };
        while str_width(&join(&parts)) > room {
            let worst = parts
                .iter()
                .enumerate()
                .filter_map(|(index, (_, drop))| drop.map(|drop| (index, drop)))
                .fold(None::<(usize, u8)>, |best, item| match best {
                    Some((_, drop)) if drop >= item.1 => best,
                    _ => Some(item),
                });
            match worst {
                Some((index, _)) => {
                    parts.remove(index);
                }
                None => break,
            }
        }
        truncate(&join(&parts), room.max(1)).into_owned()
    }

    /// The two lines of a row without the cursor; `width` is the list's (`renderSessionRow`).
    fn row_lines(
        &self,
        ctx: &Ctx<'_>,
        row: &Row<'_>,
        selected: bool,
        width: usize,
    ) -> Vec<Line<'static>> {
        let theme = ctx.theme;
        let info = row.info;
        let current = Self::is_current(ctx.store, info);
        let marked = self.marks.contains(&info.path);
        let confirming = matches!(&self.mode, Mode::Confirm(paths) if paths.contains(&info.path));
        let live = row.extras.filter(|extras| extras.live == Some(true));
        let shown = (!current)
            .then(|| {
                live.and_then(|extras| extras.activity.as_deref())
                    .map(activity_badge)
            })
            .flatten();
        let mark = if marked {
            Span::styled(glyphs::set().failed.to_string(), theme.style(Token::Error))
        } else if current {
            Span::styled("◆", theme.style(Token::Accent))
        } else if let Some((glyph, _, token)) = shown {
            Span::styled(glyph.to_string(), theme.style(token))
        } else if live.is_some() {
            Span::styled(glyphs::set().live.to_string(), theme.style(Token::Success))
        } else {
            Span::raw(" ")
        };
        let title = {
            let own = title_of(info, 400);
            if !own.is_empty() {
                own
            } else if let Some(parent) = row.parent_title.as_deref() {
                format!("{} {parent}", glyphs::set().reason)
            } else {
                "(no prompt yet)".to_string()
            }
        };
        let indent = 2 + str_width(&row.prefix) + 2;
        let title = truncate(&title, width.saturating_sub(indent).max(1)).into_owned();
        let token = if confirming {
            Token::Error
        } else if current {
            Token::Accent
        } else {
            Token::Text
        };
        let title_style = if selected || has_name(info) {
            theme.bold(token)
        } else {
            theme.style(token)
        };
        let line1 = Line::from(vec![
            Span::styled(row.prefix.clone(), theme.style(Token::Dim)),
            mark,
            Span::raw(" "),
            Span::styled(title, title_style),
        ]);
        let detail = self.detail_line(ctx, row, width.saturating_sub(indent).max(1), width);
        let line2 = Line::from(vec![
            Span::raw(" ".repeat(indent.saturating_sub(2))),
            Span::styled(
                detail,
                theme.style(if confirming { Token::Error } else { Token::Dim }),
            ),
        ]);
        vec![line1, line2]
    }

    /// The hint line (`SessionSelectorHeader.renderFooter`): what Esc does now, in the order the list handles it.
    fn hint_bar(&self, store: &Store) -> Vec<Hint> {
        let cancel_key = key_text(store, cmd::SELECT_CANCEL);
        let cancel = if self.mode == Mode::Preview {
            "close preview"
        } else if !self.marks.is_empty() {
            "clear marks"
        } else if !self.query.is_empty() {
            "clear search"
        } else {
            "close"
        };
        let mut hints = vec![
            move_hint(store, 11),
            hint(key_text(store, cmd::SELECT_CONFIRM), "resume", 0),
            hint(
                "space",
                if self.mode == Mode::Preview {
                    "close preview"
                } else {
                    "preview"
                },
                6,
            ),
            hint(key_text(store, cmd::TAB), "scope", 3),
            hint(key_text(store, cmd::SESSION_RENAME), "rename", 7),
            hint(key_text(store, cmd::SESSION_MARK), "mark", 5),
            hint(key_text(store, cmd::SESSION_DELETE), "delete", 2),
        ];
        if !self.actions.is_empty() {
            hints.push(hint(key_text(store, cmd::SESSION_ACTIONS), "actions", 4));
        }
        hints.extend([
            hint(key_text(store, cmd::SESSION_TOGGLE_SORT), "sort", 8),
            hint(
                key_text(store, cmd::SESSION_TOGGLE_NAMED_FILTER),
                "named",
                9,
            ),
            hint(
                key_text(store, cmd::SESSION_TOGGLE_PATH),
                format!("path ({})", if self.show_path { "on" } else { "off" }),
                10,
            ),
            hint(cancel_key, cancel, 1),
        ]);
        hints
    }

    /// The detail view of one session (`renderPreview`).
    fn preview_lines(ctx: &Ctx<'_>, row: &Row<'_>, width: u16) -> Vec<Line<'static>> {
        let theme = ctx.theme;
        let info = row.info;
        let inner = usize::from(width).saturating_sub(2).max(1);
        let fit = |spans: Vec<Span<'static>>| -> Line<'static> {
            let mut line = vec![Span::raw(" ")];
            line.extend(truncate_line(&Line::from(spans), inner).spans);
            Line::from(line)
        };
        let field = |label: &str, value: String| {
            fit(vec![
                Span::styled(format!("{label:<9}"), theme.style(Token::Muted)),
                Span::styled(format!(" {value}"), theme.style(Token::Text)),
            ])
        };
        let title = title_of(info, 200);
        let mut lines = vec![
            fit(vec![Span::styled(
                if title.is_empty() {
                    "(no prompt yet)".to_string()
                } else {
                    title
                },
                theme.bold(Token::Text),
            )]),
            Line::default(),
        ];
        let prompt = crate::text::sanitize::sanitize_terminal_text(&info.first_message)
            .trim()
            .to_string();
        if !prompt.is_empty() {
            lines.push(fit(vec![Span::styled(
                "First prompt",
                theme.style(Token::Muted),
            )]));
            let mut wrapped = wrap_plain(
                &prompt,
                theme.style(Token::Text),
                u16::try_from(inner).unwrap_or(u16::MAX),
                &WrapOptions::default(),
            );
            wrapped.truncate(6);
            lines.extend(wrapped.into_iter().map(|line| fit(line.spans)));
            lines.push(Line::default());
        }
        let folder = plain(&home_tilde(ctx.store, &info.cwd));
        lines.push(field(
            "Folder",
            if folder.is_empty() {
                "(unknown)".to_string()
            } else {
                folder
            },
        ));
        if let Some(created) = known_start(info) {
            let span = format_duration_compact(duration_from_ms(row.modified - created));
            let at = civil_local(created);
            let when = format!(
                "{} {}, {}, {:02}:{:02}",
                at.month_name(),
                at.day,
                at.year,
                at.hour,
                at.minute
            );
            lines.push(field(
                "Started",
                if span.is_empty() {
                    when
                } else {
                    format!("{when} · ran {span}")
                },
            ));
        }
        lines.push(field(
            "Active",
            format!(
                "{} · {} msgs",
                format_age(row.modified, ctx.wall_ms),
                info.message_count
            ),
        ));
        let mut details: Vec<String> = Vec::new();
        if let Some(extras) = row.extras {
            if extras.live == Some(true) {
                details.push("running".to_string());
            }
            // The host's reading of the folder when it is a worktree, else the picker's own extras.
            let checkout = worktree_of(Some(extras))
                .filter(|worktree| *worktree != "main")
                .or(extras.checkout.as_deref());
            for item in [extras.branch.as_deref(), checkout, extras.cost.as_deref()]
                .into_iter()
                .flatten()
                .filter(|item| !item.is_empty())
            {
                details.push(plain(item));
            }
            if let Some(files) = extras.files.filter(|n| *n > 0) {
                details.push(format!("{files} file{}", if files == 1 { "" } else { "s" }));
            }
            details.extend(extras.items.iter().map(|item| plain(item)));
            if let Some(agent) = extras.agent.as_deref().filter(|a| !a.is_empty()) {
                details.push(plain(agent));
            }
            if let Some(children) = extras.children.filter(|n| *n > 0) {
                details.push(format!(
                    "{children} child agent{}",
                    if children == 1 { "" } else { "s" }
                ));
            }
        }
        if !details.is_empty() {
            lines.push(field("Details", details.join(glyphs::SEPARATOR)));
        }
        lines.push(field("Id", plain(&info.id)));
        lines
    }
}

/// The fork-tree art before a title (`treePrefix`).
fn tree_prefix(node: &Node, width: usize) -> String {
    if node.depth == 0 {
        return String::new();
    }
    // Keep room for the title and status even after repeated forks.
    let max_levels = width.saturating_sub(24) / 3;
    let kept = if max_levels == 0 {
        &node.ancestors[node.ancestors.len()..]
    } else {
        &node.ancestors[node.ancestors.len().saturating_sub(max_levels)..]
    };
    let mut text = String::new();
    if node.ancestors.len() > kept.len() {
        text.push_str("… ");
    }
    for more in kept {
        text.push_str(if *more { "│  " } else { "   " });
    }
    text.push_str(if node.last { "└─ " } else { "├─ " });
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

impl Component for SessionLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        16
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let theme = ctx.theme;
        let list_width = usize::from(super::picker::MAX_WIDTH.min(area.width.saturating_sub(4)))
            .saturating_sub(4)
            .max(10);
        let rows_result = self.rows(ctx.store, list_width, ctx.wall_ms);
        let rows = rows_result.as_ref().map(Vec::as_slice).unwrap_or_default();
        // The actions menu and the rename field take the list's place, without the search line.
        let in_menu = matches!(self.mode, Mode::Actions(_) | Mode::Rename { .. });
        let content_rows = match &self.mode {
            Mode::Actions(_) => self.actions.len() + 2,
            Mode::Rename { .. } => 4,
            Mode::Preview => 14,
            _ => rows.len() * 2 + rows.iter().filter(|row| row.group.is_some()).count(),
        };
        let spec = FrameSpec {
            title: "Resume session",
            header_rows: 1,
            footer_rows: 0,
            search: !in_menu,
            content_rows: content_rows.clamp(4, 16),
        };
        let areas = open(ctx, area, &spec, buf);
        let inner_width = usize::from(areas.header.width);
        // Header facts, right-aligned.
        let facts = self.facts();
        let mut spans: Vec<Span<'static>> = Vec::new();
        for (index, (text, token)) in facts.iter().enumerate() {
            if index > 0 {
                spans.push(Span::styled(glyphs::SEPARATOR, theme.style(Token::Muted)));
            }
            spans.push(Span::styled(text.clone(), theme.style(*token)));
        }
        let facts_line = truncate_line(&Line::from(spans), inner_width);
        let used = crate::text::line_width(&facts_line);
        let mut header = vec![Span::raw(" ".repeat(inner_width.saturating_sub(used)))];
        header.extend(facts_line.spans);
        draw_lines(areas.header, &[Line::from(header)], buf);
        if areas.search.height > 0 && !in_menu {
            draw_search(
                ctx,
                areas.search,
                &self.query,
                "re:<regex> · \"exact phrase\"",
                buf,
                view,
            );
        }
        let body_width = usize::from(areas.body.width);
        let mut range = None;
        let total;
        match &self.mode {
            Mode::Preview => {
                total = 0;
                if let Some(row) = rows.get(self.selected) {
                    draw_lines(
                        areas.body,
                        &Self::preview_lines(ctx, row, areas.body.width),
                        buf,
                    );
                }
            }
            Mode::Actions(chosen) => {
                total = self.actions.len();
                let title = rows
                    .get(self.selected)
                    .map(|row| {
                        let own = title_of(row.info, 400);
                        if own.is_empty() {
                            "(no prompt yet)".to_string()
                        } else {
                            own
                        }
                    })
                    .unwrap_or_default();
                let mut menu: Vec<PickRow> = vec![
                    PickRow::heading(Line::from(Span::styled(
                        truncate(&title, body_width.saturating_sub(2)).into_owned(),
                        theme.bold(Token::Text),
                    ))),
                    PickRow::heading(Line::default()),
                ];
                menu.extend(self.actions.iter().enumerate().map(|(index, label)| {
                    let mut row = PickRow::item(
                        index,
                        vec![Line::from(Span::styled(
                            plain(label),
                            theme.style(Token::Text),
                        ))],
                    );
                    row.accent = vec![(0, false)];
                    row
                }));
                let spec = RowsSpec::new(&menu, *chosen, self.id);
                range = draw_rows(ctx, areas.body, &spec, &self.actions_window, buf, view);
            }
            Mode::Rename { text, .. } => {
                total = 0;
                let typed = field(text);
                // The end of a long name stays in view, where typing goes.
                let room = body_width.saturating_sub(3);
                let shown = if str_width(&typed) > room {
                    let graphemes: Vec<&str> = typed.graphemes(true).collect();
                    let mut start = graphemes.len();
                    let mut used = 0usize;
                    while start > 0 && used + str_width(graphemes[start - 1]) <= room {
                        start -= 1;
                        used += str_width(graphemes[start]);
                    }
                    graphemes[start..].concat()
                } else {
                    typed
                };
                draw_lines(
                    areas.body,
                    &[
                        Line::from(Span::styled(" Rename Session", theme.bold(Token::Text))),
                        Line::default(),
                        Line::from(vec![
                            Span::raw(" "),
                            Span::styled(shown, theme.style(Token::Text)),
                        ]),
                    ],
                    buf,
                );
            }
            Mode::List | Mode::Confirm(_) | Mode::Deleting(_) | Mode::Renaming(_) => {
                total = rows.len();
                let recover = (!self.query.is_empty()).then_some("esc clears");
                if let Err(error) = &rows_result {
                    draw_lines(
                        areas.body,
                        &[empty_line(
                            ctx,
                            &format!("Invalid search: {error}"),
                            recover,
                        )],
                        buf,
                    );
                } else if self.awaiting && rows.is_empty() {
                    draw_lines(areas.body, &[empty_line(ctx, "Loading…", None)], buf);
                } else if rows.is_empty() {
                    let (text, recover) = self.empty_text(ctx.store);
                    draw_lines(
                        areas.body,
                        &[empty_line(ctx, &text, recover.as_deref())],
                        buf,
                    );
                } else {
                    // Rows are built only when they are in view; a group label is a heading above its row.
                    let mut pick_rows: Vec<PickRow> = Vec::with_capacity(rows.len() * 2);
                    let mut row_of: Vec<usize> = Vec::with_capacity(rows.len() * 2);
                    for (index, row) in rows.iter().enumerate() {
                        if let Some(group) = &row.group {
                            pick_rows.push(PickRow::heading(Line::from(Span::styled(
                                truncate(group, body_width.saturating_sub(1).max(1)).into_owned(),
                                theme.bold(Token::Muted),
                            ))));
                            row_of.push(index);
                        }
                        pick_rows.push(PickRow::lazy(index, 2));
                        row_of.push(index);
                    }
                    let selected = self.selected;
                    let build = |at: usize| {
                        let index = row_of.get(at).copied().unwrap_or(0);
                        rows.get(index).map_or_else(Vec::new, |row| {
                            self.row_lines(ctx, row, index == selected, body_width)
                        })
                    };
                    let spec = RowsSpec {
                        fill: true,
                        build: Some(&build),
                        ..RowsSpec::new(&pick_rows, self.selected, self.id)
                    };
                    range = draw_rows(ctx, areas.body, &spec, &self.window, buf, view);
                }
            }
        }
        let hint_width = usize::from(areas.hint.width);
        let line = match &self.mode {
            Mode::Rename { .. } => hint_line(
                ctx,
                &[
                    hint(key_text(ctx.store, cmd::SELECT_CONFIRM), "save", 1),
                    hint(key_text(ctx.store, cmd::SELECT_CANCEL), "cancel", 0),
                ],
                hint_width,
                None,
            ),
            Mode::Confirm(paths) => {
                let what = if paths.len() == 1 {
                    "session".to_string()
                } else {
                    format!("{} sessions", paths.len())
                };
                Line::from(Span::styled(
                    format!(
                        "Delete {what}? {} confirm · {} cancel",
                        key_text(ctx.store, cmd::SELECT_CONFIRM),
                        key_text(ctx.store, cmd::SELECT_CANCEL)
                    ),
                    theme.style(Token::Error),
                ))
            }
            _ if self.status.is_some() => {
                let status = self.status.clone().unwrap_or(Status::info(""));
                Line::from(Span::styled(
                    status.text,
                    theme.style(if status.error {
                        Token::Error
                    } else {
                        Token::Accent
                    }),
                ))
            }
            Mode::Actions(_) => hint_line(
                ctx,
                &[
                    hint(key_text(ctx.store, cmd::SELECT_CONFIRM), "run", 1),
                    hint(key_text(ctx.store, cmd::SELECT_CANCEL), "back", 0),
                ],
                hint_width,
                None,
            ),
            _ => hint_line(
                ctx,
                &self.hint_bar(ctx.store),
                hint_width,
                position(range, total).as_deref(),
            ),
        };
        draw_lines(areas.hint, &[truncate_line(&line, hint_width)], buf);
    }
}

impl SessionLayer {
    /// What the list says when nothing is shown (`emptyFor`), with the one key that recovers.
    fn empty_text(&self, store: &Store) -> (String, Option<String>) {
        let what = if self.named_only {
            "named sessions"
        } else {
            "sessions"
        };
        if !self.query.trim().is_empty() {
            return (
                format!("No {what} match \"{}\"", self.query.trim()),
                Some("esc clears".to_string()),
            );
        }
        let recover = |command: &str, verb: &str| {
            let key = key_text(store, command);
            (!key.is_empty()).then(|| format!("{key} {verb}"))
        };
        match (self.named_only, self.scope_all) {
            (true, true) => (
                "No named sessions".to_string(),
                recover(cmd::SESSION_TOGGLE_NAMED_FILTER, "shows all"),
            ),
            (true, false) => (
                "No named sessions in this folder".to_string(),
                recover(cmd::SESSION_TOGGLE_NAMED_FILTER, "shows all"),
            ),
            (false, true) => ("No sessions found".to_string(), None),
            (false, false) => (
                "No sessions in this folder".to_string(),
                recover(cmd::TAB, "views all folders"),
            ),
        }
    }

    fn resume_selected(&mut self, store: &Store) -> KeyOutcome {
        match self.path_at(store, self.selected) {
            Some(path) => KeyOutcome::action(self.answer(path, None)),
            None => KeyOutcome::consumed(),
        }
    }

    /// Opens the delete question for the marked rows, or for the selected one when none is marked (`DeleteFlow.ask`).
    fn start_delete(&mut self, store: &Store) -> KeyOutcome {
        if !self.marks.is_empty() {
            let mut paths: Vec<String> = self.marks.iter().cloned().collect();
            paths.sort();
            self.mode = Mode::Confirm(paths);
            return KeyOutcome::consumed();
        }
        let refusal = self.rows(store, 80, 0.0).ok().and_then(|rows| {
            rows.get(self.selected)
                .map(|row| Self::refusal(store, row).ok_or_else(|| row.info.path.clone()))
        });
        match refusal {
            Some(Ok(reason)) => self.status = Some(Status::error(reason)),
            Some(Err(path)) => self.mode = Mode::Confirm(vec![path]),
            None => {}
        }
        KeyOutcome::consumed()
    }

    /// Marks or unmarks the selected row and moves down, so repeating the key marks a run of rows
    /// (`DeleteFlow.toggleMark`); a row that cannot be deleted is not marked.
    fn toggle_mark(&mut self, store: &Store) {
        let Ok(rows) = self.rows(store, 80, 0.0) else {
            return;
        };
        let Some(row) = rows.get(self.selected) else {
            return;
        };
        let path = row.info.path.clone();
        if !self.marks.contains(&path) {
            if let Some(reason) = Self::refusal(store, row) {
                self.status = Some(Status::error(reason));
                return;
            }
            self.marks.insert(path);
        } else {
            self.marks.remove(&path);
        }
        self.selected = (self.selected + 1).min(rows.len().saturating_sub(1));
    }

    /// Edits the search box; a new search goes to the host too, which alone can match the sessions' messages.
    fn edit_query(&mut self, store: &Store, edit: impl FnOnce(&mut String) -> bool) -> KeyOutcome {
        let mut query = self.query.clone();
        if !edit(&mut query) || query == self.query {
            return KeyOutcome::consumed();
        }
        self.keeping_selection(store, move |layer| layer.query = query);
        match self.search() {
            Some(action) => KeyOutcome::action(action),
            None => KeyOutcome::consumed(),
        }
    }

    fn scope(&self) -> String {
        if self.scope_all { "all" } else { "current" }.to_string()
    }

    /// `sessions.list{picker, scope, query}` for the box's search; none for an empty box or a search that does not
    /// parse (its error shows instead).
    fn search(&mut self) -> Option<Action> {
        if self.query.trim().is_empty() || parse_query(&self.query).is_err() {
            self.search_sent = None;
            return None;
        }
        self.search_sent = Some(self.query.clone());
        Some(Action::Send(Outgoing::SessionsSearch {
            picker: self.request_id.clone(),
            scope: self.scope(),
            query: self.query.clone(),
        }))
    }

    /// Remembers the highlighted session, so a reload or removal can find it again.
    fn remember(&mut self, store: &Store) {
        if let Some(path) = self.path_at(store, self.selected) {
            self.selected_path = Some(path);
        }
    }

    fn key_in_list(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        let keys = &store.keymap;
        let count = self.count(store);
        let empty_query = self.query.is_empty();
        if keys.is(cmd::TAB, key) {
            self.scope_all = !self.scope_all;
            self.awaiting = true;
            self.list_failed = false;
            self.seen_rev = store.overlay.data.sessions_rev;
            // With a search in the box, the other scope's rows come with their transcript matches.
            let list = self.search().unwrap_or_else(|| {
                Action::Send(Outgoing::SessionsListPicker {
                    picker: self.request_id.clone(),
                    scope: self.scope(),
                })
            });
            return KeyOutcome::action(list);
        }
        if keys.is(cmd::SESSION_TOGGLE_SORT, key) {
            self.keeping_selection(store, |layer| layer.sort = layer.sort.next());
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_TOGGLE_NAMED_FILTER, key) {
            self.keeping_selection(store, |layer| layer.named_only = !layer.named_only);
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_TOGGLE_PATH, key) {
            self.show_path = !self.show_path;
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_DELETE, key) {
            return self.start_delete(store);
        }
        if keys.is(cmd::SESSION_MARK, key) {
            self.toggle_mark(store);
            self.touched = true;
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_ACTIONS, key) {
            if !self.actions.is_empty() && count > 0 {
                self.mode = Mode::Actions(0);
            }
            return KeyOutcome::consumed();
        }
        // Ctrl+R names the highlighted session; not while the list loads (`onRenameSession`).
        if keys.is(cmd::SESSION_RENAME, key) {
            if !self.awaiting
                && let Ok(rows) = self.rows(store, 80, 0.0)
                && let Some(row) = rows.get(self.selected)
                && !row.info.path.is_empty()
            {
                let name = row.info.name.as_deref().map(plain).unwrap_or_default();
                self.mode = Mode::Rename {
                    path: row.info.path.clone(),
                    text: cap_utf16(&name, MAX_NAME),
                };
            }
            return KeyOutcome::consumed();
        }
        // Ctrl+Backspace deletes only with an empty query; with a query it erases the last word (`dropLastWord`).
        if keys.is(cmd::SESSION_DELETE_NONINVASIVE, key) {
            if empty_query {
                return self.start_delete(store);
            }
            return self.edit_query(store, |query| {
                let kept = query.trim_end().len();
                let cut = query[..kept]
                    .char_indices()
                    .rev()
                    .find(|(_, ch)| ch.is_whitespace())
                    .map_or(0, |(at, ch)| at + ch.len_utf8());
                query.truncate(cut);
                true
            });
        }
        // Space shows the preview; once a query is typed it is part of the query (`"exact phrase"`).
        if key.code == KeyCode::Char(' ')
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            && empty_query
        {
            if count > 0 {
                self.mode = Mode::Preview;
            }
            return KeyOutcome::consumed();
        }
        // The cancel key drops the marks, then clears the query, then cancels.
        if is_cancel(store, key) {
            if !self.marks.is_empty() {
                self.marks.clear();
                return KeyOutcome::consumed();
            }
            if !self.query.is_empty() {
                return self.edit_query(store, |query| {
                    query.clear();
                    true
                });
            }
            return KeyOutcome::action(self.close());
        }
        match nav(
            store,
            key,
            &mut self.selected,
            count,
            self.window.page.get(),
        ) {
            Nav::Confirm => return self.resume_selected(store),
            Nav::Cancel => return KeyOutcome::action(self.close()),
            Nav::Moved => {
                self.touched = true;
                return KeyOutcome::consumed();
            }
            Nav::Other => {}
        }
        self.edit_query(store, |query| type_in(query, key))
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
        if self.mode == Mode::List {
            return self.edit_query(store, |query| paste_into(query, text));
        }
        if let Mode::Rename { text: name, .. } = &mut self.mode {
            name.push_str(&one_line(text));
            *name = cap_utf16(name, MAX_NAME);
        }
        KeyOutcome::consumed()
    }

    fn sync(&mut self, store: &Store) {
        self.follow(store);
    }
}

impl SessionLayer {
    fn key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        let cancel = is_cancel(store, key);
        let confirm =
            store.keymap.command(crate::keymap::KeyContext::List, key) == Some(cmd::SELECT_CONFIRM);
        if !matches!(self.mode, Mode::Deleting(_) | Mode::Renaming(_)) {
            self.status = None;
        }
        let count = self.count(store);
        self.selected = self.selected.min(count.saturating_sub(1));
        match self.mode.clone() {
            // Any key but Enter and the cancel key is ignored while asking.
            Mode::Confirm(paths) => {
                if confirm {
                    // A confirmed delete also clears the marks (`DeleteFlow.answer`).
                    self.marks.clear();
                    self.mode = Mode::Deleting(paths.len());
                    self.status = Some(Status::info(format!(
                        "{}… · {} close (continues)",
                        if paths.len() == 1 {
                            "Deleting session".to_string()
                        } else {
                            format!("Deleting {} sessions", paths.len())
                        },
                        key_text(store, cmd::SELECT_CANCEL)
                    )));
                    return KeyOutcome::action(Action::Send(Outgoing::SessionsRemove {
                        picker: self.request_id.clone(),
                        paths,
                    }));
                }
                if cancel {
                    self.mode = Mode::List;
                }
                KeyOutcome::consumed()
            }
            Mode::Deleting(_) | Mode::Renaming(_) => {
                if cancel {
                    return KeyOutcome::action(self.close());
                }
                KeyOutcome::consumed()
            }
            Mode::Rename { path, mut text } => {
                if cancel {
                    self.mode = Mode::List;
                } else if confirm {
                    // An empty name is not sent; the field stays open (`confirmRename`).
                    let name = text.trim().to_string();
                    if !name.is_empty() {
                        self.mode = Mode::Renaming(store.overlay.data.sessions_rev);
                        self.status = Some(Status::info(format!(
                            "Renaming session… · {} close (continues)",
                            key_text(store, cmd::SELECT_CANCEL)
                        )));
                        return KeyOutcome::action(Action::Send(Outgoing::SessionsRename {
                            picker: self.request_id.clone(),
                            path,
                            name,
                        }));
                    }
                } else if type_in(&mut text, key) {
                    self.mode = Mode::Rename {
                        path,
                        text: cap_utf16(&text, MAX_NAME),
                    };
                }
                KeyOutcome::consumed()
            }
            Mode::Preview => {
                if cancel || key.code == KeyCode::Char(' ') {
                    self.mode = Mode::List;
                } else if confirm {
                    return self.resume_selected(store);
                }
                KeyOutcome::consumed()
            }
            Mode::Actions(mut chosen) => {
                if cancel {
                    self.mode = Mode::List;
                    return KeyOutcome::consumed();
                }
                let count = self.actions.len();
                match nav(store, key, &mut chosen, count, 8) {
                    Nav::Moved => self.mode = Mode::Actions(chosen),
                    Nav::Confirm => {
                        let label = self.actions.get(chosen).cloned();
                        if let (Some(label), Some(path)) =
                            (label, self.path_at(store, self.selected))
                        {
                            return KeyOutcome::action(self.answer(path, Some(label)));
                        }
                    }
                    Nav::Cancel | Nav::Other => {}
                }
                KeyOutcome::consumed()
            }
            Mode::List => self.key_in_list(key, store),
        }
    }

    fn pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        match self.mode.clone() {
            // A press selects, a click on the selected session resumes it.
            Mode::List => {
                let count = self.count(store);
                if let Some((index, _)) = row_click(event, self.id) {
                    if index >= count {
                        return KeyOutcome::consumed();
                    }
                    let was_selected = index == self.selected;
                    self.selected = index;
                    self.touched = true;
                    if was_selected {
                        return self.resume_selected(store);
                    }
                    return KeyOutcome::consumed();
                }
                if wheel(event, &mut self.selected, count) {
                    self.touched = true;
                }
                KeyOutcome::consumed()
            }
            // The actions menu takes no mouse in Node: a click only highlights, the keyboard runs an action.
            Mode::Actions(mut chosen) => {
                let count = self.actions.len();
                if let Some((index, _)) = row_click(event, self.id) {
                    if index < count {
                        self.mode = Mode::Actions(index);
                    }
                } else if wheel(event, &mut chosen, count) {
                    self.mode = Mode::Actions(chosen);
                }
                KeyOutcome::consumed()
            }
            // The preview and the delete question take no clicks: a click never answers a destructive question.
            _ => KeyOutcome::consumed(),
        }
    }

    /// Follows the store: a list or a removal that landed, or a request that ended without one.
    fn follow(&mut self, store: &Store) {
        let data = &store.overlay.data;
        if data.sessions_rev != self.seen_rev {
            // A list landed (another may still be on its way after a second Tab).
            self.seen_rev = data.sessions_rev;
            let before = self.selected_path.clone();
            // A new scope waits for its last listing; a search's answer while typing never blanks the rows.
            let pending = store.requests.has(&Purpose::SessionsList);
            self.awaiting = self.awaiting && pending;
            // The last answer is the last search's; one that lands while a newer search is out answers an older one.
            self.searched = if pending {
                None
            } else {
                self.search_sent.clone()
            };
            self.list_failed = false;
            let paths = self.paths(store);
            self.selected = if self.touched {
                before
                    .and_then(|path| paths.iter().position(|known| *known == path))
                    .unwrap_or_else(|| self.selected.min(paths.len().saturating_sub(1)))
            } else {
                0
            };
            self.marks.retain(|path| paths.contains(path));
        } else if self.awaiting && !store.requests.has(&Purpose::SessionsList) {
            // The request ended without a list: the host answered with an error (shown as a notice).
            self.awaiting = false;
            self.list_failed = true;
            self.status = Some(Status::error("Failed to load sessions"));
        }
        if data.session_removal_rev != self.seen_removal {
            self.seen_removal = data.session_removal_rev;
            self.apply_removal(store);
        } else if matches!(self.mode, Mode::Deleting(_))
            && !store.requests.has(&Purpose::SessionsRemove)
        {
            // The removal ended without an answer: the host refused it (its reason is a notice).
            self.mode = Mode::List;
            self.status = Some(Status::error("Failed to delete"));
        }
        if let Mode::Renaming(sent_rev) = self.mode
            && !store.requests.has(&Purpose::SessionsRename)
        {
            // The renamed row replaced the listed one; an answer without it is a refusal (its reason is a notice).
            self.mode = Mode::List;
            self.status =
                (data.sessions_rev == sent_rev).then(|| Status::error("Failed to rename"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::picker::testing::{ctrl, draw, key, screen, typed};
    use super::*;
    use crate::protocol::{SessionRemoval, UiRequest};

    const NOW: &str = "2023-11-14T22:13:20.000Z";

    #[test]
    fn the_session_list_writes_home_like_the_footer_with_a_trailing_slash_too() {
        let mut store = Store::new();
        store.session.meta.home = Some("/Users/me/".to_string());
        assert_eq!(home_tilde(&store, "/Users/me/code"), "~/code");
        assert_eq!(home_tilde(&store, "/Users/me"), "~");
        assert_eq!(home_tilde(&store, "/Users/mel"), "/Users/mel");
    }

    fn info(
        path: &str,
        name: Option<&str>,
        first: &str,
        modified: &str,
        parent: Option<&str>,
    ) -> SessionInfo {
        SessionInfo {
            path: path.into(),
            id: path.trim_end_matches(".jsonl").into(),
            cwd: "/home/me/project".into(),
            name: name.map(str::to_string),
            name_source: None,
            parent_session_path: parent.map(str::to_string),
            created: modified.into(),
            modified: modified.into(),
            message_count: 7,
            first_message: first.into(),
        }
    }

    fn store(actions: &[&str]) -> Store {
        let mut store = Store::new();
        store.session.meta.session_file = Some("/s/current.jsonl".into());
        store.session.meta.home = Some("/home/me".into());
        let request = PickSessionRequest {
            id: "pick-1".into(),
            initial_scope: "current".into(),
            initial_query: None,
            only_sessions: None,
            actions: actions.iter().map(|a| (*a).to_string()).collect(),
        };
        store
            .overlay
            .push_ui_request(UiRequest::PickSession(request));
        store.overlay.data.sessions = Some(vec![
            info("/s/current.jsonl", None, "fix the parser", NOW, None),
            info(
                "/s/b.jsonl",
                Some("Named work"),
                "日本語のタスク",
                "2023-11-14T20:00:00.000Z",
                None,
            ),
            info(
                "/s/c.jsonl",
                None,
                "forked idea",
                "2023-11-14T19:00:00.000Z",
                Some("/s/b.jsonl"),
            ),
            info(
                "/s/d.jsonl",
                None,
                "old chat",
                "2023-10-01T10:00:00.000Z",
                None,
            ),
        ]);
        store.overlay.data.sessions_rev = 1;
        store
    }

    fn layer(store: &Store) -> SessionLayer {
        let id = store
            .overlay
            .stack()
            .iter()
            .find_map(|entry| match &entry.kind {
                crate::store::OverlayKind::UiDialog { request_id } => Some(request_id.clone()),
                _ => None,
            })
            .expect("a pick request is open");
        let mut layer = SessionLayer::new(3, &id, store).expect("layer");
        layer.sync(store);
        layer
    }

    fn actions(outcome: KeyOutcome) -> Vec<Action> {
        match outcome {
            KeyOutcome::Consumed(actions) => actions,
            KeyOutcome::Pass => panic!("not consumed"),
        }
    }

    fn selected_title(layer: &SessionLayer, store: &Store) -> String {
        layer
            .rows(store, 80, 0.0)
            .ok()
            .and_then(|rows| rows.get(layer.selected).map(|row| title_of(row.info, 80)))
            .unwrap_or_default()
    }

    /// The host alone has the sessions' message text: a search goes to it, and a row it marks as matching only in its
    /// messages stays listed and says so; a row neither the title nor the host matched goes.
    #[test]
    fn a_search_asks_the_host_and_keeps_rows_that_match_only_in_their_transcript() {
        let mut store = store(&[]);
        let mut layer = layer(&store);
        let mut sent = Vec::new();
        for ch in "login".chars() {
            sent.extend(actions(layer.handle_key(&key(KeyCode::Char(ch)), &store)));
        }
        assert_eq!(
            sent.last(),
            Some(&Action::Send(Outgoing::SessionsSearch {
                picker: "pick-1".into(),
                scope: "current".into(),
                query: "login".into(),
            }))
        );
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(!screen(&rows).contains("old chat"), "{}", screen(&rows));
        // The host's answer: `old chat` talked about the login loop further down.
        store.overlay.data.session_extras.insert(
            "/s/d".into(),
            SessionExtras {
                matched_transcript: Some(true),
                ..SessionExtras::default()
            },
        );
        store.overlay.data.sessions_rev += 1;
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("old chat"), "{text}");
        assert!(text.contains("matched in transcript"), "{text}");
        assert!(!text.contains("fix the parser"), "{text}");
        // Another search: the marks of the last answer no longer count until the host answers it.
        actions(layer.handle_key(&key(KeyCode::Char('x')), &store));
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(!screen(&rows).contains("old chat"), "{}", screen(&rows));
        // Clearing the box asks nothing.
        let cleared = actions(layer.handle_key(&key(KeyCode::Esc), &store));
        assert!(cleared.is_empty(), "{cleared:?}");
    }

    /// The host reads each folder's checkout: a worktree shows on the row and before its folder; `main` shows nothing.
    #[test]
    fn a_worktree_checkout_shows_on_its_row_and_its_folder_label() {
        let mut store = store(&[]);
        let worktree = |name: &str| SessionExtras {
            worktree: Some(name.to_string()),
            ..SessionExtras::default()
        };
        store
            .overlay
            .data
            .session_extras
            .insert("/s/b".into(), worktree("worktree login (gone)"));
        store
            .overlay
            .data
            .session_extras
            .insert("/s/c".into(), worktree("main"));
        if let Some(sessions) = store.overlay.data.sessions.as_mut() {
            sessions[1].cwd = "/home/me/login".into();
        }
        let mut layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 120, 30);
        let text = screen(&rows);
        assert!(text.contains("worktree login (gone)"), "{text}");
        assert!(!text.contains(" main"), "{text}");
        // Grouped by folder in the all-folders scope: the label leads with the checkout, without `(gone)`.
        layer.scope_all = true;
        let (rows, _) = draw(&layer, &store, 120, 30);
        let text = screen(&rows);
        assert!(text.contains("worktree login ~/login"), "{text}");
    }

    #[test]
    fn rows_are_two_lines_with_age_groups_and_the_current_mark() {
        let store = store(&[]);
        let layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("Resume session"), "{text}");
        assert!(text.contains("this folder"), "{text}");
        assert!(text.contains("◆ fix the parser"), "{text}");
        assert!(text.contains("7 msgs"), "{text}");
        assert!(text.contains("Named work"), "{text}");
    }

    #[test]
    fn enter_answers_the_session_path_and_the_actions_menu_answers_with_the_label() {
        let store = store(&["Open in new window"]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent,
            vec![Action::Overlay(OverlayAction::AnswerUi {
                request_id: "pick-1".into(),
                answer: UiAnswer::Value(layer.path_at(&store, 1).expect("path")),
            })]
        );
        layer.handle_key(&ctrl('o'), &store);
        assert!(matches!(layer.mode, Mode::Actions(0)));
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("enter run · esc/ctrl+c back"),
            "{}",
            screen(&rows)
        );
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert!(matches!(
            sent.as_slice(),
            [Action::Overlay(OverlayAction::AnswerUiAction { action, .. })] if action == "Open in new window"
        ));
    }

    #[test]
    fn a_click_in_the_actions_menu_only_highlights() {
        let store = store(&["One", "Two"]);
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('o'), &store);
        let double = PointerEvent::DoubleClick {
            target: crate::ui::interact::Target::ListRow { layer: 3, index: 1 },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&double, &store)).is_empty());
        assert_eq!(layer.mode, Mode::Actions(1));
    }

    #[test]
    fn tab_asks_the_host_for_the_other_scope_and_shows_loading_until_it_lands() {
        let mut store = store(&[]);
        let mut layer = layer(&store);
        let sent = actions(layer.handle_key(&key(KeyCode::Tab), &store));
        assert_eq!(
            sent,
            vec![Action::Send(Outgoing::SessionsListPicker {
                picker: "pick-1".into(),
                scope: "all".into()
            })]
        );
        let _ = store.send(Outgoing::SessionsListPicker {
            picker: "pick-1".into(),
            scope: "all".into(),
        });
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("loading…"), "{text}");
        assert!(
            !text.contains("fix the parser"),
            "the old scope's rows wait: {text}"
        );
        store.requests = crate::store::Requests::default();
        store.overlay.data.sessions_rev += 1;
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(
            text.contains("all folders") && !text.contains("loading…"),
            "{text}"
        );
        // Recency order in the all-folders scope groups by folder, once.
        assert_eq!(text.matches("~/project").count(), 1, "{text}");
    }

    #[test]
    fn a_failed_list_ends_the_wait_with_an_error() {
        let store = store(&[]);
        let mut layer = layer(&store);
        actions(layer.handle_key(&key(KeyCode::Tab), &store));
        // No request is pending: the answer was an error.
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("Failed to load sessions"), "{text}");
        assert!(!text.contains("loading…"), "{text}");
    }

    #[test]
    fn deleting_asks_first_refuses_the_current_session_and_sends_one_removal() {
        let mut store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('d'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("Cannot delete the currently active session"));
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&ctrl('d'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("Delete session? enter confirm · esc/ctrl+c cancel"),
            "{}",
            screen(&rows)
        );
        // A stray key or click does not answer the question.
        assert!(actions(layer.handle_key(&key(KeyCode::Char('y')), &store)).is_empty());
        let click = PointerEvent::Click {
            target: crate::ui::interact::Target::ListRow { layer: 3, index: 1 },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&click, &store)).is_empty());
        assert!(matches!(layer.mode, Mode::Confirm(_)));
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent,
            vec![Action::Send(Outgoing::SessionsRemove {
                picker: "pick-1".into(),
                paths: vec!["/s/b.jsonl".into()]
            })]
        );
        let _ = store.send(Outgoing::SessionsRemove {
            picker: "pick-1".into(),
            paths: vec!["/s/b.jsonl".into()],
        });
        layer.sync(&store);
        assert!(matches!(layer.mode, Mode::Deleting(1)));
        store.requests = crate::store::Requests::default();
        store.overlay.data.session_removal = Some(SessionRemoval {
            removed: vec!["/s/b.jsonl".into()],
            problems: Vec::new(),
            method: Some("trash".into()),
        });
        store.overlay.data.session_removal_rev += 1;
        store
            .overlay
            .data
            .sessions
            .as_mut()
            .expect("sessions")
            .retain(|s| s.path != "/s/b.jsonl");
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("Session moved to trash"));
    }

    /// Sends `outgoing` through the store and answers it with `reply` (`response{id, ...}`), as the host would.
    fn answer(store: &mut Store, outgoing: Outgoing, reply: serde_json::Value) {
        let Some(crate::store::Effect::Send(frame)) = store.send(outgoing) else {
            panic!("no frame");
        };
        let id = frame
            .request_id()
            .map(str::to_string)
            .expect("a request id");
        let mut line = reply;
        line["type"] = serde_json::json!("response");
        line["id"] = serde_json::json!(id);
        crate::store::reduce(
            store,
            Action::Host(crate::protocol::decode_host_line(&line.to_string()).expect("decodes")),
        );
    }

    #[test]
    fn ctrl_r_names_the_highlighted_session_and_the_renamed_row_replaces_it() {
        let mut store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert_eq!(selected_title(&layer, &store), "Named work");
        layer.handle_key(&ctrl('r'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("Rename Session"), "{text}");
        assert!(text.contains("Named work▏"), "{text}");
        assert!(text.contains("enter save · esc/ctrl+c cancel"), "{text}");
        for _ in 0.."work".len() {
            layer.handle_key(&key(KeyCode::Backspace), &store);
        }
        typed(&mut layer, &store, "plan");
        layer.handle_paste("\n v2", &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        let rename = Outgoing::SessionsRename {
            picker: "pick-1".into(),
            path: "/s/b.jsonl".into(),
            name: "Named plan  v2".into(),
        };
        assert_eq!(sent, vec![Action::Send(rename.clone())]);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("Renaming session… · esc/ctrl+c close (continues)"),
            "{}",
            screen(&rows)
        );
        answer(
            &mut store,
            rename,
            serde_json::json!({"ok": true, "data": {"path": "/s/b.jsonl", "id": "/s/b", "cwd": "/home/me/project",
                "name": "Named plan  v2", "created": "2023-11-14T20:00:00.000Z",
                "modified": "2023-11-14T20:00:00.000Z", "messageCount": 7, "firstMessage": "日本語のタスク"}}),
        );
        layer.sync(&store);
        assert_eq!(layer.mode, Mode::List);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        // A title collapses its whitespace (`cleanTitle`).
        assert!(text.contains("Named plan v2"), "{text}");
        assert!(!text.contains("Renaming session"), "{text}");
        assert!(!text.contains("Failed to rename"), "{text}");
        assert_eq!(selected_title(&layer, &store), "Named plan v2");
    }

    #[test]
    fn the_rename_field_shows_a_trailing_space_before_the_caret() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&ctrl('r'), &store);
        typed(&mut layer, &store, " ");
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("Named work ▏"), "{}", screen(&rows));
    }

    #[test]
    fn a_refused_rename_says_so_and_an_empty_name_or_esc_sends_nothing() {
        let mut store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('r'), &store);
        // The first row has no name: the field starts empty, and an empty name is not sent.
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        assert!(matches!(layer.mode, Mode::Rename { .. }));
        layer.handle_key(&key(KeyCode::Esc), &store);
        assert_eq!(layer.mode, Mode::List);
        layer.handle_key(&ctrl('r'), &store);
        typed(&mut layer, &store, "x");
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        let Some(Action::Send(rename)) = sent.into_iter().next() else {
            panic!("a rename");
        };
        answer(
            &mut store,
            rename,
            serde_json::json!({"ok": false, "error": "That session picker is no longer open."}),
        );
        layer.sync(&store);
        assert_eq!(layer.mode, Mode::List);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("Failed to rename"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn a_refused_removal_returns_to_the_list_with_an_error() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&ctrl('d'), &store);
        actions(layer.handle_key(&key(KeyCode::Enter), &store));
        // The response was an error: nothing is pending and no removal landed.
        layer.sync(&store);
        assert_eq!(layer.mode, Mode::List);
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("Failed to delete"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn the_current_session_cannot_be_marked() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('x'), &store);
        assert!(layer.marks.is_empty());
        assert_eq!(layer.selected, 0, "a refused mark does not move the cursor");
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&ctrl('x'), &store);
        assert_eq!(layer.marks.len(), 1);
        layer.handle_key(&ctrl('d'), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert!(
            matches!(sent.as_slice(), [Action::Send(Outgoing::SessionsRemove { paths, .. })] if paths.len() == 1)
        );
        assert!(
            layer.marks.is_empty(),
            "a confirmed delete clears the marks"
        );
    }

    #[test]
    fn escape_closes_the_preview_then_clears_marks_then_the_query_then_the_picker() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Char(' ')), &store);
        assert_eq!(layer.mode, Mode::Preview);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(text.contains("First prompt"), "{text}");
        assert!(text.contains("Folder    ~/project"), "{text}");
        assert!(text.contains("Id        /s/current"), "{text}");
        layer.handle_key(&key(KeyCode::Esc), &store);
        assert_eq!(layer.mode, Mode::List);
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&ctrl('x'), &store);
        assert_eq!(layer.marks.len(), 1);
        layer.handle_key(&ctrl('c'), &store);
        assert!(layer.marks.is_empty());
        typed(&mut layer, &store, "old");
        layer.handle_key(&key(KeyCode::Esc), &store);
        assert!(layer.query.is_empty());
        let sent = actions(layer.handle_key(&key(KeyCode::Esc), &store));
        assert_eq!(sent, vec![Action::Overlay(OverlayAction::Close(3))]);
    }

    #[test]
    fn search_filters_phrases_regexes_and_reports_errors() {
        let store = store(&[]);
        let mut layer = layer(&store);
        typed(&mut layer, &store, "\"old   chat\"");
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(
            text.contains("old chat") && !text.contains("Named work"),
            "{text}"
        );
        layer.query = "re:^/s/(b|d)\\b".into();
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(
            text.contains("Named work") && text.contains("old chat") && !text.contains("parser"),
            "{text}"
        );
        layer.query = "re:".into();
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("Invalid search: Empty regex · esc clears"));
        layer.query = "re:(".into();
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(
            screen(&rows).contains("Invalid search:"),
            "{}",
            screen(&rows)
        );
        layer.query = "zzzz".into();
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("No sessions match \"zzzz\" · esc clears"));
    }

    #[test]
    fn typing_keeps_the_highlighted_session_and_the_sort_word_stays() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert_eq!(selected_title(&layer, &store), "forked idea");
        typed(&mut layer, &store, "i");
        assert_eq!(selected_title(&layer, &store), "forked idea");
        let (rows, _) = draw(&layer, &store, 100, 24);
        assert!(screen(&rows).contains("recent"), "{}", screen(&rows));
        layer.handle_key(&ctrl('s'), &store);
        assert_eq!(selected_title(&layer, &store), "forked idea");
    }

    #[test]
    fn ctrl_backspace_erases_the_last_word_after_a_wide_space() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.query = "日本\u{3000}語".into();
        let erase = KeyEvent::new(KeyCode::Backspace, KeyModifiers::CONTROL);
        layer.handle_key(&erase, &store);
        assert_eq!(layer.query, "日本\u{3000}");
        layer.handle_key(&erase, &store);
        assert_eq!(layer.query, "");
    }

    #[test]
    fn a_paste_searches_and_never_reaches_the_editor() {
        let store = store(&[]);
        let mut layer = layer(&store);
        assert_eq!(
            actions(layer.handle_paste("old\nchat", &store)),
            vec![Action::Send(Outgoing::SessionsSearch {
                picker: "pick-1".into(),
                scope: "current".into(),
                query: "old chat".into(),
            })]
        );
        assert_eq!(layer.query, "old chat");
    }

    #[test]
    fn threaded_sort_draws_fork_art_under_its_root_and_every_width_stays_inside_the_frame() {
        let store = store(&[]);
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('s'), &store);
        assert_eq!(layer.sort, Sort::Relevance);
        layer.handle_key(&ctrl('s'), &store);
        assert_eq!(layer.sort, Sort::Threaded);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        // A first-level fork sits three columns in, under its parent (`ancestorContinues` starts with `false`).
        assert!(text.contains("   └─   forked idea"), "{text}");
        for width in [24u16, 40, 80, 140] {
            let (rows, _) = draw(&layer, &store, width, 24);
            assert!(
                rows.iter().all(|row| str_width(row) <= usize::from(width)),
                "width {width}"
            );
        }
    }

    #[test]
    fn a_root_with_a_newer_fork_sorts_by_the_fork() {
        let mut store = store(&[]);
        store.overlay.data.sessions = Some(vec![
            info(
                "/s/a.jsonl",
                None,
                "newer root",
                "2023-11-14T21:00:00.000Z",
                None,
            ),
            info(
                "/s/b.jsonl",
                None,
                "older root",
                "2023-11-01T10:00:00.000Z",
                None,
            ),
            info(
                "/s/c.jsonl",
                None,
                "fresh fork",
                "2023-11-14T22:00:00.000Z",
                Some("/s/b.jsonl"),
            ),
        ]);
        let mut layer = layer(&store);
        layer.sort = Sort::Threaded;
        let titles: Vec<String> = layer
            .rows(&store, 80, 0.0)
            .unwrap_or_default()
            .iter()
            .map(|row| title_of(row.info, 80))
            .collect();
        assert_eq!(titles, ["older root", "fresh fork", "newer root"]);
    }

    #[test]
    fn the_named_filter_ignores_generated_names() {
        let mut store = store(&[]);
        if let Some(sessions) = store.overlay.data.sessions.as_mut() {
            sessions[3].name = Some("Auto title".into());
            sessions[3].name_source = Some("generated".into());
        }
        let mut layer = layer(&store);
        layer.handle_key(&ctrl('n'), &store);
        let (rows, _) = draw(&layer, &store, 100, 24);
        let text = screen(&rows);
        assert!(
            text.contains("Named work") && !text.contains("Auto title"),
            "{text}"
        );
    }

    #[test]
    fn rows_register_clicks_and_a_click_on_the_selected_row_resumes_it() {
        let store = store(&[]);
        let mut layer = layer(&store);
        let (_, view) = draw(&layer, &store, 100, 24);
        let rows = view
            .interact
            .regions()
            .iter()
            .filter(|region| matches!(region.target, crate::ui::interact::Target::ListRow { .. }))
            .count();
        assert_eq!(rows, 4);
        let click = |index| PointerEvent::Click {
            target: crate::ui::interact::Target::ListRow { layer: 3, index },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&click(2), &store)).is_empty());
        assert_eq!(layer.selected, 2);
        assert_eq!(actions(layer.handle_pointer(&click(2), &store)).len(), 1);
    }

    #[test]
    fn hints_follow_the_node_order_and_drop_the_move_keys_first() {
        let store = store(&[]);
        let layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 140, 24);
        let text = screen(&rows);
        assert!(
            text.contains(
                "enter resume · space preview · tab scope · ctrl+r rename · ctrl+x mark · ctrl+d delete · esc/ctrl+c close"
            ),
            "{text}"
        );
        assert!(
            !text.contains("↑/↓ move"),
            "the move keys drop first: {text}"
        );
        let (rows, _) = draw(&layer, &store, 60, 24);
        let text = screen(&rows);
        assert!(
            text.contains("enter resume · ctrl+d delete · esc/ctrl+c close"),
            "{text}"
        );
    }
}
