//! `TranscriptSlice`: the transcript's cells (messages, tool calls, activities, errors, local notices) ordered by the
//! wire `order`, with an id -> index map and a per-cell `rev` that bumps on every change, so a layout cache keyed by
//! `(id, rev, width, flags)` recomputes only the cell that changed.
//!
//! The transcript view relies on `cells()`, `rev`, `SortKey`, `expand_all`, `layout_epoch` and `cleared_through`.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use crate::protocol::{Activity, ApplicationError, Message, StatusLink, Tool};

use super::Store;
use super::effect::Effect;

/// A transcript item's identity. Messages, tools and activities have their own id spaces on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum CellId {
    Message(String),
    Tool(String),
    Activity(String),
    Error(String),
    /// A notice this client made (decode failure, disconnect, command outcome).
    Local(u64),
}

/// Where a cell sits: the wire `order` of the item it follows, then arrival among items without one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
pub struct SortKey {
    pub order: u64,
    pub sub: u64,
}

impl SortKey {
    /// Where an activity sits: with the message or tool of wire `order` it follows, after it and after anything already
    /// there (ties keep arrival order). History placement is in `store/history.rs`.
    pub const fn activity(order: u64) -> Self {
        Self { order, sub: 0 }
    }
}

/// A local notice's level (`ApplicationNoticeLevel`, plus success for command outcomes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum NoticeLevel {
    #[default]
    Info,
    Success,
    Warning,
    Error,
}

/// A notice this client shows in the transcript.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub level: NoticeLevel,
    pub text: String,
    /// A line the host's `showStatus` wrote (owner `status`): drawn without the `System ·` label.
    pub status: bool,
}

/// The owner the host gives its `showStatus` lines.
pub const STATUS_OWNER: &str = "status";

/// A report the host answered a command with (`submit` outcome `report`): a local cell, not part of the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    pub title: String,
    pub markdown: String,
}

/// What a cell holds.
#[derive(Debug, Clone, PartialEq)]
pub enum CellBody {
    Message(Box<Message>),
    Tool(Box<Tool>),
    Activity(Box<Activity>),
    Error(ApplicationError),
    Notice(Notice),
    Report(Box<Report>),
}

/// One transcript item.
#[derive(Debug, Clone, PartialEq)]
pub struct Cell {
    pub id: CellId,
    pub key: SortKey,
    /// Bumps on every change of this cell (content or its own expansion), unique across the slice.
    pub rev: u64,
    /// The user expanded (or, for an expanded-by-default cell, collapsed) this cell.
    pub toggled: bool,
    pub body: CellBody,
}

impl Cell {
    /// Whether the cell draws anything: `display: false` messages and tool results attached to tool rows do not.
    pub fn is_visible(&self) -> bool {
        match &self.body {
            CellBody::Message(message) => message.is_displayed() && message.role != "toolResult",
            // A call a tool makes while it runs is its parent's work, recorded on the parent's result: no row.
            CellBody::Tool(tool) => tool.data.parent_tool_call_id.is_none(),
            // The web activity log (model changes, turn boundaries, feature state) is kept for placement and paging but
            // draws no row; the terminal never shows it (`is_terminal_row`).
            CellBody::Activity(activity) => activity.is_terminal_row(),
            _ => true,
        }
    }

    /// What makes two system rows the same line: an activity row that collapses repeats, by kind and text.
    fn repeat_key(&self) -> Option<(&str, &str)> {
        match &self.body {
            CellBody::Activity(activity) if activity.collapses_repeats() => {
                Some((activity.kind.as_str(), activity.text.as_str()))
            }
            _ => None,
        }
    }

    /// Who wrote this cell when it is a host notice that may fold into a group: not a failure, and drawn.
    fn group_member(&self) -> Option<String> {
        if !self.is_visible() {
            return None;
        }
        let notice = self.message()?.host_notice()?;
        (!notice.failure).then_some(notice.name)
    }

    /// A visible `octocode-wake` activity row.
    pub fn is_wake(&self) -> bool {
        matches!(
            &self.body,
            CellBody::Activity(activity)
                if activity.is_terminal_row() && activity.kind == "octocode-wake"
        )
    }

    /// A visible `octocode-backlog-line` activity row.
    pub fn is_backlog_line(&self) -> bool {
        match &self.body {
            CellBody::Activity(activity) if activity.is_terminal_row() => {
                activity.kind == "octocode-backlog-line"
                    || activity
                        .data
                        .as_ref()
                        .and_then(|data| data.get("customType"))
                        .and_then(serde_json::Value::as_str)
                        == Some("octocode-backlog-line")
            }
            _ => false,
        }
    }

    pub fn activity(&self) -> Option<&Activity> {
        match &self.body {
            CellBody::Activity(activity) => Some(activity),
            _ => None,
        }
    }

    pub fn message(&self) -> Option<&Message> {
        match &self.body {
            CellBody::Message(message) => Some(message),
            _ => None,
        }
    }

    pub fn tool(&self) -> Option<&Tool> {
        match &self.body {
            CellBody::Tool(tool) => Some(tool),
            _ => None,
        }
    }
}

/// Transcript presentation changes.
#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptAction {
    /// Ctrl+O: expand or collapse every tool row, long response and summary.
    ToggleExpandAll,
    /// Ctrl+T: show or hide thinking blocks.
    ToggleThinking,
    /// A click on a cell's toggle target.
    ToggleCell(CellId),
    /// A transient message drawn top-right over the transcript.
    Flash { text: String, ttl_ms: u64 },
    /// Copy the selected text; the confirmation is a flash, not a transcript notice.
    CopySelection(String),
    /// Open the transcript search box (`/find`).
    OpenSearch,
    /// A click on one thinking run of a message (`thinkingVisibilityOverrides`): that run alone shows or hides. `run`
    /// counts the message's shown runs (those with text) from 0. Separate from `ToggleCell`, which folds the message's
    /// long text.
    ToggleThinkingRun { id: CellId, run: usize },
}

/// A transient message over the transcript's top-right corner (copy confirmations, mouse-capture notices).
#[derive(Debug, Clone, PartialEq)]
pub struct Flash {
    pub text: String,
    pub at: Instant,
    pub ttl: Duration,
}

impl Flash {
    /// When the flash is gone.
    pub fn expires(&self) -> Instant {
        self.at + self.ttl
    }
}

