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

/// The asset a content block draws from: a preview's full text, an image or a medium.
fn content_asset(block: &crate::protocol::ContentBlock) -> Option<&crate::protocol::Asset> {
    use crate::protocol::ContentBlock as Block;
    match block {
        Block::Text(block) => block.full.as_ref(),
        Block::Thinking(block) if block.redacted != Some(true) => block.full.as_ref(),
        Block::Image(block) => Some(&block.asset),
        Block::Media(block) => block.asset.as_ref(),
        Block::Resource(block) => block.full.as_ref(),
        Block::Unsupported(block) => block.full.as_ref(),
        _ => None,
    }
}

/// The asset a tool display block draws from.
fn display_asset(
    block: &crate::protocol::display::DisplayBlock,
) -> Option<&crate::protocol::Asset> {
    use crate::protocol::display::DisplayBlock as Block;
    match block {
        Block::Text(block) => block.full.as_ref(),
        Block::Output(block) => block.full.as_ref(),
        Block::Markdown(block) => block.full.as_ref(),
        _ => None,
    }
}

/// Whether a cell's layout reads asset `id` from `TranscriptSlice::assets`.
fn uses_asset(body: &CellBody, id: &str) -> bool {
    let is = |asset: Option<&crate::protocol::Asset>| asset.is_some_and(|asset| asset.id == id);
    let in_content = |content: &Option<Vec<crate::protocol::ContentBlock>>| {
        content
            .iter()
            .flatten()
            .any(|block| is(content_asset(block)))
    };
    match body {
        CellBody::Message(message) => is(message.full.as_ref()) || in_content(&message.content),
        CellBody::Tool(tool) => {
            is(tool.data.full.as_ref())
                || in_content(&tool.data.content)
                || tool.data.display.as_ref().is_some_and(|display| {
                    display
                        .preface
                        .iter()
                        .chain(&display.blocks)
                        .any(|block| is(display_asset(block)))
                })
        }
        CellBody::Activity(activity) => {
            is(activity.full.as_ref()) || is(activity.full_text.as_ref())
        }
        CellBody::Error(_) | CellBody::Notice(_) | CellBody::Report(_) => false,
    }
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
    /// Pages settled head cells past `MAX_LIVE_CELLS` into `HistoryState` (emitted only when following with no active
    /// selection or open search).
    PruneLiveWindow,
}

/// How one thinking run shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinkingView {
    /// Last three wrapped lines of an active run.
    Preview,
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
    /// Indices of the cells whose content changed since `structural_rev` last moved, oldest first. Repeated changes to
    /// one cell in a row share one entry (a stream hits the same cell delta after delta).
    content_log: Vec<usize>,
    /// The `content_seq` of each `content_log` entry's latest change, ascending.
    content_log_seq: Vec<u64>,
    /// Changes up to this sequence number are no longer in the log (cleared or compacted away).
    content_floor: u64,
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
    /// Thinking runs the user showed (`false`) or hid (`true`) with a click, by message and first visible block
    /// (`thinkingVisibilityOverrides`): a run's own choice wins over `hideThinkingBlock`; Ctrl+T clears them.
    thinking_runs: HashMap<CellId, HashMap<String, bool>>,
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
    /// Shared `ContentBlock` range views for segment cells (avoids cloning `Message` / settled blocks on deltas).
    segment_views: HashMap<CellId, super::segments::SegmentView>,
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
/// Maximum live cells kept in memory while following the tail; older settled head cells page into `HistoryState`.
pub const MAX_LIVE_CELLS: usize = 2_000;
/// Maximum evicted asset ids retained in `HistoryState.evicted`.
const MAX_EVICTED_ASSETS: usize = 4_096;

/// Which lines outlived what they speak of, walking the drawn cells in order. The host keeps a session's activities when a
/// compaction (or a window onto a long session) drops the messages around them, so without this they pile up at the top.
struct Endings {
    /// Something a job's line can end was drawn since the last such line.
    since: bool,
    /// The messages these first cells belong to are not here: a compaction summary replaced them, or they are not loaded.
    detached: bool,
}

impl Endings {
    fn of(cells: &[Cell], more_messages: bool) -> Self {
        let first = cells.iter().find_map(Cell::message);
        Self {
            since: false,
            detached: more_messages
                || first.is_some_and(|message| message.role == "compactionSummary"),
        }
    }

    /// Whether the drawn `cell` is such a line. A job that drew nothing adds its line only to report a failure, a cancel
    /// or open items, and not for messages that are not here. Of the host's other lines about those, a failure and a
    /// notice stay.
    fn orphans(&mut self, cell: &Cell) -> bool {
        match &cell.body {
            CellBody::Activity(activity) if activity.is_job_end() => {
                !std::mem::take(&mut self.since) && (self.detached || activity.is_plain_job_end())
            }
            CellBody::Activity(activity) => {
                self.detached
                    && activity.source == crate::protocol::ActivitySource::Session
                    && activity.outcome.as_deref() != Some("failed")
                    && activity.custom_type() != Some("octocode-notice-line")
            }
            CellBody::Message(message) => {
                self.detached = false;
                self.since |= !message.is_blank();
                false
            }
            CellBody::Tool(_) | CellBody::Error(_) => {
                self.detached = false;
                self.since = true;
                false
            }
            _ => false,
        }
    }
}

