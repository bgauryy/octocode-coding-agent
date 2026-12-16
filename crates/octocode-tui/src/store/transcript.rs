//! `TranscriptSlice`: the transcript's cells (messages, tool calls, activities, errors, local notices) ordered by the
//! wire `order`, with an id -> index map and a per-cell `rev` that bumps on every change, so a layout cache keyed by
//! `(id, rev, width, flags)` recomputes only the cell that changed.
//!
//! The transcript view relies on `cells()`, `rev`, `SortKey`, `expand_all`, `layout_epoch` and `cleared_through`.

use std::cell::RefCell;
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

/// What a run is doing, which picks its spinner family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    /// Nothing came back yet.
    FirstToken,
    /// The reply has content.
    Streaming,
    /// A tool call runs.
    Tools,
}

/// Whether `tool` reads without changing anything: its display kind is read, search or fetch.
pub fn is_read_only(tool: &Tool) -> bool {
    use crate::protocol::display::ToolKind;
    tool.data
        .display
        .as_ref()
        .and_then(|display| display.kind.as_ref())
        .is_some_and(ToolKind::is_read_only)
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

    /// Whether the cell is a system row, the kind that stacks without blank rows between: a notice, or an activity row
    /// that is a line of text.
    pub fn is_system_row(&self) -> bool {
        match &self.body {
            CellBody::Notice(_) => true,
            CellBody::Activity(activity) => activity.is_system_line(),
            _ => false,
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

    /// Whether the cell is a drawn read-only tool call, which may fold into a batch (`tool_batch`). Membership follows
    /// the kind alone, so a call that fails or is still queued keeps its place and the group does not split.
    fn batch_member(&self) -> bool {
        self.is_visible() && self.tool().is_some_and(is_read_only)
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

/// How one thinking run shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinkingView {
    /// One header row.
    Hidden,
    /// The header and the whole text.
    Full,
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

/// Id -> position of each cell. Entries below `dirty_from` are exact; those at or above it are rebuilt on the next
/// lookup, so a burst of mid-list inserts and removes pays for one pass, not one per change.
#[derive(Debug, Clone, Default)]
struct CellIndex {
    map: HashMap<CellId, usize>,
    dirty_from: Option<usize>,
}

impl CellIndex {
    fn invalidate_from(&mut self, from: usize) {
        self.dirty_from = Some(self.dirty_from.map_or(from, |dirty| dirty.min(from)));
    }

    fn refresh(&mut self, cells: &[Cell]) {
        if let Some(from) = self.dirty_from.take() {
            for (offset, cell) in cells.iter().enumerate().skip(from) {
                self.map.insert(cell.id.clone(), offset);
            }
        }
    }
}

/// How long a cell added live takes to fade in: dim for the first half, then full strength.
pub const FADE_IN: Duration = Duration::from_millis(240);

/// The transcript slice.
#[derive(Debug, Clone, Default)]
pub struct TranscriptSlice {
    cells: Vec<Cell>,
    /// When each cell added live (not loaded from a snapshot) first appeared, for the fade-in; entries older than
    /// `FADE_IN` are dropped on the next insert, so the map stays as small as the cells of the last quarter second.
    born: HashMap<CellId, Instant>,
    /// When the newest recorded `bashExecution` card was recorded, kept as cells change so a shell update does not scan
    /// every cell (`last_shell_card`).
    last_shell_card_at: Option<f64>,
    index: RefCell<CellIndex>,
    next_rev: u64,
    /// Bumps when the visible list or the gaps between cells can differ: an insert, remove, reorder, clear, replace, a
    /// change of what a cell draws as (shown, notice, repeat or group member) or its expansion. A streamed delta leaves
    /// it alone, so a view's layout memo survives it.
    structural_rev: u64,
    /// Indices of the cells whose content changed since `structural_rev` last moved, oldest first.
    content_log: Vec<usize>,
    /// How many content changes were ever logged (the log is cleared by a structural change; this never goes back).
    content_seq: u64,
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
    /// The segment cell ids of each reply that is split around its tool calls (`segments`), by reply id.
    segment_cells: HashMap<String, Vec<CellId>>,
    /// The `before` cursor for the next `history` request.
    pub history_before: Option<String>,
    /// Paging state of the history requests (cursors, in-flight flag, full-text assets asked for).
    pub history: super::history::HistoryState,
    /// Transient messages, oldest first (the view draws the live ones).
    pub flashes: Vec<Flash>,
    /// Bumps to ask the view to open the search box.
    pub search_seq: u64,
    /// Feedback modes queued in FIFO order for in-flight copies (`Copier` reports completions in order).
    pub pending_copies: std::collections::VecDeque<PendingCopy>,
    /// The terminal-selection hint was shown once.
    pub copy_hint_shown: bool,
}

/// Feedback mode queued for an in-flight clipboard copy so concurrent copies never race.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingCopy {
    /// Transient flash (`Copied {amount}`).
    Flash(String),
    /// Info notice with custom message (e.g. `/copy`).
    Notice(String),
    /// Generic notice (`Copied to the clipboard`).
    Default,
}

/// The number of changes a view may lag before it has to rebuild.
const MAX_CONTENT_LOG: usize = 256;
/// Bounds in-flight copy feedback items if clipboard completion is stalled or dropped.
const MAX_PENDING_COPIES: usize = 32;

/// What decides a cell's place in the visible list and the gaps around it; content that leaves it alone changes only
/// the cell's own height.
#[derive(Debug, PartialEq)]
struct Shape {
    visible: bool,
    notice: bool,
    toggled: bool,
    repeat: Option<(String, String)>,
    group: Option<String>,
    batch: bool,
}

impl Shape {
    fn of(cell: &Cell) -> Self {
        Self {
            visible: cell.is_visible(),
            notice: cell.is_system_row(),
            toggled: cell.toggled,
            repeat: cell
                .repeat_key()
                .map(|(kind, text)| (kind.to_owned(), text.to_owned())),
            group: cell.group_member(),
            batch: cell.batch_member(),
        }
    }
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

    /// Cells that draw something. A system row that repeats the one drawn just before it (hidden cells between them
    /// do not count) is folded into that row, which shows the count (`repeat_count`).
    pub fn visible(&self) -> impl Iterator<Item = &Cell> {
        self.visible_indices().map(|index| &self.cells[index])
    }

    /// `visible`, as indices into `cells()`.
    pub fn visible_indices(&self) -> impl Iterator<Item = usize> {
        let mut previous: Option<(&str, &str)> = None;
        let mut in_group = false;
        let mut in_batch = false;
        self.cells
            .iter()
            .enumerate()
            .filter_map(move |(index, cell)| {
                if !cell.is_visible() {
                    return None;
                }
                let key = cell.repeat_key();
                let repeat = key.is_some() && key == previous;
                previous = key;
                // A host notice right after another folds into that group's first row (`notice_group`).
                let member = cell.group_member().is_some();
                let folded = member && in_group;
                in_group = member;
                // A read-only tool call right after another folds into that batch's first row (`tool_batch`).
                let batch = cell.batch_member();
                let absorbed = batch && in_batch;
                in_batch = batch;
                (!repeat && !folded && !absorbed).then_some(index)
            })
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

    /// The read-only tool calls the row `id` stands for when it opens a run of two or more, in order; empty when `id`
    /// is not the head of such a run.
    pub fn tool_batch(&self, id: &CellId) -> Vec<&Cell> {
        let Some(index) = self.index_of(id) else {
            return Vec::new();
        };
        if !self.cells[index].batch_member() {
            return Vec::new();
        }
        let before = self.cells[..index]
            .iter()
            .rev()
            .find(|cell| cell.is_visible())
            .is_some_and(Cell::batch_member);
        if before {
            return Vec::new();
        }
        let run: Vec<&Cell> = self.cells[index..]
            .iter()
            .filter(|cell| cell.is_visible())
            .take_while(|cell| cell.batch_member())
            .collect();
        if run.len() < 2 { Vec::new() } else { run }
    }

    /// Whether the run of read-only calls that starts at the row `id` may still change: a member runs, or the run ends
    /// the transcript while the reply is `streaming` (its next call may join). `false` when `id` heads no such run.
    pub fn tool_batch_open(&self, id: &CellId, streaming: bool) -> bool {
        let Some(index) = self.index_of(id) else {
            return false;
        };
        if !self.cells[index].batch_member() {
            return false;
        }
        let mut run = self.cells[index..].iter().filter(|cell| cell.is_visible());
        let mut last_is_member = true;
        for cell in run.by_ref() {
            if !cell.batch_member() {
                last_is_member = false;
                break;
            }
            if cell
                .tool()
                .is_some_and(|tool| tool.status == crate::protocol::ToolStatus::Running)
            {
                return true;
            }
        }
        last_is_member && streaming
    }

    /// Marks the first row of the batch that holds `index` as changed: its group row draws every member.
    fn touch_batch_head(&mut self, index: usize) {
        if !self.cells.get(index).is_some_and(Cell::batch_member) {
            return;
        }
        let head = self.cells[..=index]
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, cell)| cell.is_visible())
            .take_while(|(_, cell)| cell.batch_member())
            .last()
            .map(|(at, _)| at);
        if let Some(head) = head.filter(|head| *head != index) {
            let rev = self.bump();
            self.cells[head].rev = rev;
            self.log_content(head);
        }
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
            self.log_content(head);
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
            self.log_content(head);
        }
    }

    pub fn index_of(&self, id: &CellId) -> Option<usize> {
        let mut index = self.index.borrow_mut();
        index.refresh(&self.cells);
        index.map.get(id).copied()
    }

    pub fn get(&self, id: &CellId) -> Option<&Cell> {
        self.index_of(id).and_then(|index| self.cells.get(index))
    }

    /// Changes whenever a cell is added, changed or removed: the newest revision handed out and the cell count.
    pub fn stamp(&self) -> (u64, usize) {
        (self.next_rev, self.cells.len())
    }

    /// Changes only when the shape of the transcript does (see `structural_rev`), with the cell count.
    pub fn structure(&self) -> (u64, usize) {
        (self.structural_rev, self.cells.len())
    }

    /// The sequence number of the newest logged content change.
    pub fn content_seq(&self) -> u64 {
        self.content_seq
    }

    /// The content changes logged after `since` (a previous `content_seq`): the new sequence number and the indices of
    /// the cells changed, oldest first. `None` when the log no longer reaches back to `since` (a structural change
    /// cleared it or this view fell behind): the caller rebuilds.
    pub fn content_changes(&self, since: u64) -> Option<(u64, &[usize])> {
        let missed = usize::try_from(self.content_seq.checked_sub(since)?).ok()?;
        if missed > MAX_CONTENT_LOG {
            return None;
        }
        let from = self.content_log.len().checked_sub(missed)?;
        Some((self.content_seq, &self.content_log[from..]))
    }

    /// The shape of the transcript changed: views must rebuild what they derived from the cell list.
    fn restructure(&mut self) {
        self.structural_rev += 1;
        self.content_log.clear();
    }

    /// Cell `index` changed content only (its height may move, its place and gaps do not).
    fn log_content(&mut self, index: usize) {
        // Keep a contiguous sliding window. Compact in batches without invalidating live views.
        if self.content_log.len() == MAX_CONTENT_LOG * 2 {
            self.content_log.drain(..MAX_CONTENT_LOG);
        }
        self.content_log.push(index);
        self.content_seq += 1;
    }

    /// Records that cell `index` changed from `before`: structural when what it draws as moved.
    fn settle(&mut self, index: usize, before: &Shape) {
        match self.cells.get(index) {
            Some(cell) if Shape::of(cell) == *before => {
                self.note_shell_card(index);
                self.log_content(index);
                self.touch_batch_head(index);
            }
            _ => {
                self.note_shell_card(index);
                self.restructure();
            }
        }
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
        let before = Shape::of(cell);
        let result = change(cell);
        cell.rev = rev;
        self.settle(index, &before);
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
        let before = Shape::of(cell);
        let CellBody::Message(message) = &mut cell.body else {
            return None;
        };
        if let Err(error) = change(message) {
            return Some(Err(error));
        }
        self.thinking_spans.observe_message(message, now);
        self.next_rev += 1;
        cell.rev = self.next_rev;
        self.settle(index, &before);
        if let CellId::Message(message_id) = id {
            self.sync_segments(message_id);
        }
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
        self.last_shell_card_at
    }

    /// When `cell` is a recorded `bashExecution` card, its time.
    fn shell_card_time(cell: &Cell) -> Option<f64> {
        if !matches!(cell.id, CellId::Message(_)) {
            return None;
        }
        let message = cell.message()?;
        (message.role == "bashExecution" && message.complete)
            .then_some(message.timestamp)
            .flatten()
    }

    /// Folds the cell at `index` into `last_shell_card_at`.
    fn note_shell_card(&mut self, index: usize) {
        if let Some(at) = self.cells.get(index).and_then(Self::shell_card_time) {
            self.last_shell_card_at = Some(self.last_shell_card_at.map_or(at, |last| last.max(at)));
        }
    }

    /// Reads `last_shell_card_at` again from every cell, after cells left.
    fn rescan_shell_cards(&mut self) {
        self.last_shell_card_at = self
            .cells
            .iter()
            .filter_map(Self::shell_card_time)
            .reduce(f64::max);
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

    /// Inserts or replaces a cell. A replaced cell keeps its key unless `key` differs; its `rev` bumps. A reply or a
    /// tool call also brings its reply's segments up to date.
    pub fn upsert(&mut self, id: CellId, key: SortKey, body: CellBody) {
        let reply = Self::reply_of(&body);
        self.upsert_cell(id, key, body);
        if let Some(reply) = reply {
            self.sync_segments(&reply);
        }
    }

    /// The reply whose segments a cell with `body` changes.
    fn reply_of(body: &CellBody) -> Option<String> {
        match body {
            CellBody::Message(message) if super::segments::segment_call(&message.id).is_none() => {
                Some(message.id.clone())
            }
            CellBody::Tool(tool) => tool.data.message_id.clone(),
            _ => None,
        }
    }

    /// Makes the segment cells of reply `message_id` match its blocks, each placed after the row of the call it
    /// follows (or after the reply while that call has no row yet).
    fn sync_segments(&mut self, message_id: &str) {
        let reply = CellId::Message(message_id.to_string());
        let (base, wanted) = match self.get(&reply) {
            Some(cell) => (
                cell.key,
                cell.message()
                    .map(super::segments::split)
                    .unwrap_or_default(),
            ),
            None => (SortKey::default(), Vec::new()),
        };
        let mut kept = Vec::with_capacity(wanted.len());
        for (call, segment) in wanted {
            let id = CellId::Message(segment.id.clone());
            let order = self
                .get(&CellId::Tool(call))
                .map_or(base.order, |tool| tool.key.order);
            let key = SortKey {
                order,
                sub: u64::MAX / 2,
            };
            let body = CellBody::Message(Box::new(segment));
            let unchanged = self
                .get(&id)
                .is_some_and(|cell| cell.key == key && cell.body == body);
            if !unchanged {
                self.upsert_cell(id.clone(), key, body);
            }
            kept.push(id);
        }
        let stale = self.segment_cells.remove(message_id).unwrap_or_default();
        for id in stale {
            if !kept.contains(&id) {
                self.remove(&id);
            }
        }
        if !kept.is_empty() {
            self.segment_cells.insert(message_id.to_string(), kept);
        }
    }

    fn upsert_cell(&mut self, id: CellId, key: SortKey, body: CellBody) {
        let rev = self.bump();
        if let Some(index) = self.index_of(&id) {
            let same_key = self.cells.get(index).is_some_and(|cell| cell.key == key);
            if same_key {
                let before = self.cells.get(index).map(Shape::of);
                if let Some(cell) = self.cells.get_mut(index) {
                    cell.body = body;
                    cell.rev = rev;
                }
                if let Some(before) = before {
                    self.settle(index, &before);
                }
                self.touch_run_head(index);
                self.touch_notice_head(index);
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
        let reply = Self::reply_of(&body);
        self.place_leading(id, key, body);
        if let Some(reply) = reply {
            self.sync_segments(&reply);
        }
    }

    fn place_leading(&mut self, id: CellId, key: SortKey, body: CellBody) {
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
        self.note_shell_card(position);
    }

    fn insert(&mut self, cell: Cell) {
        let now = Instant::now();
        self.born
            .retain(|_, born| now.saturating_duration_since(*born) < FADE_IN);
        self.born.insert(cell.id.clone(), now);
        let position = self
            .cells
            .partition_point(|existing| existing.key <= cell.key);
        self.cells.insert(position, cell);
        self.reindex_from(position);
        self.note_shell_card(position);
        self.touch_run_head(position);
        self.touch_notice_head(position);
        self.touch_batch_head(position);
    }

    /// When `id` was added live, while that is still within the fade-in; `None` for a loaded or settled cell.
    pub fn born(&self, id: &CellId) -> Option<Instant> {
        self.born.get(id).copied()
    }

    /// Ends every fade-in at once: a fixture that is not about the fade starts settled.
    #[cfg(test)]
    pub fn settle_fades(&mut self) {
        self.born.clear();
    }

    /// Sets when `id` appeared (tests age a cell without sleeping).
    #[cfg(test)]
    pub fn set_born(&mut self, id: &CellId, at: Instant) {
        self.born.insert(id.clone(), at);
    }

    fn reindex_from(&mut self, from: usize) {
        self.restructure();
        self.index.get_mut().invalidate_from(from);
    }

    /// Removes a cell.
    pub fn remove(&mut self, id: &CellId) -> Option<Cell> {
        let index = self.index_of(id)?;
        self.index.get_mut().map.remove(id);
        let cell = self.cells.remove(index);
        self.reindex_from(index);
        if Self::shell_card_time(&cell).is_some() {
            self.rescan_shell_cards();
        }
        Some(cell)
    }

    /// Drops the cells this client added (notices, reports) and the thinking timings: the session they belonged to
    /// was replaced.
    pub fn clear_locals(&mut self) {
        self.cells
            .retain(|cell| !matches!(cell.id, CellId::Local(_)));
        self.index.get_mut().map.clear();
        self.reindex_from(0);
        self.rescan_shell_cards();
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
        self.born.clear();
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
        self.born.clear();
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
        self.index.get_mut().map.clear();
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
        self.cells.extend(locals);
        self.cells.sort_by_key(|cell| cell.key);
        self.reindex_from(0);
        self.rescan_shell_cards();
        self.segment_cells.clear();
        let replies: Vec<String> = self
            .cells
            .iter()
            .filter_map(|cell| cell.message())
            .filter(|message| super::segments::segment_call(&message.id).is_none())
            .map(|message| message.id.clone())
            .collect();
        for reply in replies {
            self.sync_segments(&reply);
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
            .filter(|cell| self.index_of(cell).is_some())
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

    /// What a run is doing right now, read from the newest cell: a running tool call, a reply that already has
    /// content, or nothing yet (waiting for the first token).
    pub fn stage(&self) -> Stage {
        let Some(cell) = self.cells.last() else {
            return Stage::FirstToken;
        };
        if let Some(tool) = cell.tool()
            && tool.status == crate::protocol::ToolStatus::Running
        {
            return Stage::Tools;
        }
        let replying = self.streaming_reply().is_some_and(|cell| {
            cell.message()
                .and_then(|message| message.content.as_ref())
                .is_some_and(|content| !content.is_empty())
        });
        if replying {
            Stage::Streaming
        } else {
            Stage::FirstToken
        }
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

    /// Inserts a new row (a feature's entry, a live notice) above the work in progress, so that work stays whole
    /// (`addAboveStreaming`): above the reply that streams now, else, while the `run_active`, above the calls the run
    /// has made at the end of the list (a Read & Search group is not split); after the last cell otherwise. A row
    /// already shown is replaced where it is.
    pub fn upsert_above_live(&mut self, id: CellId, body: CellBody, run_active: bool) {
        if let Some(cell) = self.get(&id) {
            let key = cell.key;
            self.upsert(id, key, body);
            return;
        }
        let anchor = self.streaming_reply().map_or_else(
            || {
                let trailing = self
                    .cells
                    .iter()
                    .rev()
                    .take_while(|cell| matches!(cell.body, CellBody::Tool(_)))
                    .count();
                (run_active && trailing > 0).then(|| self.cells.len() - trailing)
            },
            |cell| self.index_of(&cell.id),
        );
        let Some(position) = anchor else {
            let key = self.key_after_last();
            self.upsert(id, key, body);
            return;
        };
        let anchor_key = self.cells[position].key;
        // Its own key, just before the anchor's: after everything older, so a sort by key keeps it above the work, and
        // in arrival order among its peers. (The first item of a session is never work, so an older order exists.)
        self.next_sub += 1;
        let key = match anchor_key.order.checked_sub(1) {
            Some(order) => SortKey {
                order,
                sub: u64::MAX - (1 << 40) + self.next_sub,
            },
            None => anchor_key,
        };
        let rev = self.bump();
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
                .map(|message| {
                    (
                        cell.id.clone(),
                        super::segments::base_id(&message.id).to_string(),
                    )
                })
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

    /// How thinking run `run` of message `id` shows: the run's own click choice (`Hidden` or `Full`), else the global
    /// state. Hidden by the host's `hideThinkingBlock` as Ctrl+T flipped it; shown in full when Ctrl+T flipped a
    /// hiding setting; otherwise automatic: every run, streaming or finished, folds to its
    /// one-line header.
    pub fn thinking_run_view(&self, id: &CellId, run: usize, host_hidden: bool) -> ThinkingView {
        if let Some(hidden) = self.thinking_run_explicit(id, run) {
            return if hidden {
                ThinkingView::Hidden
            } else {
                ThinkingView::Full
            };
        }
        if host_hidden != self.thinking_hidden {
            ThinkingView::Hidden
        } else if self.thinking_hidden {
            ThinkingView::Full
        } else {
            ThinkingView::Hidden
        }
    }

    /// The run's own click choice, `true` when it chose to hide.
    pub fn thinking_run_explicit(&self, id: &CellId, run: usize) -> Option<bool> {
        self.thinking_runs.get(id)?.get(&run).copied()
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

    /// Pops the oldest in-flight copy feedback. Handles `PendingCopy::Flash` directly and returns `Ok(true)`; returns
    /// `Ok(false)` with an optional custom notice text when the caller should emit a transcript notice instead.
    pub fn finish_copy(
        &mut self,
        result: &Result<(), String>,
        now: Instant,
        hint: Option<String>,
    ) -> (bool, Option<String>) {
        match self.pending_copies.pop_front() {
            Some(PendingCopy::Flash(amount)) => {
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
                (true, None)
            }
            Some(PendingCopy::Notice(status)) => (false, Some(status)),
            Some(PendingCopy::Default) | None => (false, None),
        }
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
            let view = transcript.thinking_run_view(
                &id,
                run,
                store.session.meta.settings.hide_thinking_block,
            );
            transcript
                .thinking_runs
                .entry(id.clone())
                .or_default()
                .insert(run, view != ThinkingView::Hidden);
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
                if transcript.pending_copies.len() >= MAX_PENDING_COPIES {
                    transcript.pending_copies.pop_front();
                }
                transcript.pending_copies.push_back(PendingCopy::Flash(
                    crate::store::copy_text::copied_amount(&text),
                ));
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
    fn lookups_stay_exact_after_a_burst_of_mid_list_inserts_and_removes() {
        let mut slice = TranscriptSlice::default();
        for order in (0..40).step_by(2) {
            let key = slice.key_for_order(Some(order));
            slice.upsert(CellId::Tool(format!("c{order}")), key, notice("x"));
        }
        let before = slice.structural_rev;
        for order in [7, 3, 21, 15] {
            let key = slice.key_for_order(Some(order));
            slice.upsert(CellId::Tool(format!("c{order}")), key, notice("y"));
        }
        for order in [10, 0, 38] {
            assert!(slice.remove(&CellId::Tool(format!("c{order}"))).is_some());
        }
        assert!(slice.remove(&CellId::Tool("c10".into())).is_none());
        assert!(slice.structural_rev > before);
        assert_eq!(slice.index_of(&CellId::Tool("c10".into())), None);
        assert_eq!(slice.cells().len(), 20 + 4 - 3);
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

    fn reply(id: &str, text: &str) -> CellBody {
        CellBody::Message(Box::new(
            serde_json::from_value(serde_json::json!({
                "id": id, "role": "assistant", "text": text, "complete": false
            }))
            .expect("a message"),
        ))
    }

    fn two_replies() -> (TranscriptSlice, CellId, CellId) {
        let mut slice = TranscriptSlice::default();
        let (a, b) = (CellId::Message("a".into()), CellId::Message("b".into()));
        for (id, order) in [(&a, 0), (&b, 1)] {
            let key = slice.key_for_order(Some(order));
            slice.upsert(id.clone(), key, reply(&id_text(id), "hello"));
        }
        (slice, a, b)
    }

    fn id_text(id: &CellId) -> String {
        match id {
            CellId::Message(id) => id.clone(),
            _ => unreachable!(),
        }
    }

    #[test]
    fn a_streamed_delta_bumps_the_cell_but_not_the_structure() {
        let (mut slice, a, b) = two_replies();
        let (structure, rev, seq) = (
            slice.structure(),
            slice.get(&b).unwrap().rev,
            slice.content_seq(),
        );
        slice.update_message(&b, Instant::now(), |message| {
            message.text.push_str(" world");
            Ok::<(), ()>(())
        });
        assert_eq!(slice.structure(), structure, "a delta keeps the memo key");
        assert_ne!(slice.get(&b).unwrap().rev, rev, "the cell's own rev moved");
        assert_ne!(slice.stamp().0, 0);
        let (now, changed) = slice.content_changes(seq).expect("the log reaches back");
        assert_eq!(
            (now, changed),
            (seq + 1, &[slice.index_of(&b).unwrap()][..])
        );
        assert_eq!(slice.content_changes(now).unwrap().1, &[] as &[usize]);
        assert!(slice.get(&a).unwrap().rev < slice.get(&b).unwrap().rev);
    }

    #[test]
    fn inserts_removes_toggles_and_visibility_are_structural() {
        let (mut slice, a, b) = two_replies();
        let mut last = slice.structure();
        let mut moved = |slice: &TranscriptSlice, what: &str| {
            let now = slice.structure();
            assert_ne!(now.0, last.0, "{what} is structural");
            last = now;
        };
        slice.update(&a, |cell| cell.toggled = true);
        moved(&slice, "expanding a cell");
        slice.update_message(&b, Instant::now(), |message| {
            message.display = Some(false);
            Ok::<(), ()>(())
        });
        moved(&slice, "hiding a cell");
        assert_eq!(slice.visible_indices().collect::<Vec<_>>(), vec![0]);
        let key = slice.key_for_order(Some(2));
        slice.upsert(CellId::Message("c".into()), key, reply("c", "new"));
        moved(&slice, "an insert");
        slice.upsert(CellId::Message("c".into()), key, notice("now a notice"));
        moved(&slice, "a cell that draws as another kind");
        slice.remove(&b);
        moved(&slice, "a remove");
        slice.replace_wire(vec![(a.clone(), Some(0), reply("a", "x"))]);
        moved(&slice, "a replace");
        slice.clear_locals();
        moved(&slice, "a clear");
    }

    #[test]
    fn a_replaced_body_of_the_same_kind_keeps_the_structure_and_logs_the_cell() {
        let (mut slice, _, b) = two_replies();
        let structure = slice.structure();
        let seq = slice.content_seq();
        let key = slice.get(&b).unwrap().key;
        slice.upsert(b.clone(), key, reply("b", "longer text now"));
        assert_eq!(slice.structure(), structure);
        assert_eq!(slice.content_changes(seq).unwrap().1, &[1]);
    }

    #[test]
    fn fresh_views_keep_the_last_full_window_across_log_compaction() {
        let (mut slice, a, b) = two_replies();
        let structure = slice.structure();
        for _ in 0..2 * MAX_CONTENT_LOG {
            slice.update(&a, |_| ());
        }
        slice.update(&b, |_| ());
        let since = slice.content_seq() - MAX_CONTENT_LOG as u64;
        let (_, changed) = slice.content_changes(since).unwrap();
        assert_eq!(changed.len(), MAX_CONTENT_LOG);
        assert_eq!(changed.last(), Some(&1));
        assert!(
            changed[..MAX_CONTENT_LOG - 1]
                .iter()
                .all(|&index| index == 0)
        );
        assert!(slice.content_changes(since - 1).is_none());
        assert_eq!(slice.structure(), structure);
    }

    #[test]
    fn a_log_that_no_longer_reaches_back_asks_for_a_rebuild() {
        let (mut slice, _, b) = two_replies();
        let seq = slice.content_seq();
        for _ in 0..=MAX_CONTENT_LOG {
            slice.update(&b, |_| ());
        }
        assert!(
            slice.content_changes(seq).is_none(),
            "a long run of deltas falls back to one rebuild"
        );
    }
}