/// The transcript slice.
#[derive(Debug, Clone, Default)]
pub struct TranscriptSlice {
    cells: Vec<Cell>,
    index: HashMap<CellId, usize>,
    next_rev: u64,
    next_sub: u64,
    next_local: u64,
    max_order: Option<u64>,
    /// Ctrl+O state.
    pub expand_all: bool,
    /// Ctrl+T state: thinking blocks hidden.
    pub thinking_hidden: bool,
    /// Bumps when every cell must lay out again (theme, settings, expand-all, thinking toggle).
    pub layout_epoch: u64,
    /// Assets fetched with `asset.read` (full texts, image bytes), by asset id, within a byte budget; write through
    /// `store_asset`.
    pub assets: super::assets::Assets,
    /// More history exists before the first cell (`history` paging).
    pub has_more_before: bool,
    /// Ids of failed assistant messages that were sent again (they read `Retried after error:`): marked when a retry
    /// starts, unmarked when it is cancelled before it ran (`markRetriedAttempt`).
    pub retried: HashSet<String>,
    /// Thinking runs the user showed (`false`) or hid (`true`) with a click, by message and run index
    /// (`thinkingVisibilityOverrides`): a run's own choice wins over `hideThinkingBlock`; Ctrl+T clears them.
    thinking_runs: HashMap<CellId, HashMap<usize, bool>>,
    /// How long each thinking block took, timed by the reducer as messages stream.
    pub thinking_spans: super::thinking::ThinkingSpans,
    /// The notice cell a notice owner last wrote, while it is the transcript's last row: the owner's next notice
    /// replaces it (`showStatus` coalescing).
    owned_notice: Option<(String, CellId)>,
    /// The link a notice's text ends with (`StatusLink`), by notice cell: its label as drawn, and its URL when that is
    /// an http(s) URL without spaces or controls (the cell's hyperlink; otherwise the label is plain text).
    pub notice_links: HashMap<CellId, (String, Option<String>)>,
    /// Report cells by the id the host gave them: a later report with that id replaces the cell.
    reports: HashMap<String, CellId>,
    /// The `before` cursor for the next `history` request.
    pub history_before: Option<String>,
    /// Paging state of the history requests (cursors, in-flight flag, full-text assets asked for).
    pub history: super::history::HistoryState,
    /// Transient messages, oldest first (the view draws the live ones).
    pub flashes: Vec<Flash>,
    /// Bumps to ask the view to open the search box.
    pub search_seq: u64,
    /// What a copy in flight will say when it succeeds (`3 lines · 1,204 chars`).
    pub pending_copy: Option<String>,
    /// The terminal-selection hint was shown once.
    pub copy_hint_shown: bool,
}

impl TranscriptSlice {
    /// Cells in display order.
    pub fn cells(&self) -> &[Cell] {
        &self.cells
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.cells.len()
    }

    /// Whether the contiguous visible `octocode-backlog-line` run starting at `start` has 3 or more distinct texts
    /// (enough to fold into one expandable `Backlog (N updates)` summary instead of per-text `×N` repeat rows).
    fn backlog_run_folds(&self, start: usize) -> bool {
        let mut distinct: Vec<&str> = Vec::with_capacity(3);
        for cell in self.cells[start..].iter().filter(|cell| cell.is_visible()) {
            if !cell.is_backlog_line() {
                break;
            }
            let Some(text) = cell.activity().map(|a| a.text.as_str()) else {
                break;
            };
            if !distinct.contains(&text) {
                distinct.push(text);
                if distinct.len() >= 3 {
                    return true;
                }
            }
        }
        false
    }

    /// Cells that draw something. A system row that repeats the one drawn just before it (hidden cells between them
    /// do not count) is folded into that row, which shows the count (`repeat_count`). Consecutive visible
    /// `octocode-wake` rows fold into the first row of the run (`wake_group`), and consecutive visible
    /// `octocode-backlog-line` runs with 3+ distinct texts fold into the first row (`backlog_group`).
    pub fn visible(&self) -> impl Iterator<Item = &Cell> {
        let mut previous: Option<(&str, &str)> = None;
        let mut in_group = false;
        let mut in_wake = false;
        let mut in_backlog: Option<bool> = None;
        self.cells
            .iter()
            .enumerate()
            .filter_map(move |(index, cell)| {
                if !cell.is_visible() {
                    return None;
                }
                let wake = cell.is_wake();
                let wake_folded = wake && in_wake;
                in_wake = wake;

                let backlog = cell.is_backlog_line();
                let backlog_folded = if backlog {
                    match in_backlog {
                        Some(folds) => folds,
                        None => {
                            let folds = self.backlog_run_folds(index);
                            in_backlog = Some(folds);
                            false
                        }
                    }
                } else {
                    in_backlog = None;
                    false
                };

                let key = cell.repeat_key();
                let repeat = key.is_some() && key == previous;
                previous = key;
                // A host notice right after another folds into that group's first row (`notice_group`).
                let member = cell.group_member().is_some();
                let folded = member && in_group;
                in_group = member;
                (!repeat && !folded && !wake_folded && !backlog_folded).then_some(cell)
            })
    }

    /// The activities of the contiguous visible `octocode-wake` run that opens at `id`, in order.
    pub fn wake_group(&self, id: &CellId) -> Vec<&Activity> {
        let Some(index) = self.index_of(id) else {
            return Vec::new();
        };
        if !self.cells.get(index).is_some_and(Cell::is_wake) {
            return Vec::new();
        }
        let before_is_wake = self.cells[..index]
            .iter()
            .rev()
            .find(|cell| cell.is_visible())
            .is_some_and(Cell::is_wake);
        if before_is_wake {
            return Vec::new();
        }
        self.cells[index..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.is_wake())
            .filter_map(Cell::activity)
            .collect()
    }

    /// Marks the first row of the `octocode-wake` run that holds `index` as changed (walking backward over the run).
    fn touch_wake_head(&mut self, index: usize) {
        if !self.cells.get(index).is_some_and(Cell::is_wake) {
            return;
        }
        let mut head = index;
        let mut cursor = index;
        while cursor > 0 {
            cursor -= 1;
            let cell = &self.cells[cursor];
            if !cell.is_visible() {
                continue;
            }
            if cell.is_wake() {
                head = cursor;
            } else {
                break;
            }
        }
        if head != index {
            let rev = self.bump();
            self.cells[head].rev = rev;
        }
    }

    /// The activities of the contiguous visible `octocode-backlog-line` run that opens at `id`, when the run has
    /// 3 or more distinct texts; empty otherwise (so 1–2 distinct texts keep per-text `repeat_count` rows).
    pub fn backlog_group(&self, id: &CellId) -> Vec<&Activity> {
        let Some(index) = self.index_of(id) else {
            return Vec::new();
        };
        if !self.cells.get(index).is_some_and(Cell::is_backlog_line) {
            return Vec::new();
        }
        let before_is_backlog = self.cells[..index]
            .iter()
            .rev()
            .find(|cell| cell.is_visible())
            .is_some_and(Cell::is_backlog_line);
        if before_is_backlog || !self.backlog_run_folds(index) {
            return Vec::new();
        }
        self.cells[index..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.is_backlog_line())
            .filter_map(Cell::activity)
            .collect()
    }