/// What decides a cell's place in the visible list and the gaps around it; content that leaves it alone changes only
/// the cell's own height.
#[derive(Debug, PartialEq)]
struct Shape {
    visible: bool,
    /// What `Endings` reads: a reply without text yet, or a job's line that reports a plain success.
    silent: bool,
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
            silent: match &cell.body {
                CellBody::Message(message) => message.is_blank(),
                CellBody::Activity(activity) => activity.is_plain_job_end(),
                _ => false,
            },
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
    /// do not count) is folded into that row, which shows the count (`repeat_count`). A line that outlived what it
    /// speaks of is left out (`Endings`).
    pub fn visible(&self) -> impl Iterator<Item = &Cell> {
        self.visible_indices().map(|index| &self.cells[index])
    }

    /// `visible`, as indices into `cells()`.
    pub fn visible_indices(&self) -> impl Iterator<Item = usize> {
        let mut previous: Option<(&str, &str)> = None;
        let mut in_group = false;
        let mut in_batch = false;
        let mut endings = Endings::of(&self.cells, self.history.more_messages);
        self.cells
            .iter()
            .enumerate()
            .filter_map(move |(index, cell)| {
                if !cell.is_visible() {
                    return None;
                }
                let orphan = endings.orphans(cell);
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
                (!orphan && !repeat && !folded && !absorbed).then_some(index)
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

    /// Shared `ContentBlock` slice view for a split assistant reply segment cell.
    pub fn segment_view(&self, id: &CellId) -> Option<&super::segments::SegmentView> {
        self.segment_views.get(id)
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
        if since > self.content_seq || since < self.content_floor {
            return None;
        }
        let from = self.content_log_seq.partition_point(|&seq| seq <= since);
        let changed = &self.content_log[from..];
        if changed.len() > MAX_CONTENT_LOG {
            return None;
        }
        Some((self.content_seq, changed))
    }

    /// The shape of the transcript changed: views must rebuild what they derived from the cell list.
    /// Whether older messages exist that are not loaded; it decides which lines are drawn above the first one.
    pub fn set_more_messages(&mut self, more: bool) {
        if self.history.more_messages != more {
            self.history.more_messages = more;
            self.restructure();
        }
    }

    fn restructure(&mut self) {
        self.structural_rev += 1;
        self.content_log.clear();
        self.content_log_seq.clear();
        self.content_floor = self.content_seq;
    }

    /// Cell `index` changed content only (its height may move, its place and gaps do not).
    fn log_content(&mut self, index: usize) {
        self.content_seq += 1;
        if self.content_log.last() == Some(&index)
            && let Some(last) = self.content_log_seq.last_mut()
        {
            *last = self.content_seq;
            return;
        }
        // Keep a contiguous sliding window. Compact in batches without invalidating live views.
        if self.content_log.len() == MAX_CONTENT_LOG * 2 {
            self.content_log.drain(..MAX_CONTENT_LOG);
            let mut dropped = self.content_log_seq.drain(..MAX_CONTENT_LOG);
            self.content_floor = dropped.next_back().unwrap_or(self.content_floor);
        }
        self.content_log.push(index);
        self.content_log_seq.push(self.content_seq);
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
    ///
    /// When a split assistant reply's delta only touches blocks after its first tool call, `parent.rev` and
    /// `content_log` are left untouched so the off-screen parent cell does not rebuild; only the active tail segment
    /// bumps its `rev` and logs a content change.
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
        let head_before = super::segments::head_len(message);
        let head_sig_before = head_before.and_then(|head| {
            let content = message.content.as_ref()?;
            let slice = content.get(..head)?;
            let sig: Vec<usize> = slice.iter().map(|b| b.plain_text().len()).collect();
            Some((message.full.is_some(), sig))
        });
        if let Err(error) = change(message) {
            return Some(Err(error));
        }
        self.thinking_spans.observe_message(message, now);
        let head_after = super::segments::head_len(message);
        let parent_head_unchanged = head_before.is_some()
            && head_before == head_after
            && head_sig_before
                .as_ref()
                .is_some_and(|(full_before, sig_before)| {
                    let Some(head) = head_after else {
                        return false;
                    };
                    let Some(slice) = message.content.as_ref().and_then(|c| c.get(..head)) else {
                        return false;
                    };
                    message.full.is_some() == *full_before
                        && slice.len() == sig_before.len()
                        && slice
                            .iter()
                            .zip(sig_before.iter())
                            .all(|(b, len)| b.plain_text().len() == *len)
                })
            && Shape::of(cell) == before;
        if !parent_head_unchanged {
            self.next_rev += 1;
            cell.rev = self.next_rev;
            self.settle(index, &before);
        }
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

    /// A run can end before the final assistant frame arrives. Only mutate base
    /// replies: update_message refreshes their derived segment cells as well.
    pub fn settle_incomplete_messages(
        &mut self,
        now: Instant,
        aborted: bool,
        outcome: Option<&crate::protocol::RunOutcome>,
    ) {
        let ids: Vec<_> = self.cells.iter().filter(|cell| {
            matches!(&cell.id, CellId::Message(id) if super::segments::segment_call(id).is_none())
                && cell.message().is_some_and(|m| m.role == "assistant" && !m.complete)
        }).map(|cell| cell.id.clone()).collect();
        for id in ids {
            let _ = self.update_message(&id, now, |msg| -> Result<(), ()> {
                super::thinking::finish_reply(msg, aborted, outcome);
                Ok(())
            });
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
    /// follows (or after the reply while that call has no row yet). Settled segments keep their shared `Arc` slice
    /// untouched; only changed segments (normally the active streaming tail) update their `rev` and `content_log`.
    fn sync_segments(&mut self, message_id: &str) {
        let reply = CellId::Message(message_id.to_string());
        let (base, plans) = match self.get(&reply) {
            Some(cell) => (
                cell.key,
                cell.message()
                    .map(super::segments::plan)
                    .unwrap_or_default(),
            ),
            None => (SortKey::default(), Vec::new()),
        };
        let mut kept = Vec::with_capacity(plans.len());
        let mut shared_all: Option<std::sync::Arc<Vec<crate::protocol::ContentBlock>>> = None;
        for plan in plans {
            let id = CellId::Message(plan.segment_id.clone());
            let order = self
                .get(&CellId::Tool(plan.call_id.clone()))
                .map_or(base.order, |tool| tool.key.order);
            let key = SortKey {
                order,
                sub: u64::MAX / 2,
            };
            let unchanged = self.get(&reply).and_then(|parent| {
                let parent_msg = parent.message()?;
                let content = parent_msg.content.as_ref()?;
                let target_blocks = content.get(plan.range.clone())?;
                let existing = self.get(&id)?;
                let view = self.segment_views.get(&id)?;
                if existing.key != key || view.is_last != plan.is_last {
                    return Some(false);
                }
                if view.slice() != target_blocks {
                    return Some(false);
                }
                let existing_msg = existing.message()?;
                if plan.is_last
                    && (existing_msg.complete != parent_msg.complete
                        || existing_msg.status != parent_msg.status
                        || existing_msg.stop_reason != parent_msg.stop_reason
                        || existing_msg.error_message != parent_msg.error_message
                        || existing_msg.error_kind != parent_msg.error_kind)
                {
                    return Some(false);
                }
                Some(true)
            });
            if unchanged != Some(true) {
                let built = self.get(&reply).and_then(|parent| {
                    let parent_msg = parent.message()?;
                    let content = parent_msg.content.as_ref()?;
                    let slice = content.get(plan.range.clone())?;
                    let stub = super::segments::segment_stub(parent_msg, &plan, slice);
                    let view = if plan.is_last {
                        if let Some(existing_view) = self.segment_views.get(&id)
                            && std::sync::Arc::strong_count(&existing_view.blocks) == 1
                        {
                            None
                        } else {
                            Some(super::segments::SegmentView {
                                blocks: std::sync::Arc::new(slice.to_vec()),
                                range: 0..slice.len(),
                                is_last: true,
                            })
                        }
                    } else {
                        let shared = shared_all
                            .get_or_insert_with(|| std::sync::Arc::new(content.clone()))
                            .clone();
                        Some(super::segments::SegmentView {
                            blocks: shared,
                            range: plan.range.clone(),
                            is_last: false,
                        })
                    };
                    Some((stub, view))
                });
                if let Some((stub, maybe_view)) = built {
                    if let Some(view) = maybe_view {
                        self.segment_views.insert(id.clone(), view);
                    } else if let Some(slice) = self
                        .get(&reply)
                        .and_then(|p| p.message())
                        .and_then(|m| m.content.as_ref())
                        .and_then(|c| c.get(plan.range.clone()))
                        .map(<[crate::protocol::ContentBlock]>::to_vec)
                        && let Some(existing_view) = self.segment_views.get_mut(&id)
                    {
                        let vec = std::sync::Arc::make_mut(&mut existing_view.blocks);
                        vec.clear();
                        vec.extend(slice);
                        existing_view.range = 0..vec.len();
                        existing_view.is_last = true;
                    }
                    self.upsert_cell(id.clone(), key, CellBody::Message(Box::new(stub)));
                }
            }
            kept.push(id);
        }
        let stale = self.segment_cells.remove(message_id).unwrap_or_default();
        for id in stale {
            if !kept.contains(&id) {
                self.segment_views.remove(&id);
                self.remove(&id);
            }
        }
        if !kept.is_empty() {
            self.segment_cells.insert(message_id.to_string(), kept);
        }
    }

    /// Like `upsert` for tool call `id`: `build` makes the new tool from the kept one, which it may take fields out of. A
    /// tool that keeps its key is changed in place, so a progress event does not copy the output gathered so far.
    pub fn upsert_tool_with(
        &mut self,
        id: CellId,
        key: SortKey,
        build: impl FnOnce(Option<&mut Tool>) -> Tool,
    ) {
        let in_place = self.index_of(&id).filter(|&index| {
            self.cells
                .get(index)
                .is_some_and(|cell| cell.key == key && matches!(cell.body, CellBody::Tool(_)))
        });
        let Some(index) = in_place else {
            let mut kept = self.get(&id).and_then(Cell::tool).cloned();
            let tool = build(kept.as_mut());
            self.upsert(id, key, CellBody::Tool(Box::new(tool)));
            return;
        };
        let rev = self.bump();
        let Some(cell) = self.cells.get_mut(index) else {
            return;
        };
        let before = Shape::of(cell);
        let CellBody::Tool(tool) = &mut cell.body else {
            return;
        };
        let next = build(Some(tool));
        **tool = next;
        let reply = tool.data.message_id.clone();
        cell.rev = rev;
        self.replaced(index, &before);
        if let Some(reply) = reply {
            self.sync_segments(&reply);
        }
    }

    /// The cell at `index` took a new body under its key: settle it and the heads of the runs it belongs to.
    fn replaced(&mut self, index: usize, before: &Shape) {
        self.settle(index, before);
        self.touch_run_head(index);
        self.touch_notice_head(index);
    }

    fn upsert_cell(&mut self, id: CellId, key: SortKey, body: CellBody) {
        if self.cells.len() >= MAX_LIVE_CELLS
            && matches!(&body, CellBody::Activity(activity) if !activity.is_terminal_row())
        {
            self.remove(&id);
            return;
        }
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
                    self.replaced(index, &before);
                }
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
        if self.cells.len() >= MAX_LIVE_CELLS
            && matches!(&body, CellBody::Activity(activity) if !activity.is_terminal_row())
        {
            self.remove(&id);
            return;
        }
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

    /// Removes a cell and prunes its entries from side-maps.
    pub fn remove(&mut self, id: &CellId) -> Option<Cell> {
        let index = self.index_of(id)?;
        self.index.get_mut().map.remove(id);
        self.segment_views.remove(id);
        self.born.remove(id);
        self.thinking_runs.remove(id);
        self.notice_links.remove(id);
        self.reports.retain(|_, cid| cid != id);
        if let CellId::Message(mid) = id {
            self.retried.remove(mid);
            self.segment_cells.remove(mid);
        }
        let cell = self.cells.remove(index);
        self.reindex_from(index);
        if Self::shell_card_time(&cell).is_some() {
            self.rescan_shell_cards();
        }
        Some(cell)
    }

    /// Pages older settled head cells out of the live window into `HistoryState` (reloadable via `earlier()`)
    /// when `self.cells.len() > MAX_LIVE_CELLS`. Strictly gated on `can_prune` (`scroll.follow && !selection.is_active()
    /// && search.is_closed()`) so an actively scrolled/selected/searched transcript never shifts indices.
    pub fn prune_live_window(&mut self, can_prune: bool) -> usize {
        if !can_prune || self.cells.len() <= MAX_LIVE_CELLS {
            return 0;
        }
        let mut dropped_total = 0usize;
        // First drop invisible web-only Activity cells so visible transcript cells are kept as long as possible.
        if self.cells.len() > MAX_LIVE_CELLS {
            let before_len = self.cells.len();
            self.cells.retain(|cell| {
                !matches!(&cell.body, CellBody::Activity(activity) if !activity.is_terminal_row())
            });
            dropped_total += before_len - self.cells.len();
            if dropped_total > 0 {
                self.index.get_mut().map.clear();
                self.reindex_from(0);
            }
            if self.cells.len() <= MAX_LIVE_CELLS {
                return dropped_total;
            }
        }
        let excess = self.cells.len() - MAX_LIVE_CELLS;
        let mut drop_count = 0usize;
        for cell in self.cells.iter().take(excess) {
            let settled = match &cell.body {
                CellBody::Message(m) => {
                    m.complete && m.status != Some(crate::protocol::MessageStatus::Streaming)
                }
                CellBody::Tool(t) => !matches!(
                    crate::ui::cells::tool::state(t),
                    crate::protocol::UiState::Running | crate::protocol::UiState::Waiting
                ),
                _ => true,
            };
            if !settled {
                break;
            }
            drop_count += 1;
        }
        if drop_count == 0 {
            return 0;
        }
        let dropped: Vec<Cell> = self.cells.drain(0..drop_count).collect();
        for cell in &dropped {
            self.segment_views.remove(&cell.id);
            self.born.remove(&cell.id);
            self.thinking_runs.remove(&cell.id);
            self.notice_links.remove(&cell.id);
            self.reports.retain(|_, cid| cid != &cell.id);
            if let CellId::Message(mid) = &cell.id {
                self.retried.remove(mid);
                self.segment_cells.remove(mid);
            }
        }
        self.index.get_mut().map.clear();
        self.reindex_from(0);
        self.rescan_shell_cards();
        // Mark history as having earlier items and move `history_before` to the oldest remaining message id so
        // `earlier()` transparently reloads paged-out cells.
        self.has_more_before = true;
        self.set_more_messages(true);
        if let Some(oldest_msg_id) = self.cells.iter().find_map(|c| match &c.body {
            CellBody::Message(m) if super::segments::segment_call(&m.id).is_none() => {
                Some(m.id.clone())
            }
            _ => None,
        }) {
            self.history_before = Some(oldest_msg_id);
        }
        if self.history.evicted.len() > MAX_EVICTED_ASSETS {
            self.history.evicted.clear();
        }
        dropped_total + drop_count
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
        self.segment_views.clear();
    }

    /// Keeps a fetched body. A body evicted to make room is no longer "asked for": it is asked for again when its
    /// cell expands or its image is drawn (`history::expansion_requests`, `ImageState::want`).
    pub fn store_asset(&mut self, id: String, payload: crate::protocol::AssetPayload) {
        for evicted in self.assets.insert(id, payload) {
            self.history.requested.remove(&evicted);
            if self.history.evicted.len() >= MAX_EVICTED_ASSETS {
                self.history.evicted.clear();
            }
            self.history.evicted.insert(evicted);
        }
    }

    /// Replaces every wire cell (snapshot, reset); local notices stay.
    pub fn replace_wire(&mut self, cells: Vec<(CellId, Option<u64>, CellBody)>) {
        self.born.clear();
        // A cell the snapshot leaves as it was keeps its `rev`, so its cached layout stays valid.
        let mut old: HashMap<CellId, Cell> = HashMap::with_capacity(self.cells.len());
        // Each local with how many wire cells stood before it, and those wire cells' ids in display order: where the
        // local goes again once the snapshot has renumbered the wire.
        let mut locals: Vec<(Cell, usize)> = Vec::new();
        let mut wire_ids: Vec<CellId> = Vec::new();
        for cell in self.cells.drain(..) {
            if matches!(cell.id, CellId::Local(_)) {
                locals.push((cell, wire_ids.len()));
            } else {
                wire_ids.push(cell.id.clone());
                old.insert(cell.id.clone(), cell);
            }
        }
        self.index.get_mut().map.clear();
        self.max_order = None;
        // A notice the host said while it started is in the snapshot as an activity too: the local one stays alone.
        let links = &self.notice_links;
        let drop_hidden_activities = cells.len() > MAX_LIVE_CELLS;
        let cells: Vec<_> = cells
            .into_iter()
            .filter(|(_, _, body)| match body {
                CellBody::Activity(activity) => {
                    (!drop_hidden_activities || activity.is_terminal_row())
                        && !notice_repeated(
                            locals.iter().rev().take(8).map(|(cell, _)| cell),
                            links,
                            activity,
                        )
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
        self.place_locals(locals, &wire_ids);
        self.reindex_from(0);
        self.rescan_shell_cards();
        self.segment_cells.clear();
        self.segment_views.clear();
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

    /// Puts the local cells back among the new wire cells in `self.cells` (sorted). A snapshot renumbers the wire, so a
    /// local keeps its place by what it followed, not by its old key: it goes right after the nearest wire cell that stood
    /// before it and is still there (taking that cell's key, so it stays there as cells come and go), or, when every one
    /// of those is gone (compacted away) but others remain, right before the first remaining old cell: it is older than
    /// all that is left. A local with no wire cell before it, or with no old wire cell left, keeps its key. `locals`
    /// hold each cell's count of wire cells before it, in display order; `wire_ids` the old wire cells' ids in order.
    fn place_locals(&mut self, locals: Vec<(Cell, usize)>, wire_ids: &[CellId]) {
        if locals.is_empty() {
            return;
        }
        let at: HashMap<&CellId, usize> = self
            .cells
            .iter()
            .enumerate()
            .map(|(index, cell)| (&cell.id, index))
            .collect();
        // For each old wire cell: the index (into `self.cells`) of the nearest one at or before it that is still there.
        let mut nearest: Vec<Option<usize>> = Vec::with_capacity(wire_ids.len());
        let mut last = None;
        let mut first_left = None;
        for id in wire_ids {
            if let Some(&index) = at.get(id) {
                last = Some(index);
                first_left.get_or_insert(index);
            }
            nearest.push(last);
        }
        let mut after: HashMap<usize, Vec<Cell>> = HashMap::new();
        let mut before: HashMap<usize, Vec<Cell>> = HashMap::new();
        let mut kept: Vec<Cell> = Vec::new();
        for (mut local, preceding) in locals {
            let anchor = preceding.checked_sub(1).and_then(|last| nearest[last]);
            match (anchor, first_left) {
                (Some(index), _) => {
                    local.key = self.cells[index].key;
                    after.entry(index).or_default().push(local);
                }
                (None, Some(index)) if preceding > 0 => {
                    local.key = self.cells[index].key;
                    before.entry(index).or_default().push(local);
                }
                _ => kept.push(local),
            }
        }
        let wire = std::mem::take(&mut self.cells);
        self.cells = Vec::with_capacity(wire.len() + after.len() + before.len() + kept.len());
        for (index, cell) in wire.into_iter().enumerate() {
            self.cells.extend(before.remove(&index).unwrap_or_default());
            self.cells.push(cell);
            self.cells.extend(after.remove(&index).unwrap_or_default());
        }
        self.cells.extend(kept);
        // Equal keys keep their order (the sort is stable): a local sits where it was put beside the cell it shares a key with.
        self.cells.sort_by_key(|cell| cell.key);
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

    /// When the reply already says Thinking or Writing, the border only needs the clock.
    pub fn has_inline_progress(&self) -> bool {
        let Some(cell) = self.streaming_reply() else {
            return false;
        };
        let blocks = match self.segment_view(&cell.id) {
            Some(view) => view.slice(),
            None => cell
                .message()
                .and_then(|m| m.content.as_deref())
                .unwrap_or_default(),
        };
        super::thinking::writing_in(true, blocks)
            || super::thinking::active_run_in(true, blocks).is_some()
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
        if self.cells.len() >= MAX_LIVE_CELLS
            && matches!(&body, CellBody::Activity(activity) if !activity.is_terminal_row())
        {
            self.remove(&id);
            return;
        }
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

    /// The global preference controls automatic previews. A click overrides it
    /// for this run only, including after the block finishes.
    pub fn thinking_run_view(
        &self,
        id: &CellId,
        run: usize,
        host_hidden: bool,
        active: bool,
    ) -> ThinkingView {
        match self.thinking_run_explicit(id, run) {
            Some(true) => ThinkingView::Hidden,
            Some(false) => ThinkingView::Full,
            None if host_hidden != self.thinking_hidden => ThinkingView::Hidden,
            None if active => ThinkingView::Preview,
            None => ThinkingView::Hidden,
        }
    }

    fn active_thinking_run(&self, id: &CellId) -> Option<usize> {
        let message = self.get(id)?.message()?;
        let blocks = match self.segment_view(id) {
            Some(view) if view.is_last => view.slice(),
            Some(_) => return None,
            None if super::segments::head_len(message).is_none() => message.content.as_deref()?,
            None => return None,
        };
        super::thinking::active_run_in(!message.complete, blocks)
    }

    // Run positions shift when a preceding placeholder gains content. Preserve
    // a choice only for the group whose first displayable block was clicked.
    fn thinking_key(&self, id: &CellId, run: usize) -> String {
        use crate::protocol::ContentBlock;
        let blocks = self
            .segment_view(id)
            .map(|view| view.slice())
            .or_else(|| self.get(id)?.message()?.content.as_deref())
            .unwrap_or_default();
        let key = blocks
            .split(|b| !matches!(b, ContentBlock::Thinking(_)))
            .filter_map(|group| {
                group.iter().find_map(|block| match block {
                    ContentBlock::Thinking(t)
                        if t.redacted != Some(true) && !t.text.trim().is_empty() =>
                    {
                        Some(&t.id)
                    }
                    _ => None,
                })
            })
            .nth(run);
        key.map_or_else(|| format!("position:{run}"), |id| format!("block:{id}"))
    }

    /// The run's own click choice, `true` when it chose to hide.
    pub fn thinking_run_explicit(&self, id: &CellId, run: usize) -> Option<bool> {
        self.thinking_runs
            .get(id)?
            .get(&self.thinking_key(id, run))
            .copied()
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

    /// Asset `asset_id` arrived: only the cells that draw it (a block's full text, an image, a tool's spilled body) lay
    /// out again, each as a content change; the rest keep their cached layouts.
    pub fn invalidate_asset(&mut self, asset_id: &str) {
        let users: Vec<usize> = self
            .cells
            .iter()
            .enumerate()
            .filter(|(_, cell)| {
                uses_asset(&cell.body, asset_id)
                    || self.segment_views.get(&cell.id).is_some_and(|view| {
                        view.slice()
                            .iter()
                            .filter_map(content_asset)
                            .any(|asset| asset.id == asset_id)
                    })
            })
            .map(|(index, _)| index)
            .collect();
        for index in users {
            let rev = self.bump();
            let Some(cell) = self.cells.get_mut(index) else {
                continue;
            };
            let before = Shape::of(cell);
            cell.rev = rev;
            self.settle(index, &before);
        }
    }

    /// Scoped alias for [`Self::invalidate_asset`].
    pub fn touch_asset(&mut self, asset_id: &str) {
        self.invalidate_asset(asset_id);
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
                transcript.active_thinking_run(&id) == Some(run),
            );
            let key = transcript.thinking_key(&id, run);
            transcript
                .thinking_runs
                .entry(id.clone())
                .or_default()
                .insert(key, view != ThinkingView::Hidden);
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
        TranscriptAction::PruneLiveWindow => {
            transcript.prune_live_window(true);
        }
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

    fn wire(slice: &mut TranscriptSlice, items: &[(&str, u64)]) {
        slice.replace_wire(
            items
                .iter()
                .map(|(id, order)| (CellId::Message((*id).to_string()), Some(*order), notice(id)))
                .collect(),
        );
    }

    /// A snapshot that renumbers the wire (a compaction rewrites the host's transcript from 0) must not leave a local
    /// notice below newer replies.
    #[test]
    fn a_local_notice_keeps_the_cell_it_followed_when_the_wire_is_renumbered() {
        let mut slice = TranscriptSlice::default();
        wire(
            &mut slice,
            &[("a", 0), ("b", 1), ("c", 2), ("d", 3), ("e", 4)],
        );
        slice.push_notice(NoticeLevel::Info, "after e");
        wire(
            &mut slice,
            &[("a", 0), ("b", 1), ("c", 2), ("d", 3), ("e", 4), ("f", 5)],
        );
        assert_eq!(texts(&slice), vec!["a", "b", "c", "d", "e", "after e", "f"]);
        // Renumbered: the same replies, now with lower orders.
        wire(&mut slice, &[("d", 0), ("e", 1), ("f", 2), ("g", 3)]);
        assert_eq!(texts(&slice), vec!["d", "e", "after e", "f", "g"]);
    }

    #[test]
    fn a_local_notice_with_no_old_cell_left_keeps_its_place() {
        let mut slice = TranscriptSlice::default();
        wire(&mut slice, &[("a", 0), ("b", 1), ("c", 2), ("d", 3)]);
        slice.push_notice(NoticeLevel::Info, "after d");
        wire(&mut slice, &[("e", 0), ("f", 1)]);
        assert_eq!(
            texts(&slice),
            vec!["e", "f", "after d"],
            "no old cell is left: it keeps today's placement"
        );
    }

    #[test]
    fn a_local_notice_whose_cells_were_compacted_away_goes_before_the_first_one_left() {
        let mut slice = TranscriptSlice::default();
        wire(
            &mut slice,
            &[("a", 0), ("b", 1), ("c", 2), ("d", 3), ("e", 4)],
        );
        slice.push_notice(NoticeLevel::Info, "after e");
        // `a`..`d` are summarised away; only `e` and new cells remain, renumbered from 0.
        wire(&mut slice, &[("e", 0), ("f", 1), ("g", 2)]);
        assert_eq!(texts(&slice), vec!["e", "after e", "f", "g"]);
        let mut slice = TranscriptSlice::default();
        wire(&mut slice, &[("a", 0), ("b", 1), ("c", 2)]);
        slice.push_notice(NoticeLevel::Info, "after c");
        wire(&mut slice, &[("a", 0), ("x", 1), ("y", 2)]);
        assert_eq!(
            texts(&slice),
            vec!["a", "after c", "x", "y"],
            "b and c are gone: the notice follows `a`"
        );
        let mut slice = TranscriptSlice::default();
        wire(&mut slice, &[("a", 0), ("b", 1), ("c", 2)]);
        slice.push_notice(NoticeLevel::Info, "after c");
        wire(&mut slice, &[("x", 0), ("y", 1), ("a", 2)]);
        assert_eq!(texts(&slice), vec!["x", "y", "a", "after c"]);
    }

    #[test]
    fn locals_at_one_spot_keep_their_order_and_later_cells_land_after_them() {
        let mut slice = TranscriptSlice::default();
        wire(&mut slice, &[("a", 0), ("b", 1)]);
        slice.push_notice(NoticeLevel::Info, "one");
        slice.push_notice(NoticeLevel::Info, "two");
        wire(&mut slice, &[("b", 0), ("c", 1)]);
        assert_eq!(texts(&slice), vec!["b", "one", "two", "c"]);
        slice.push_notice(NoticeLevel::Info, "three");
        let key = slice.key_for_order(Some(2));
        slice.upsert(CellId::Message("d".to_string()), key, notice("d"));
        assert_eq!(texts(&slice), vec!["b", "one", "two", "c", "three", "d"]);
    }

    #[test]
    fn a_notice_before_any_wire_cell_keeps_its_key_and_repeating_a_snapshot_changes_nothing() {
        let mut slice = TranscriptSlice::default();
        slice.push_notice(NoticeLevel::Info, "startup");
        wire(&mut slice, &[("a", 0), ("b", 1)]);
        slice.push_notice(NoticeLevel::Info, "after b");
        wire(&mut slice, &[("a", 0), ("b", 1), ("c", 2)]);
        let once = (
            texts(&slice),
            slice
                .cells()
                .iter()
                .map(|cell| cell.key)
                .collect::<Vec<_>>(),
        );
        wire(&mut slice, &[("a", 0), ("b", 1), ("c", 2)]);
        let twice = (
            texts(&slice),
            slice
                .cells()
                .iter()
                .map(|cell| cell.key)
                .collect::<Vec<_>>(),
        );
        assert_eq!(once, twice);
        // A notice with no wire cell before it keeps its own key, as it always did.
        assert_eq!(once.0, vec!["a", "startup", "b", "after b", "c"]);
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
        for _ in 0..MAX_CONTENT_LOG {
            slice.update(&a, |_| ());
            slice.update(&b, |_| ());
        }
        slice.update(&a, |_| ());
        let since = slice.content_seq() - MAX_CONTENT_LOG as u64;
        let (_, changed) = slice.content_changes(since).unwrap();
        assert_eq!(changed.len(), MAX_CONTENT_LOG);
        assert_eq!(changed.last(), Some(&0));
        assert!(changed.windows(2).all(|pair| pair[0] != pair[1]));
        assert!(slice.content_changes(since - 1).is_none());
        assert_eq!(slice.structure(), structure);
    }

    #[test]
    fn a_log_that_no_longer_reaches_back_asks_for_a_rebuild() {
        let (mut slice, a, b) = two_replies();
        let seq = slice.content_seq();
        for _ in 0..=MAX_CONTENT_LOG / 2 {
            slice.update(&a, |_| ());
            slice.update(&b, |_| ());
        }
        assert!(
            slice.content_changes(seq).is_none(),
            "a long run of changes to different cells falls back to one rebuild"
        );
    }

    #[test]
    fn an_arrived_asset_relays_out_only_the_cells_that_draw_it() {
        let (mut slice, a, b) = two_replies();
        let key = slice.key_for_order(Some(2));
        let c = CellId::Message("c".into());
        let body: Message = serde_json::from_value(serde_json::json!({
            "id": "c", "role": "assistant", "text": "head … tail", "complete": true,
            "content": [{ "id": "b", "type": "text", "text": "head … tail",
                "full": { "id": "body-c", "mimeType": "text/plain", "size": 9000 } }] }))
        .expect("a message");
        slice.upsert(c.clone(), key, CellBody::Message(Box::new(body)));
        let (epoch, structure, seq) = (slice.layout_epoch, slice.structure(), slice.content_seq());
        let revs =
            |slice: &TranscriptSlice| [&a, &b, &c].map(|id| slice.get(id).expect("a cell").rev);
        let before = revs(&slice);
        slice.invalidate_asset("body-c");
        let after = revs(&slice);
        assert_eq!(slice.layout_epoch, epoch, "no global relayout");
        assert_eq!(slice.structure(), structure);
        assert_eq!(&after[..2], &before[..2], "other cells keep their layouts");
        assert_ne!(after[2], before[2]);
        let index = slice.index_of(&c).expect("c");
        assert_eq!(slice.content_changes(seq).unwrap().1, &[index]);
        // An asset no cell draws changes nothing.
        let seq = slice.content_seq();
        slice.invalidate_asset("unknown");
        assert_eq!(revs(&slice), after);
        assert_eq!(slice.content_seq(), seq);
    }

    #[test]
    fn a_tool_progress_changes_the_tool_in_place() {
        let mut slice = TranscriptSlice::default();
        let id = CellId::Tool("t1".into());
        let tool = |text: &str| -> Tool {
            serde_json::from_value(serde_json::json!({
                "toolCallId": "t1", "toolName": "bash", "text": text, "status": "running",
                "data": {}
            }))
            .expect("a tool")
        };
        let key = slice.key_for_order(Some(0));
        slice.upsert(id.clone(), key, CellBody::Tool(Box::new(tool("one"))));
        let (structure, seq, rev) = (
            slice.structure(),
            slice.content_seq(),
            slice.get(&id).unwrap().rev,
        );
        slice.upsert_tool_with(id.clone(), key, |kept| {
            let kept = kept.expect("the kept tool");
            let mut next = tool("");
            next.text = std::mem::take(&mut kept.text) + " two";
            next
        });
        let cell = slice.get(&id).unwrap();
        assert_eq!(cell.tool().unwrap().text, "one two");
        assert!(cell.rev > rev);
        assert_eq!(slice.structure(), structure, "a progress is not structural");
        assert_eq!(slice.content_changes(seq).unwrap().1, &[0]);
    }

    #[test]
    fn a_run_of_deltas_to_one_cell_takes_one_log_slot() {
        let (mut slice, _, b) = two_replies();
        let structure = slice.structure();
        let seq = slice.content_seq();
        for _ in 0..4 * MAX_CONTENT_LOG {
            slice.update(&b, |_| ());
        }
        let (now, changed) = slice
            .content_changes(seq)
            .expect("a streamed cell never overflows the log");
        assert_eq!(now, seq + 4 * MAX_CONTENT_LOG as u64);
        assert_eq!(changed, &[1]);
        assert_eq!(slice.content_changes(now).unwrap().1, &[] as &[usize]);
        assert_eq!(slice.content_changes(now - 1).unwrap().1, &[1]);
        assert_eq!(slice.structure(), structure);
    }
}