    /// Marks the first row of the `octocode-backlog-line` run that holds `index` as changed (walking backward over the run).
    fn touch_backlog_head(&mut self, index: usize) {
        if !self.cells.get(index).is_some_and(Cell::is_backlog_line) {
            return;
        }
        let mut head = index;
        let mut cursor = index;
        while cursor > 0 {
            cursor -= 1;
            let cell = &self.cells[cursor];
            if !cell.is_visible() {
                continue;
            }
            if cell.is_backlog_line() {
                head = cursor;
            } else {
                break;
            }
        }
        if head != index {
            let rev = self.bump();
            self.cells[head].rev = rev;
        }
    }

    /// Bumps the surviving wake/backlog group head around `removed_at` after a cell is removed.
    fn touch_group_after_remove(&mut self, removed_at: usize, was_wake: bool, was_backlog: bool) {
        if was_wake {
            if let Some(prev) = self.cells[..removed_at.min(self.cells.len())]
                .iter()
                .rposition(Cell::is_visible)
                && self.cells[prev].is_wake()
            {
                let rev = self.bump();
                self.cells[prev].rev = rev;
                self.touch_wake_head(prev);
            }
            if let Some(offset) = self.cells[removed_at.min(self.cells.len())..]
                .iter()
                .position(Cell::is_visible)
            {
                let next = removed_at.min(self.cells.len()) + offset;
                if self.cells[next].is_wake() {
                    let rev = self.bump();
                    self.cells[next].rev = rev;
                }
            }
        }
        if was_backlog {
            if let Some(prev) = self.cells[..removed_at.min(self.cells.len())]
                .iter()
                .rposition(Cell::is_visible)
                && self.cells[prev].is_backlog_line()
            {
                let rev = self.bump();
                self.cells[prev].rev = rev;
                self.touch_backlog_head(prev);
            }
            if let Some(offset) = self.cells[removed_at.min(self.cells.len())..]
                .iter()
                .position(Cell::is_visible)
            {
                let next = removed_at.min(self.cells.len()) + offset;
                if self.cells[next].is_backlog_line() {
                    let rev = self.bump();
                    self.cells[next].rev = rev;
                }
            }
        }
    }

    /// The names of the host notices the row `id` stands for when it opens a run of two or more (itself first, in order,
    /// each kept once); empty when `id` is not the head of such a run.
    pub fn notice_group(&self, id: &CellId) -> Vec<String> {
        let Some(index) = self.index_of(id) else {
            return Vec::new();
        };
        let Some(first) = self.cells.get(index).and_then(Cell::group_member) else {
            return Vec::new();
        };
        let before = self.cells[..index]
            .iter()
            .rev()
            .find(|cell| cell.is_visible())
            .and_then(Cell::group_member);
        if before.is_some() {
            return Vec::new();
        }
        let mut names = vec![first];
        for name in self.cells[index + 1..]
            .iter()
            .filter(|cell| cell.is_visible())
            .map_while(Cell::group_member)
        {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        // A run of one is the notice itself.
        let run = self.group_run(index);
        if run < 2 { Vec::new() } else { names }
    }

    /// The cells of the run of host notices that opens at `index`.
    pub fn group_run(&self, index: usize) -> usize {
        self.cells[index..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.group_member().is_some())
            .count()
    }

    /// The cells of the run that opens at the row `id`, in order.
    pub fn group_cells(&self, id: &CellId) -> Vec<&Cell> {
        let Some(index) = self.index_of(id) else {
            return Vec::new();
        };
        self.cells[index..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.group_member().is_some())
            .collect()
    }

    /// Marks the first row of the host-notice run that holds `index` as changed: its group row moved.
    fn touch_notice_head(&mut self, index: usize) {
        if self.cells.get(index).and_then(Cell::group_member).is_none() {
            return;
        }
        let head = self.cells[..=index]
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, cell)| cell.is_visible())
            .take_while(|(_, cell)| cell.group_member().is_some())
            .last()
            .map(|(at, _)| at);
        if let Some(head) = head.filter(|head| *head != index) {
            let rev = self.bump();
            self.cells[head].rev = rev;
        }
    }

    /// How many times the system row `id` is drawn in a row: 1 for a line seen once, more when the identical rows
    /// that follow it were folded into it.
    pub fn repeat_count(&self, id: &CellId) -> usize {
        let Some(index) = self.index_of(id) else {
            return 1;
        };
        let Some(key) = self.cells.get(index).and_then(Cell::repeat_key) else {
            return 1;
        };
        1 + self.cells[index + 1..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.repeat_key() == Some(key))
            .count()
    }

    /// Marks the first row of the run of identical system rows that holds `index` as changed: its count moved.
    fn touch_run_head(&mut self, index: usize) {
        let Some(key) = self.cells.get(index).and_then(Cell::repeat_key) else {
            return;
        };
        let head = self.cells[..index]
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, cell)| cell.is_visible())
            .take_while(|(_, cell)| cell.repeat_key() == Some(key))
            .last()
            .map(|(at, _)| at);
        if let Some(head) = head {
            let rev = self.bump();
            self.cells[head].rev = rev;
        }
    }

    pub fn index_of(&self, id: &CellId) -> Option<usize> {
        self.index.get(id).copied()
    }

    pub fn get(&self, id: &CellId) -> Option<&Cell> {
        self.index_of(id).and_then(|index| self.cells.get(index))
    }

    /// Changes whenever a cell is added, changed or removed: the newest revision handed out and the cell count.
    pub fn stamp(&self) -> (u64, usize) {
        (self.next_rev, self.cells.len())
    }

    fn bump(&mut self) -> u64 {
        self.next_rev += 1;
        self.next_rev
    }

    /// Mutates a cell and bumps its `rev`. Returns `None` when the cell is unknown.
    pub fn update<R>(&mut self, id: &CellId, change: impl FnOnce(&mut Cell) -> R) -> Option<R> {
        let index = self.index_of(id)?;
        let rev = self.bump();
        let cell = self.cells.get_mut(index)?;
        let result = change(cell);
        cell.rev = rev;
        Some(result)
    }

    /// Changes a message in place and bumps the cell's `rev` and times its thinking blocks, only when `change` succeeds
    /// (a failed change leaves the cell and its `rev` alone). `None` when the cell is not a message.
    pub fn update_message<E>(
        &mut self,
        id: &CellId,
        now: Instant,
        change: impl FnOnce(&mut Message) -> Result<(), E>,
    ) -> Option<Result<(), E>> {
        let index = self.index_of(id)?;
        let cell = self.cells.get_mut(index)?;
        let CellBody::Message(message) = &mut cell.body else {
            return None;
        };
        if let Err(error) = change(message) {
            return Some(Err(error));
        }
        self.thinking_spans.observe_message(message, now);
        self.next_rev += 1;
        cell.rev = self.next_rev;
        Some(Ok(()))
    }

    /// The sort key for a wire item: its own order, else after everything seen so far.
    pub fn key_for_order(&mut self, order: Option<u64>) -> SortKey {
        match order {
            Some(order) => {
                let first = self.max_order.is_none();
                self.max_order = Some(self.max_order.map_or(order, |max| max.max(order)));
                // The first wire item comes after what is already drawn: the startup notices and activities sit at
                // order 0 by arrival, and item 0 at `sub: 0` would sort above them (a first `!` command's card drew
                // at the top of the transcript).
                if first
                    && self
                        .cells
                        .last()
                        .is_some_and(|cell| cell.key.order >= order)
                {
                    self.next_sub += 1;
                    return SortKey {
                        order,
                        sub: self.next_sub,
                    };
                }
                SortKey { order, sub: 0 }
            }
            None => self.key_after_last(),
        }
    }

    /// A user shell's live output (`bash_execution_update` activities, or the card made of one) goes once its command's
    /// recorded card has arrived: the card holds the same output. Live output newer than the newest recorded
    /// `bashExecution` message stays (a command still running, or one whose result waits for the run's end).
    pub fn retire_shell_output(&mut self) {
        let Some(finished) = self.last_shell_card() else {
            return;
        };
        let retired: Vec<CellId> = self
            .cells
            .iter()
            .filter(|cell| match (&cell.id, &cell.body) {
                (_, CellBody::Activity(activity)) => {
                    activity.kind == "bash_execution_update" && activity.at <= finished
                }
                (CellId::Activity(_), CellBody::Message(running)) => {
                    running.role == "bashExecution"
                        && running.timestamp.is_some_and(|at| at <= finished)
                }
                _ => false,
            })
            .map(|cell| cell.id.clone())
            .collect();
        for id in retired {
            self.remove(&id);
        }
    }

    /// When the newest recorded `bashExecution` card was recorded (ms since the epoch).
    fn last_shell_card(&self) -> Option<f64> {
        self.cells
            .iter()
            .filter(|cell| matches!(cell.id, CellId::Message(_)))
            .filter_map(|cell| cell.message())
            .filter(|message| message.role == "bashExecution" && message.complete)
            .filter_map(|message| message.timestamp)
            .reduce(f64::max)
    }

    /// Whether shell output started at `at` belongs to a command whose recorded card is already here: the host says a
    /// command ended after a result it recorded at once, and that late word must not bring the retired output back.
    pub fn shell_output_retired(&self, at: f64) -> bool {
        self.last_shell_card()
            .is_some_and(|finished| at <= finished)
    }

    /// The key of wire item `id` at `order`: the one it already has while its order stays, else `key_for_order`.
    pub fn wire_key(&mut self, id: &CellId, order: u64) -> SortKey {
        match self.get(id) {
            Some(cell) if cell.key.order == order => cell.key,
            _ => self.key_for_order(Some(order)),
        }
    }

    /// A key after every cell so far (for items without a wire order: notices, activities).
    pub fn key_after_last(&mut self) -> SortKey {
        self.next_sub += 1;
        let order = self
            .cells
            .last()
            .map_or(self.max_order.unwrap_or(0), |cell| cell.key.order);
        SortKey {
            order: order.max(self.max_order.unwrap_or(0)),
            sub: self.next_sub,
        }
    }

    /// The order an item without one is inferred at: one past the largest seen (as `ApplicationStream` does).
    pub fn next_order(&self) -> u64 {
        self.max_order.map_or(0, |max| max + 1)
    }

    /// Inserts or replaces a cell. A replaced cell keeps its key unless `key` differs; its `rev` bumps.
    pub fn upsert(&mut self, id: CellId, key: SortKey, body: CellBody) {
        let rev = self.bump();
        if let Some(index) = self.index_of(&id) {
            let same_key = self.cells.get(index).is_some_and(|cell| cell.key == key);
            if same_key {
                if let Some(cell) = self.cells.get_mut(index) {
                    cell.body = body;
                    cell.rev = rev;
                }
                self.touch_run_head(index);
                self.touch_notice_head(index);
                self.touch_wake_head(index);
                self.touch_backlog_head(index);
                return;
            }
            let toggled = self.cells.get(index).is_some_and(|cell| cell.toggled);
            self.remove(&id);
            self.insert(Cell {
                id,
                key,
                rev,
                toggled,
                body,
            });
            return;
        }
        self.insert(Cell {
            id,
            key,
            rev,
            toggled: false,
            body,
        });
    }

    /// Like `upsert`, but a new or moved cell goes before the cells that share its key (items older than every loaded
    /// stamp: history pages). Insert a run newest first to keep its order.
    pub fn upsert_leading(&mut self, id: CellId, key: SortKey, body: CellBody) {
        let toggled = self
            .index_of(&id)
            .and_then(|index| self.cells.get(index))
            .is_some_and(|cell| cell.toggled);
        self.remove(&id);
        let rev = self.bump();
        let cell = Cell {
            id,
            key,
            rev,
            toggled,
            body,
        };
        let position = self
            .cells
            .partition_point(|existing| existing.key < cell.key);
        self.cells.insert(position, cell);
        self.reindex_from(position);
    }

    fn insert(&mut self, cell: Cell) {
        let position = self
            .cells
            .partition_point(|existing| existing.key <= cell.key);
        self.cells.insert(position, cell);
        self.reindex_from(position);
        self.touch_run_head(position);
        self.touch_notice_head(position);
        self.touch_wake_head(position);
        self.touch_backlog_head(position);
    }

    fn reindex_from(&mut self, from: usize) {
        for (offset, cell) in self.cells[from..].iter().enumerate() {
            self.index.insert(cell.id.clone(), from + offset);
        }
    }

    /// Removes a cell.
    pub fn remove(&mut self, id: &CellId) -> Option<Cell> {
        let index = self.index.remove(id)?;
        if index >= self.cells.len() {
            return None;
        }
        let cell = self.cells.remove(index);
        self.reindex_from(index);
        self.touch_group_after_remove(index, cell.is_wake(), cell.is_backlog_line());
        Some(cell)
    }

    /// Drops the cells this client added (notices, reports) and the thinking timings: the session they belonged to
    /// was replaced.
    pub fn clear_locals(&mut self) {
        self.cells
            .retain(|cell| !matches!(cell.id, CellId::Local(_)));
        self.index.clear();
        self.reindex_from(0);
        self.owned_notice = None;
        self.notice_links.clear();
        self.reports.clear();
        self.thinking_spans.clear();
    }

    /// Another session's snapshot is about to replace the cells: what was kept by this session's ids goes (fetched
    /// bodies, what was asked for, retried replies, thinking runs shown or hidden by a click). A reset or a new
    /// snapshot of the same session keeps them: its cells still refer to them.
    pub fn clear_session(&mut self) {
        // Another session's cells may share ids with these: no layout of the old session stays valid.
        self.layout_epoch += 1;
        self.assets.clear();
        self.retried.clear();
        self.thinking_runs.clear();
        self.history.requested.clear();
        self.history.unavailable.clear();
        self.history.evicted.clear();
    }

    /// Keeps a fetched body. A body evicted to make room is no longer "asked for": it is asked for again when its
    /// cell expands or its image is drawn (`history::expansion_requests`, `ImageState::want`).
    pub fn store_asset(&mut self, id: String, payload: crate::protocol::AssetPayload) {
        for evicted in self.assets.insert(id, payload) {
            self.history.requested.remove(&evicted);
            self.history.evicted.insert(evicted);
        }
    }

    /// Replaces every wire cell (snapshot, reset); local notices stay.
    pub fn replace_wire(&mut self, cells: Vec<(CellId, Option<u64>, CellBody)>) {
        // A cell the snapshot leaves as it was keeps its `rev`, so its cached layout stays valid.
        let mut old: HashMap<CellId, Cell> = HashMap::with_capacity(self.cells.len());
        let mut locals: Vec<Cell> = Vec::new();
        for cell in self.cells.drain(..) {
            if matches!(cell.id, CellId::Local(_)) {
                locals.push(cell);
            } else {
                old.insert(cell.id.clone(), cell);
            }
        }
        self.index.clear();
        self.max_order = None;
        // A notice the host said while it started is in the snapshot as an activity too: the local one stays alone.
        let links = &self.notice_links;
        let cells: Vec<_> = cells
            .into_iter()
            .filter(|(_, _, body)| match body {
                CellBody::Activity(activity) => {
                    !notice_repeated(locals.iter().rev().take(8), links, activity)
                }
                _ => true,
            })
            .collect();
        for (id, order, body) in cells {
            let key = self.key_for_order(order);
            let rev = match old.get(&id) {
                Some(before) if !before.toggled && before.body == body => before.rev,
                _ => self.bump(),
            };
            self.cells.push(Cell {
                id,
                key,
                rev,
                toggled: false,
                body,
            });
        }
        self.cells.sort_by_key(|cell| cell.key);
        self.cells.extend(locals);
        self.cells.sort_by_key(|cell| cell.key);
        self.reindex_from(0);
        // A resync can add or remove trailing members behind an unchanged wake/backlog group head: bump every
        // visible wake/backlog group head's rev so its cached layout refreshes.
        let mut heads: Vec<usize> = Vec::new();
        let mut prev_wake = false;
        let mut prev_backlog = false;
        for (index, cell) in self.cells.iter().enumerate() {
            if !cell.is_visible() {
                continue;
            }
            let wake = cell.is_wake();
            let backlog = cell.is_backlog_line();
            if (wake && !prev_wake) || (backlog && !prev_backlog) {
                heads.push(index);
            }
            prev_wake = wake;
            prev_backlog = backlog;
        }
        for head in heads {
            let rev = self.bump();
            self.cells[head].rev = rev;
        }
    }

    /// Appends a local notice after the last cell.
    pub fn push_notice(&mut self, level: NoticeLevel, text: impl Into<String>) -> CellId {
        self.append_notice(level, text.into(), false)
    }

    fn append_notice(&mut self, level: NoticeLevel, text: String, status: bool) -> CellId {
        self.next_local += 1;
        let id = CellId::Local(self.next_local);
        let key = self.key_after_last();
        self.upsert(
            id.clone(),
            key,
            CellBody::Notice(Notice {
                level,
                text,
                status,
            }),
        );
        id
    }

    /// A host notice (`notify`, a command's `ran` message): appended, or written over the transcript's last row when
    /// `owner` wrote that row (`showStatus` updates its last line in place, so a repeated status answer does not pile
    /// up). A `link` is drawn after the text: its label, else its URL, ends the text, and the URL is the hyperlink when
    /// it is an http(s) URL without spaces or controls.
    pub fn push_owned_notice(
        &mut self,
        level: NoticeLevel,
        text: String,
        owner: Option<String>,
        link: Option<StatusLink>,
    ) -> CellId {
        let status = owner.as_deref() == Some(STATUS_OWNER);
        let link = link.map(|link| {
            let url = is_status_url(&link.url).then(|| link.url.clone());
            (link.label.unwrap_or(link.url), url)
        });
        let text = match &link {
            Some((label, _)) => format!("{text}{label}"),
            None => text,
        };
        let last = self.cells.iter().rev().find(|cell| cell.is_visible());
        let replaced = match (&owner, &self.owned_notice, last) {
            (Some(owner), Some((previous, id)), Some(last))
                if owner == previous && *id == last.id =>
            {
                Some(id.clone())
            }
            _ => None,
        };
        let id = match replaced {
            Some(id) => {
                self.update(&id, move |cell| {
                    cell.body = CellBody::Notice(Notice {
                        level,
                        text,
                        status,
                    });
                });
                id
            }
            None => self.append_notice(level, text, status),
        };
        match link {
            Some(link) => self.notice_links.insert(id.clone(), link),
            None => self.notice_links.remove(&id),
        };
        self.owned_notice = owner.map(|owner| (owner, id.clone()));
        id
    }

    /// A local report: appended, or, when the host names one it already sent (`id`), written over that block so a
    /// report that grows (`/btw`, `/context`) stays one block.
    pub fn put_report(&mut self, id: Option<String>, report: Report) -> CellId {
        let known = id
            .as_ref()
            .and_then(|id| self.reports.get(id))
            .filter(|cell| self.index.contains_key(*cell))
            .cloned();
        if let Some(cell) = known {
            self.update(&cell, |cell| cell.body = CellBody::Report(Box::new(report)));
            return cell;
        }
        self.next_local += 1;
        let cell = CellId::Local(self.next_local);
        let key = self.key_after_last();
        self.upsert(cell.clone(), key, CellBody::Report(Box::new(report)));
        if let Some(id) = id {
            self.reports.insert(id, cell.clone());
        }
        cell
    }

    /// The assistant message whose reply streams now: the newest message cell, when it is an incomplete assistant one.
    fn streaming_reply(&self) -> Option<&Cell> {
        self.cells
            .iter()
            .rev()
            .find_map(|cell| cell.message().map(|message| (cell, message)))
            .filter(|(_, message)| message.role == "assistant" && !message.complete)
            .map(|(cell, _)| cell)
    }

    /// Inserts a new feature row (a feature's entry or a wake) above the reply that streams now, so the reply stays
    /// whole (`addAboveStreaming`); after the last cell when nothing streams. A row already shown is replaced where it
    /// is.
    pub fn upsert_above_streaming(&mut self, id: CellId, body: CellBody) {
        if let Some(cell) = self.get(&id) {
            let key = cell.key;
            self.upsert(id, key, body);
            return;
        }
        let Some(reply) = self
            .streaming_reply()
            .map(|cell| (cell.id.clone(), cell.key))
        else {
            let key = self.key_after_last();
            self.upsert(id, key, body);
            return;
        };
        let (reply_id, key) = reply;
        let rev = self.bump();
        let position = self.index_of(&reply_id).unwrap_or(self.cells.len());
        self.cells.insert(
            position,
            Cell {
                id,
                key,
                rev,
                toggled: false,
                body,
            },
        );
        self.reindex_from(position);
    }

    /// Replies a replayed session set aside for a retry now read as retried; a reply whose mark changed lays out again.
    pub fn mark_replayed_retries(&mut self, ids: Vec<String>) {
        for id in ids {
            if self.retried.insert(id.clone()) {
                self.update(&CellId::Message(id), |_| ());
            }
        }
    }

    /// A retry starts (`retried: true`): the newest assistant reply is the attempt that failed, and it reads as retried
    /// from now on; a retry cancelled before it ran (`false`) takes that back (`markRetriedAttempt`).
    pub fn mark_retried(&mut self, retried: bool) {
        let Some((id, message)) = self.cells.iter().rev().find_map(|cell| {
            cell.message()
                .filter(|message| message.role == "assistant")
                .map(|message| (cell.id.clone(), message.id.clone()))
        }) else {
            return;
        };
        let changed = if retried {
            self.retried.insert(message)
        } else {
            self.retried.remove(&message)
        };
        if changed {
            self.update(&id, |_| ());
        }
    }

    /// Whether thinking run `run` of message `id` is hidden: the run's own click choice, else `host_hidden` (the
    /// host's `hideThinkingBlock`) as Ctrl+T flipped it.
    pub fn thinking_run_hidden(&self, id: &CellId, run: usize, host_hidden: bool) -> bool {
        self.thinking_runs
            .get(id)
            .and_then(|runs| runs.get(&run))
            .copied()
            .unwrap_or(host_hidden != self.thinking_hidden)
    }

    /// Shows `text` for `ttl` from `now`.
    pub fn flash(&mut self, text: impl Into<String>, ttl: Duration, now: Instant) {
        self.flashes.retain(|flash| flash.expires() > now);
        self.flashes.push(Flash {
            text: text.into(),
            at: now,
            ttl,
        });
        if self.flashes.len() > 8 {
            self.flashes.remove(0);
        }
    }

    /// The flashes still showing at `now`.
    pub fn live_flashes(&self, now: Instant) -> impl Iterator<Item = &Flash> {
        self.flashes
            .iter()
            .filter(move |flash| flash.expires() > now)
    }

    /// A copy started by `CopySelection` finished. Returns `false` when none was pending (the caller then reports
    /// the copy the usual way). `hint` is the terminal-selection hint to show once after a first success.
    pub fn finish_copy(
        &mut self,
        result: &Result<(), String>,
        now: Instant,
        hint: Option<String>,
    ) -> bool {
        let Some(amount) = self.pending_copy.take() else {
            return false;
        };
        match result {
            Ok(()) => {
                self.flash(
                    format!("Copied {amount}"),
                    Duration::from_millis(1_000),
                    now,
                );
                if let Some(hint) = hint
                    && !self.copy_hint_shown
                {
                    self.copy_hint_shown = true;
                    self.flash(hint, Duration::from_millis(4_000), now);
                }
            }
            Err(error) => {
                let text = if error.starts_with("Copy failed") {
                    error.clone()
                } else {
                    format!("Copy failed: {error}")
                };
                self.flash(text, Duration::from_millis(5_000), now);
            }
        }
        true
    }

    /// Marks every cell for a new layout.
    pub fn invalidate_layout(&mut self) {
        self.layout_epoch += 1;
    }

    /// Whether `activity` repeats a notice already drawn from `ui.request notify` (WIRE.md §ui.request: the reducer
    /// drops the `session.activity` notice with the same text and level that follows): a live `notice` activity whose
    /// text and level match one of the latest local notices.
    pub fn repeats_local_notice(&self, activity: &Activity) -> bool {
        notice_repeated(
            self.cells.iter().rev().take(8),
            &self.notice_links,
            activity,
        )
    }

    /// Whether a live `notice` activity of the wire (a snapshot's) already shows `text` at `level`: the notice
    /// `ui.request notify` brings after the snapshot is the same one.
    pub fn repeats_wire_notice(&self, level: NoticeLevel, text: &str) -> bool {
        self.cells.iter().rev().take(8).any(|cell| {
            let CellBody::Activity(activity) = &cell.body else {
                return false;
            };
            activity.source == crate::protocol::ActivitySource::Live
                && activity.notice_level().map(notice_level_of) == Some(level)
                && activity.text == text
        })
    }
}

fn notice_level_of(level: crate::protocol::NoticeLevelWire) -> NoticeLevel {
    match level {
        crate::protocol::NoticeLevelWire::Warning => NoticeLevel::Warning,
        crate::protocol::NoticeLevelWire::Error => NoticeLevel::Error,
        _ => NoticeLevel::Info,
    }
}

/// Whether one of `cells` is a local notice that `activity` (a live `notice`) repeats.
fn notice_repeated<'a>(
    mut cells: impl Iterator<Item = &'a Cell>,
    links: &HashMap<CellId, (String, Option<String>)>,
    activity: &Activity,
) -> bool {
    if activity.source != crate::protocol::ActivitySource::Live {
        return false;
    }
    let Some(level) = activity.notice_level().map(notice_level_of) else {
        return false;
    };
    cells.any(|cell| {
        let CellBody::Notice(notice) = &cell.body else {
            return false;
        };
        // A notice's link label is not part of the message the activity repeats.
        let message = links
            .get(&cell.id)
            .and_then(|(label, _)| notice.text.strip_suffix(label.as_str()))
            .unwrap_or(&notice.text);
        notice.level == level && message == activity.text
    })
}

/// `statusLink`'s check: an http(s) URL with something after the scheme and no spaces or control characters.
fn is_status_url(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    rest.is_some_and(|rest| {
        !rest.is_empty() && !url.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    })
}

/// Applies a `TranscriptAction`.
pub fn reduce(store: &mut Store, action: TranscriptAction) -> Vec<Effect> {
    let now = store.now;
    let transcript = &mut store.transcript;
    match action {
        TranscriptAction::ToggleExpandAll => {
            transcript.expand_all = !transcript.expand_all;
            transcript.invalidate_layout();
            let word = if transcript.expand_all {
                "expanded"
            } else {
                "collapsed"
            };
            transcript.push_notice(NoticeLevel::Info, format!("Output: {word}"));
        }
        TranscriptAction::ToggleThinking => {
            transcript.thinking_hidden = !transcript.thinking_hidden;
            // `setHideThinkingBlock` drops the per-run overrides; the notice is `toggleThinkingBlockVisibility`'s.
            transcript.thinking_runs.clear();
            transcript.invalidate_layout();
            let hidden =
                transcript.thinking_hidden != store.session.meta.settings.hide_thinking_block;
            let word = if hidden { "hidden" } else { "visible" };
            transcript.push_notice(NoticeLevel::Info, format!("Thinking blocks: {word}"));
            // Saved as the setting; the `host.settings` that follows becomes the default.
            return store
                .send(super::Outgoing::SettingsSet {
                    key: "hideThinkingBlock".to_string(),
                    value: serde_json::Value::Bool(hidden),
                })
                .into_iter()
                .collect();
        }
        TranscriptAction::ToggleThinkingRun { id, run } => {
            let hidden = transcript.thinking_run_hidden(
                &id,
                run,
                store.session.meta.settings.hide_thinking_block,
            );
            transcript
                .thinking_runs
                .entry(id.clone())
                .or_default()
                .insert(run, !hidden);
            transcript.update(&id, |_| ());
        }
        TranscriptAction::ToggleCell(id) => {
            transcript.update(&id, |cell| cell.toggled = !cell.toggled);
        }
        TranscriptAction::Flash { text, ttl_ms } => {
            transcript.flash(text, Duration::from_millis(ttl_ms), now);
        }
        TranscriptAction::CopySelection(text) => {
            if let Err(error) = crate::clipboard::check_size(&text) {
                transcript.flash(error, Duration::from_millis(5_000), now);
            } else {
                transcript.pending_copy = Some(crate::store::copy_text::copied_amount(&text));
                return vec![Effect::CopyToClipboard(text)];
            }
        }
        TranscriptAction::OpenSearch => transcript.search_seq += 1,
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice(text: &str) -> CellBody {
        CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: text.to_string(),
            status: false,
        })
    }

    #[test]
    fn only_notices_of_the_status_owner_are_status_lines() {
        let mut slice = TranscriptSlice::default();
        let flag = |slice: &TranscriptSlice, id: &CellId| match &slice.cells
            [slice.index_of(id).unwrap()]
        .body
        {
            CellBody::Notice(notice) => notice.status,
            _ => panic!("not a notice"),
        };
        let status = slice.push_owned_notice(
            NoticeLevel::Info,
            "Model: x".into(),
            Some(STATUS_OWNER.into()),
            None,
        );
        assert!(flag(&slice, &status));
        let replaced = slice.push_owned_notice(
            NoticeLevel::Info,
            "Thinking: low".into(),
            Some(STATUS_OWNER.into()),
            None,
        );
        assert_eq!(replaced, status, "a status replaces the status before it");
        assert!(flag(&slice, &replaced));
        let other =
            slice.push_owned_notice(NoticeLevel::Info, "hi".into(), Some("feature".into()), None);
        assert!(!flag(&slice, &other));
        let bare = slice.push_owned_notice(NoticeLevel::Info, "hi".into(), None, None);
        assert!(!flag(&slice, &bare));
    }

    fn texts(slice: &TranscriptSlice) -> Vec<String> {
        slice
            .cells()
            .iter()
            .map(|cell| match &cell.body {
                CellBody::Notice(notice) => notice.text.clone(),
                _ => String::new(),
            })
            .collect()
    }

    #[test]
    fn orders_cells_by_wire_order_and_keeps_the_index() {
        let mut slice = TranscriptSlice::default();
        for (id, order) in [("c", 2), ("a", 0), ("b", 1)] {
            let key = slice.key_for_order(Some(order));
            slice.upsert(CellId::Tool(id.to_string()), key, notice(id));
        }
        assert_eq!(texts(&slice), vec!["a", "b", "c"]);
        for (position, cell) in slice.cells().iter().enumerate() {
            assert_eq!(slice.index_of(&cell.id), Some(position));
        }
    }

    #[test]
    fn bumps_only_the_changed_cell() {
        let mut slice = TranscriptSlice::default();
        let a = CellId::Message("a".to_string());
        let b = CellId::Message("b".to_string());
        let key = slice.key_for_order(Some(0));
        slice.upsert(a.clone(), key, notice("a"));
        let key = slice.key_for_order(Some(1));
        slice.upsert(b.clone(), key, notice("b"));
        let before_a = slice.get(&a).map(|cell| cell.rev);
        let before_b = slice.get(&b).map(|cell| cell.rev);
        slice.update(&b, |cell| cell.toggled = true);
        assert_eq!(slice.get(&a).map(|cell| cell.rev), before_a);
        assert_ne!(slice.get(&b).map(|cell| cell.rev), before_b);
    }

    #[test]
    fn a_snapshot_keeps_the_layout_of_cells_it_leaves_unchanged() {
        let mut slice = TranscriptSlice::default();
        let (a, b) = (
            CellId::Message("a".to_string()),
            CellId::Message("b".to_string()),
        );
        slice.replace_wire(vec![
            (a.clone(), Some(0), notice("a")),
            (b.clone(), Some(1), notice("b")),
        ]);
        let before = |slice: &TranscriptSlice, id: &CellId| slice.get(id).map(|cell| cell.rev);
        let (a0, b0) = (before(&slice, &a), before(&slice, &b));
        slice.replace_wire(vec![
            (a.clone(), Some(0), notice("a")),
            (b.clone(), Some(1), notice("changed")),
        ]);
        assert_eq!(
            before(&slice, &a),
            a0,
            "an unchanged cell keeps its rev, so its cached layout holds"
        );
        assert_ne!(before(&slice, &b), b0, "a changed cell lays out again");
        slice.update(&a, |cell| cell.toggled = true);
        let toggled = before(&slice, &a);
        slice.replace_wire(vec![
            (a.clone(), Some(0), notice("a")),
            (b.clone(), Some(1), notice("changed")),
        ]);
        assert_ne!(
            before(&slice, &a),
            toggled,
            "a snapshot resets a toggled cell, which lays out again"
        );
    }

    #[test]
    fn notices_follow_the_latest_item_and_survive_replacement() {
        let mut slice = TranscriptSlice::default();
        let key = slice.key_for_order(Some(5));
        slice.upsert(CellId::Message("m".to_string()), key, notice("m"));
        slice.push_notice(NoticeLevel::Warning, "local");
        let key = slice.key_for_order(Some(6));
        slice.upsert(CellId::Message("n".to_string()), key, notice("n"));
        assert_eq!(texts(&slice), vec!["m", "local", "n"]);
        slice.replace_wire(vec![(
            CellId::Message("x".to_string()),
            Some(9),
            notice("x"),
        )]);
        assert_eq!(texts(&slice), vec!["local", "x"]);
    }

    fn wake_body(id: &str, label: &str) -> CellBody {
        let activity: Activity = serde_json::from_value(serde_json::json!({
            "id": id,
            "kind": "octocode-wake",
            "at": 1.0,
            "source": "session",
            "text": label,
            "data": { "events": [{ "kind": "message", "label": label }] }
        }))
        .expect("wake activity");
        CellBody::Activity(Box::new(activity))
    }

    fn backlog_body(id: &str, text: &str) -> CellBody {
        let activity: Activity = serde_json::from_value(serde_json::json!({
            "id": id,
            "kind": "custom",
            "at": 1.0,
            "source": "session",
            "text": text,
            "data": { "customType": "octocode-backlog-line" }
        }))
        .expect("backlog activity");
        CellBody::Activity(Box::new(activity))
    }

    #[test]
    fn consecutive_wake_cells_fold_across_hidden_cells_and_break_on_visible_cells() {
        let mut slice = TranscriptSlice::default();
        let hidden: Activity = serde_json::from_value(serde_json::json!({
            "id": "h1", "kind": "model_change", "at": 1.5, "source": "session", "text": "hidden"
        }))
        .expect("hidden");
        let put = |slice: &mut TranscriptSlice, id: CellId, order: u64, body: CellBody| {
            let key = slice.key_for_order(Some(order));
            slice.upsert(id, key, body);
        };
        put(
            &mut slice,
            CellId::Activity("w1".into()),
            1,
            wake_body("w1", "a"),
        );
        let rev_after_w1 = slice.get(&CellId::Activity("w1".into())).unwrap().rev;
        put(
            &mut slice,
            CellId::Activity("h1".into()),
            2,
            CellBody::Activity(Box::new(hidden)),
        );
        put(
            &mut slice,
            CellId::Activity("w2".into()),
            3,
            wake_body("w2", "b"),
        );
        assert_ne!(
            slice.get(&CellId::Activity("w1".into())).unwrap().rev,
            rev_after_w1,
            "adding w2 must invalidate w1's cached layout"
        );
        put(&mut slice, CellId::Message("m1".into()), 4, notice("hi"));
        put(
            &mut slice,
            CellId::Activity("w3".into()),
            5,
            wake_body("w3", "c"),
        );

        let visible_ids: Vec<&CellId> = slice.visible().map(|c| &c.id).collect();
        assert_eq!(
            visible_ids,
            vec![
                &CellId::Activity("w1".into()),
                &CellId::Message("m1".into()),
                &CellId::Activity("w3".into()),
            ]
        );
        assert_eq!(slice.wake_group(&CellId::Activity("w1".into())).len(), 2);
        assert_eq!(slice.wake_group(&CellId::Activity("w2".into())).len(), 0);
        assert_eq!(slice.wake_group(&CellId::Activity("w3".into())).len(), 1);
    }

    #[test]
    fn backlog_lines_fold_when_three_or_more_distinct_texts_run_consecutively() {
        let mut slice = TranscriptSlice::default();
        let k1 = slice.key_for_order(Some(1));
        slice.upsert(
            CellId::Activity("b1".into()),
            k1,
            backlog_body("b1", "Backlog B538 claimed"),
        );
        let k2 = slice.key_for_order(Some(2));
        slice.upsert(
            CellId::Activity("b2".into()),
            k2,
            backlog_body("b2", "Backlog B536 claimed"),
        );
        // Only 2 distinct texts so far: not folded into backlog_group yet.
        assert_eq!(slice.visible().count(), 2);
        assert!(
            slice
                .backlog_group(&CellId::Activity("b1".into()))
                .is_empty()
        );

        let rev_before = slice.get(&CellId::Activity("b1".into())).unwrap().rev;
        let k3 = slice.key_for_order(Some(3));
        slice.upsert(
            CellId::Activity("b3".into()),
            k3,
            backlog_body("b3", "Backlog B537 claimed"),
        );
        // 3 distinct texts: folds into b1 and bumps b1's rev.
        assert_ne!(
            slice.get(&CellId::Activity("b1".into())).unwrap().rev,
            rev_before
        );
        let visible_ids: Vec<&CellId> = slice.visible().map(|c| &c.id).collect();
        assert_eq!(visible_ids, vec![&CellId::Activity("b1".into())]);
        assert_eq!(slice.backlog_group(&CellId::Activity("b1".into())).len(), 3);
    }

    #[test]
    fn replace_wire_and_remove_bump_coalesced_group_head_revisions() {
        let mut slice = TranscriptSlice::default();
        let w1_id = CellId::Activity("w1".into());
        let w2_id = CellId::Activity("w2".into());
        slice.replace_wire(vec![(w1_id.clone(), Some(1), wake_body("w1", "a"))]);
        let rev_after_one = slice.get(&w1_id).unwrap().rev;
        // Resync adds w2 behind unchanged w1: w1's rev must bump so its cached layout refreshes.
        slice.replace_wire(vec![
            (w1_id.clone(), Some(1), wake_body("w1", "a")),
            (w2_id.clone(), Some(2), wake_body("w2", "b")),
        ]);
        let rev_after_two = slice.get(&w1_id).unwrap().rev;
        assert_ne!(rev_after_two, rev_after_one);
        // Removing w2 bumps w1's rev again.
        slice.remove(&w2_id);
        let rev_after_remove = slice.get(&w1_id).unwrap().rev;
        assert_ne!(rev_after_remove, rev_after_two);
    }
}
