//! History paging, activity placement and full bodies.
//!
//! * `merge_page` prepends an `ApplicationHistory` page to the transcript: items are deduplicated by id (persisted
//!   activities are `entry:<entryId>`), the message cursor (`before`) and the activity cursor (`activityBefore`) move
//!   to the page's, and `has_more_before` says whether either list has more. A page answered after a snapshot
//!   or reset replaced the window is dropped (the webview's `addHistoryPage` does the same), and so is the half of a
//!   page the request did not ask for: the host answers a missing cursor with its newest items.
//! * Activities carry no wire order. Persisted ones, and every activity of a window or page, sit after the newest
//!   message or tool whose `timestamp` / `startedAt` is no younger than their `at`, by `at` and then arrival among
//!   those, and before everything when none is that old. Live activities that arrive as events keep their place.
//! * Truncated bodies are read with `asset.read` once their message is final, as the Node transcript resolves them on
//!   every render: a message-level `full` (the
//!   whole message as JSON, nested `full` links followed up to 8 deep) always; the block-level `full` texts of user
//!   and assistant messages always; other blocks (a shell output file) when their cell is expanded. When the message
//!   asset is gone the message ends with `[Full message unavailable: <id>]`;
//!   a gone block asset leaves the preview (`contentText`).
//!
//! The reducer hooks live in `store.rs` and `store/wire.rs`.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{Map, Value};

use crate::protocol::display::DisplayBlock;
use crate::protocol::{
    Activity, ActivitySource, Asset, AssetPayload, ContentBlock, History, Message, MessageStatus,
    TextContent, Tool, ToolData, ToolStatus, UnsupportedContent,
};

use super::Store;
use super::action::Outgoing;
use super::effect::Effect;
use super::transcript::{Cell, CellBody, CellId, SortKey, TranscriptSlice};

/// How many `full` links of a message asset are followed (`FullContentReader.data`).
const CHAIN_DEPTH: usize = 8;

/// What one `history` request asked for: a list is asked for when the request carries its cursor or the host said
/// it has more. Without a cursor the host answers with its newest items, which are not older ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asked {
    pub messages: bool,
    pub activities: bool,
}

/// Paging state kept on the transcript slice.
#[derive(Debug, Clone, Default)]
pub struct HistoryState {
    /// `activityBefore` of the last window or page: the oldest activity the host listed.
    pub activity_before: Option<String>,
    /// Older messages may exist (the last page said so, or the first loaded item is not the session's first).
    pub more_messages: bool,
    /// Older activities exist (`hasMoreActivities`).
    pub more_activities: bool,
    /// `history` requests sent for the current window, by request id.
    pub in_flight: HashMap<String, Asked>,
    /// Assets asked for with `asset.read`.
    pub requested: HashSet<String>,
    /// Assets the host no longer has.
    pub unavailable: HashSet<String>,
    /// Assets dropped to stay within the byte budget and not asked for since: only an expansion or a drawn image asks
    /// again, never the pass an asset load starts (it would fetch what the load just pushed out, for ever).
    pub evicted: HashSet<String>,
}

impl HistoryState {
    /// A `history` request for the current window is in flight.
    pub fn pending(&self) -> bool {
        !self.in_flight.is_empty()
    }
}

/// What a merge changed, for the view that keeps the reader's place.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Merge {
    /// Cells now above the anchor that were not before.
    pub prepended: usize,
    /// The first visible cell before the merge: the row to hold still.
    pub anchor: Option<CellId>,
}

// ---------------------------------------------------------------------------------------------------------------
// Placement by time
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Placement {
    /// After the cell of this order (and anything already after it).
    After(u64),
    /// Before the cell of this order: older than every stamped cell.
    Before(u64),
}

/// The timestamps of the loaded messages and tools with the wire order of each.
struct Stamps {
    /// `(time, newest order among stamps up to this one)`, oldest first.
    by_time: Vec<(f64, u64)>,
    first_order: Option<u64>,
}

impl Stamps {
    fn of(slice: &TranscriptSlice) -> Self {
        let mut stamps: Vec<(f64, u64)> = slice
            .cells()
            .iter()
            .filter_map(|cell| match &cell.body {
                CellBody::Message(message) => Some((message.timestamp?, message.order?)),
                CellBody::Tool(tool) => Some((tool.data.started_at?, tool.order?)),
                _ => None,
            })
            .collect();
        stamps.sort_by(|a, b| a.0.total_cmp(&b.0));
        let first_order = stamps.iter().map(|(_, order)| *order).min();
        let mut newest: Option<u64> = None;
        for stamp in &mut stamps {
            let order = newest.map_or(stamp.1, |known| known.max(stamp.1));
            newest = Some(order);
            stamp.1 = order;
        }
        Self {
            by_time: stamps,
            first_order,
        }
    }

    fn place(&self, at: f64) -> Option<Placement> {
        let first = self.first_order?;
        let older = self.by_time.partition_point(|(time, _)| *time <= at);
        match older
            .checked_sub(1)
            .and_then(|index| self.by_time.get(index))
        {
            Some((_, order)) => Some(Placement::After(*order)),
            None => Some(Placement::Before(first)),
        }
    }
}

/// One activity to place.
struct Target {
    /// Its index before placement (arrival among equal times).
    index: usize,
    id: CellId,
    at: f64,
    key: SortKey,
    /// Goes before the cells that share `key` (older than every stamp).
    leading: bool,
}

/// Moves the activities the host persisted (and the ids in `extra`) to where their `at` puts them, ordered by `at`
/// and then by arrival among those that share a place. Live activities keep their arrival place. Cells already in
/// place are not touched; a moved cell keeps its expansion.
pub fn place_activities(slice: &mut TranscriptSlice, extra: &HashSet<CellId>) {
    let stamps = Stamps::of(slice);
    let (mut leading, mut after): (Vec<Target>, Vec<Target>) = slice
        .cells()
        .iter()
        .enumerate()
        .filter_map(|(index, cell)| {
            let CellBody::Activity(activity) = &cell.body else {
                return None;
            };
            if activity.source == ActivitySource::Live && !extra.contains(&cell.id) {
                return None;
            }
            let (key, leading) = match stamps.place(activity.at) {
                Some(Placement::After(order)) => (SortKey::activity(order), false),
                Some(Placement::Before(order)) => (SortKey::activity(order), true),
                // Nothing loaded is stamped: by time, before everything else.
                None => (SortKey::default(), true),
            };
            Some(Target {
                index,
                id: cell.id.clone(),
                at: activity.at,
                key,
                leading,
            })
        })
        .partition(|target| target.leading);
    if leading.is_empty() && after.is_empty() {
        return;
    }
    let by_time = |a: &Target, b: &Target| a.at.total_cmp(&b.at).then(a.index.cmp(&b.index));
    leading.sort_by(by_time);
    after.sort_by(by_time);

    let current: Vec<(CellId, SortKey)> = slice
        .cells()
        .iter()
        .map(|cell| (cell.id.clone(), cell.key))
        .collect();
    let all_leading: Vec<&Target> = leading.iter().collect();
    let all_after: Vec<&Target> = after.iter().collect();
    let goal = arranged(&current, &all_leading, &all_after);
    if goal == current {
        return;
    }
    // Moving only the cells whose key changes is enough when the others are already in time order; else all move.
    let keys: HashMap<&CellId, SortKey> = current.iter().map(|(id, key)| (id, *key)).collect();
    let stale = |target: &&Target| keys.get(&target.id) != Some(&target.key);
    let some_leading: Vec<&Target> = all_leading.iter().copied().filter(stale).collect();
    let some_after: Vec<&Target> = all_after.iter().copied().filter(stale).collect();
    let (move_leading, move_after) = if arranged(&current, &some_leading, &some_after) == goal {
        (some_leading, some_after)
    } else {
        (all_leading, all_after)
    };
    let mut removed: HashMap<CellId, Cell> = HashMap::new();
    for target in move_leading.iter().chain(&move_after) {
        if let Some(cell) = slice.remove(&target.id) {
            removed.insert(target.id.clone(), cell);
        }
    }
    for target in &move_after {
        if let Some(cell) = removed.remove(&target.id) {
            put(slice, cell, target.key, false);
        }
    }
    // Newest first: each goes before the cells that share its key.
    for target in move_leading.iter().rev() {
        if let Some(cell) = removed.remove(&target.id) {
            put(slice, cell, target.key, true);
        }
    }
}

/// The `(id, key)` sequence after moving `leading` and `after` (each in time order), worked out on ids only: the
/// slice inserts the same way, after the cells of an equal key, or before them for `leading`.
fn arranged(
    current: &[(CellId, SortKey)],
    leading: &[&Target],
    after: &[&Target],
) -> Vec<(CellId, SortKey)> {
    let moving: HashSet<&CellId> = leading
        .iter()
        .chain(after)
        .map(|target| &target.id)
        .collect();
    let mut rest: Vec<(CellId, SortKey)> = current
        .iter()
        .filter(|(id, _)| !moving.contains(id))
        .cloned()
        .collect();
    for target in after {
        let at = rest.partition_point(|(_, key)| *key <= target.key);
        rest.insert(at, (target.id.clone(), target.key));
    }
    for target in leading.iter().rev() {
        let at = rest.partition_point(|(_, key)| *key < target.key);
        rest.insert(at, (target.id.clone(), target.key));
    }
    rest
}

/// Inserts a removed cell at `key`, keeping its expansion.
fn put(slice: &mut TranscriptSlice, cell: Cell, key: SortKey, leading: bool) {
    let Cell {
        id, toggled, body, ..
    } = cell;
    if leading {
        slice.upsert_leading(id.clone(), key, body);
    } else {
        slice.upsert(id.clone(), key, body);
    }
    if toggled {
        slice.update(&id, |cell| cell.toggled = true);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------------------------------------------

fn oldest_order(slice: &TranscriptSlice) -> Option<u64> {
    slice
        .cells()
        .iter()
        .filter_map(|cell| match &cell.body {
            CellBody::Message(message) => message.order,
            CellBody::Tool(tool) => tool.order,
            _ => None,
        })
        .min()
}

fn oldest_message_id(slice: &TranscriptSlice) -> Option<String> {
    slice.cells().iter().find_map(|cell| match &cell.id {
        CellId::Message(id) => Some(id.clone()),
        _ => None,
    })
}

fn oldest_activity_id(slice: &TranscriptSlice) -> Option<String> {
    slice.cells().iter().find_map(|cell| match &cell.id {
        CellId::Activity(id) => Some(id.clone()),
        _ => None,
    })
}

fn sync_more(slice: &mut TranscriptSlice) {
    slice.has_more_before = slice.history.more_messages || slice.history.more_activities;
}

/// A snapshot or reset replaced the window: requests for the old one are stale, its activities are placed by time,
/// and its activity cursor is taken. The window carries no message cursor, so older messages are assumed when the
/// first loaded message or tool is not the session's first (wire order above 0). An asset the host had lost is
/// asked for again once.
pub fn on_window(
    slice: &mut TranscriptSlice,
    activity_before: Option<String>,
    has_more_activities: Option<bool>,
) {
    let window: HashSet<CellId> = slice
        .cells()
        .iter()
        .filter(|cell| matches!(cell.body, CellBody::Activity(_)))
        .map(|cell| cell.id.clone())
        .collect();
    place_activities(slice, &window);
    slice.history_before = None;
    let more_messages = oldest_order(slice).is_some_and(|order| order > 0);
    let state = &mut slice.history;
    state.in_flight.clear();
    for id in state.unavailable.drain() {
        state.requested.remove(&id);
    }
    state.activity_before = activity_before;
    state.more_activities = has_more_activities.unwrap_or(false);
    slice.set_more_messages(more_messages);
    sync_more(slice);
}

/// The next `history` request: the cursors of both lists, or `None` when nothing older exists or one is in flight.
pub fn next_request(slice: &TranscriptSlice) -> Option<Outgoing> {
    if !slice.has_more_before || slice.history.pending() {
        return None;
    }
    Some(Outgoing::History {
        before: message_cursor(slice),
        activity_before: activity_cursor(slice),
        limit: None,
    })
}

fn message_cursor(slice: &TranscriptSlice) -> Option<String> {
    slice
        .history_before
        .clone()
        .or_else(|| oldest_message_id(slice))
}

fn activity_cursor(slice: &TranscriptSlice) -> Option<String> {
    slice
        .history
        .activity_before
        .clone()
        .or_else(|| oldest_activity_id(slice))
}

/// Called as the `history` request `id` leaves: fills the cursors a caller left out and records what it asks for.
pub fn prepare(
    slice: &mut TranscriptSlice,
    id: &str,
    before: Option<String>,
    activity_before: Option<String>,
) -> (Option<String>, Option<String>) {
    let before = before.or_else(|| message_cursor(slice));
    let activity_before = activity_before.or_else(|| activity_cursor(slice));
    let asked = Asked {
        messages: before.is_some() || slice.history.more_messages,
        activities: activity_before.is_some() || slice.history.more_activities,
    };
    slice.history.in_flight.insert(id.to_string(), asked);
    (before, activity_before)
}

/// The `history` request `id` failed or answered nothing usable.
pub fn on_failed(slice: &mut TranscriptSlice, id: &str) {
    slice.history.in_flight.remove(id);
}

/// The `history` request `id` answered: merges the page unless a new window made the request stale, then asks for
/// the full bodies the new cells need.
pub fn on_page(store: &mut Store, id: &str, page: History) -> Vec<Effect> {
    let Some(asked) = store.transcript.history.in_flight.remove(id) else {
        return Vec::new();
    };
    merge(&mut store.transcript, page, asked);
    asset_requests(store)
}

/// Where an item without a wire order goes: by its timestamp, else before everything loaded.
fn time_key(slice: &mut TranscriptSlice, stamps: &Stamps, at: Option<f64>) -> (SortKey, bool) {
    match at.and_then(|at| stamps.place(at)) {
        Some(Placement::After(order)) => (SortKey::activity(order), false),
        Some(Placement::Before(order)) => (SortKey::activity(order), true),
        None => match stamps.first_order {
            Some(order) => (SortKey::activity(order), true),
            None => (slice.key_after_last(), false),
        },
    }
}

/// Merges one history page into the transcript (prepend; nothing already loaded is replaced).
#[cfg(test)]
pub fn merge_page(slice: &mut TranscriptSlice, page: History) -> Merge {
    merge(
        slice,
        page,
        Asked {
            messages: true,
            activities: true,
        },
    )
}

fn merge(slice: &mut TranscriptSlice, page: History, asked: Asked) -> Merge {
    let anchor = slice.visible().next().map(|cell| cell.id.clone());
    let anchor_index = anchor.as_ref().and_then(|id| slice.index_of(id));
    let History {
        messages,
        tools,
        before,
        has_more,
        activities,
        activity_before,
        has_more_activities,
    } = page;
    if asked.messages {
        merge_items(slice, messages, tools);
        if before.is_some() {
            slice.history_before = before;
        }
        slice.set_more_messages(has_more);
    }
    let mut added: HashSet<CellId> = HashSet::new();
    if asked.activities {
        for activity in activities {
            if activity.is_stall_notice() || is_known(slice, &activity) {
                continue;
            }
            let id = CellId::Activity(activity.id.clone());
            let key = slice.key_after_last();
            slice.upsert(id.clone(), key, CellBody::Activity(Box::new(activity)));
            added.insert(id);
        }
        if activity_before.is_some() {
            slice.history.activity_before = activity_before;
        }
        slice.history.more_activities = has_more_activities.unwrap_or(false);
    }
    place_activities(slice, &added);
    sync_more(slice);

    let prepended = match (
        anchor.as_ref().and_then(|id| slice.index_of(id)),
        anchor_index,
    ) {
        (Some(now), Some(was)) => now.saturating_sub(was),
        _ => 0,
    };
    Merge { prepended, anchor }
}

/// The page's messages and tools that are not loaded yet: by wire order, else by time.
fn merge_items(
    slice: &mut TranscriptSlice,
    messages: Vec<Message>,
    tools: Vec<crate::protocol::Tool>,
) {
    let mut unordered: Vec<(CellId, Option<f64>, CellBody)> = Vec::new();
    for message in messages {
        let id = CellId::Message(message.id.clone());
        if slice.index_of(&id).is_some() {
            continue;
        }
        let (order, at) = (message.order, message.timestamp);
        let body = CellBody::Message(Box::new(message));
        match order {
            Some(order) => {
                let key = slice.key_for_order(Some(order));
                slice.upsert(id, key, body);
            }
            None => unordered.push((id, at, body)),
        }
    }
    for tool in tools {
        let id = CellId::Tool(tool.tool_call_id.clone());
        if slice.index_of(&id).is_some() {
            continue;
        }
        let (order, at) = (tool.order, tool.data.started_at);
        let body = CellBody::Tool(Box::new(tool));
        match order {
            Some(order) => {
                let key = slice.key_for_order(Some(order));
                slice.upsert(id, key, body);
            }
            None => unordered.push((id, at, body)),
        }
    }
    let stamps = Stamps::of(slice);
    let mut leading: Vec<(CellId, CellBody)> = Vec::new();
    for (id, at, body) in unordered {
        let (key, is_leading) = time_key(slice, &stamps, at);
        if is_leading {
            leading.push((id, body));
        } else {
            slice.upsert(id, key, body);
        }
    }
    for (id, body) in leading.into_iter().rev() {
        let key = stamps
            .first_order
            .map_or_else(|| slice.key_after_last(), SortKey::activity);
        slice.upsert_leading(id, key, body);
    }
}

/// An activity the transcript already holds: by id, or as the persisted `entry:<entryId>` of the same entry.
fn is_known(slice: &TranscriptSlice, activity: &Activity) -> bool {
    if slice.get(&CellId::Activity(activity.id.clone())).is_some() {
        return true;
    }
    activity.entry_id.as_ref().is_some_and(|entry| {
        slice
            .get(&CellId::Activity(format!("entry:{entry}")))
            .is_some()
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Full bodies
// ---------------------------------------------------------------------------------------------------------------

/// A message whose assets no longer change: a streamed slot asset keeps its id while its text grows.
fn settled(message: &Message) -> bool {
    message.complete && message.status != Some(MessageStatus::Streaming)
}

/// Roles whose cells draw a block's full text in place of its preview (the user and assistant rows).
fn reads_blocks(message: &Message) -> bool {
    matches!(message.role.as_str(), "user" | "assistant")
}

fn block_assets(message: &Message) -> impl Iterator<Item = &Asset> {
    message
        .content
        .iter()
        .flatten()
        .filter_map(|block| match block {
            ContentBlock::Text(block) => block.full.as_ref(),
            ContentBlock::Thinking(block) if block.redacted != Some(true) => block.full.as_ref(),
            ContentBlock::Unsupported(block) => block.full.as_ref(),
            _ => None,
        })
}

/// Whether `asset_id` has an `asset.read` request in flight (`requested` and neither loaded nor marked unavailable).
pub fn is_loading_asset(store: &Store, asset_id: &str) -> bool {
    let state = &store.transcript.history;
    state.requested.contains(asset_id)
        && !store.transcript.assets.contains_key(asset_id)
        && !state.unavailable.contains(asset_id)
}

fn settled_tool(tool: &Tool) -> bool {
    tool.status != ToolStatus::Running
}

fn reads_tool_body(tool: &Tool, expanded: bool) -> bool {
    expanded || tool.status == ToolStatus::Failed || tool.tool_name == "render"
}

fn display_block_asset(block: &DisplayBlock) -> Option<&Asset> {
    match block {
        DisplayBlock::Text(block) => block.full.as_ref(),
        DisplayBlock::Output(block) => block.full.as_ref(),
        DisplayBlock::Markdown(block) => block.full.as_ref(),
        _ => None,
    }
}

pub(crate) fn tool_block_assets(tool: &Tool) -> Vec<&Asset> {
    let mut assets: Vec<&Asset> = tool
        .data
        .content
        .iter()
        .flatten()
        .filter_map(|block| match block {
            ContentBlock::Text(block) => block.full.as_ref(),
            ContentBlock::Thinking(block) if block.redacted != Some(true) => block.full.as_ref(),
            ContentBlock::Unsupported(block) => block.full.as_ref(),
            _ => None,
        })
        .collect();
    if let Some(display) = &tool.data.display {
        assets.extend(display.preface.iter().filter_map(display_block_asset));
        assets.extend(display.blocks.iter().filter_map(display_block_asset));
    }
    assets
}

/// A full message's or tool's chain read so far.
enum Chain<T> {
    /// This link is not loaded yet.
    Fetch(String),
    /// Every link is loaded or gone: the item to show.
    Done(Box<T>),
}

fn json_object(payload: &AssetPayload) -> Option<Map<String, Value>> {
    if payload.encoding != "utf8" || payload.asset.mime_type != "application/json" {
        return None;
    }
    match serde_json::from_str(&payload.data) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
}

/// `FullContentReader.message`: the message's asset and the `full` links it holds, merged in order; a missing or
/// unreadable link ends the chain.
fn chain(slice: &TranscriptSlice, preview: &Message) -> Chain<Message> {
    let mut merged: Option<Map<String, Value>> = None;
    let mut seen: HashSet<String> = HashSet::new();
    let mut next = preview.full.as_ref().map(|asset| asset.id.clone());
    while let Some(id) = next.take() {
        if seen.len() >= CHAIN_DEPTH || !seen.insert(id.clone()) {
            break;
        }
        let Some(payload) = slice.assets.get(&id) else {
            if slice.history.unavailable.contains(&id) {
                break;
            }
            return Chain::Fetch(id);
        };
        let Some(value) = json_object(payload) else {
            break;
        };
        next = value
            .get("full")
            .and_then(Value::as_object)
            .and_then(|full| full.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string);
        merged.get_or_insert_with(Map::new).extend(value);
    }
    let complete = merged
        .and_then(|object| serde_json::from_value::<Message>(Value::Object(object)).ok())
        .filter(|complete| complete.id == preview.id);
    let message = match complete {
        Some(complete) => combine(complete, preview.clone()),
        None => {
            let asset = preview
                .full
                .as_ref()
                .map(|asset| asset.id.clone())
                .unwrap_or_default();
            unavailable_message(preview.clone(), &asset)
        }
    };
    Chain::Done(Box::new(message))
}

/// `{...complete, ...preview, content: complete.content, text: complete.text}`; `full` is cleared to mark the cell
/// resolved (the preview comes back with it when the host sends the message again).
fn combine(complete: Message, preview: Message) -> Message {
    Message {
        id: preview.id,
        role: preview.role,
        text: complete.text,
        complete: preview.complete,
        order: preview.order.or(complete.order),
        content: complete.content,
        full: None,
        status: preview.status.or(complete.status),
        timestamp: preview.timestamp.or(complete.timestamp),
        duration_ms: preview.duration_ms.or(complete.duration_ms),
        provider: preview.provider.or(complete.provider),
        model: preview.model.or(complete.model),
        response_id: preview.response_id.or(complete.response_id),
        stop_reason: preview.stop_reason.or(complete.stop_reason),
        error_message: preview.error_message.or(complete.error_message),
        error_kind: preview.error_kind.or(complete.error_kind),
        retried: preview.retried.or(complete.retried),
        usage: preview.usage.or(complete.usage),
        tool_call_id: preview.tool_call_id.or(complete.tool_call_id),
        custom_type: preview.custom_type.or(complete.custom_type),
        display: preview.display.or(complete.display),
        details: preview.details.or(complete.details),
        origin: complete.origin.or(preview.origin),
        label: complete.label.or(preview.label),
        collapse: complete.collapse.or(preview.collapse),
        tone: complete.tone.or(preview.tone),
        cards: complete.cards.or(preview.cards),
    }
}

/// The preview with `[Full message unavailable: <asset id>]` after its content.
fn unavailable_message(mut message: Message, asset_id: &str) -> Message {
    let mut content = message.content.take().unwrap_or_default();
    content.push(ContentBlock::Unsupported(UnsupportedContent {
        id: format!("{}:unavailable", message.id),
        provider_type: "full-message".to_string(),
        text: format!("[Full message unavailable: {asset_id}]"),
        full: None,
    }));
    message.content = Some(content);
    message.full = None;
    message
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpilledTool {
    tool_call_id: Option<String>,
    order: Option<u64>,
    hint: Option<String>,
    text: Option<String>,
    #[serde(flatten)]
    data: ToolData,
}

fn tool_chain(slice: &TranscriptSlice, preview: &Tool) -> Chain<Tool> {
    let mut merged: Option<Map<String, Value>> = None;
    let mut seen: HashSet<String> = HashSet::new();
    let mut next = preview.data.full.as_ref().map(|asset| asset.id.clone());
    while let Some(id) = next.take() {
        if seen.len() >= CHAIN_DEPTH || !seen.insert(id.clone()) {
            break;
        }
        let Some(payload) = slice.assets.get(&id) else {
            if slice.history.unavailable.contains(&id) {
                break;
            }
            return Chain::Fetch(id);
        };
        let Some(mut value) = json_object(payload) else {
            break;
        };
        next = value
            .remove("full")
            .and_then(|full| full.as_object().cloned())
            .and_then(|full| full.get("id").and_then(Value::as_str).map(str::to_string));
        merged.get_or_insert_with(Map::new).extend(value);
    }
    let complete = merged
        .and_then(|object| serde_json::from_value::<SpilledTool>(Value::Object(object)).ok())
        .filter(|complete| {
            complete
                .tool_call_id
                .as_deref()
                .is_none_or(|id| id == preview.tool_call_id)
        });
    let tool = match complete {
        Some(complete) => combine_tool(complete, preview.clone()),
        None => {
            let asset = preview
                .data
                .full
                .as_ref()
                .map(|asset| asset.id.clone())
                .unwrap_or_default();
            unavailable_tool(preview.clone(), &asset)
        }
    };
    Chain::Done(Box::new(tool))
}

fn combine_tool(complete: SpilledTool, preview: Tool) -> Tool {
    Tool {
        tool_call_id: preview.tool_call_id,
        order: preview.order.or(complete.order),
        tool_name: preview.tool_name,
        hint: preview.hint.or(complete.hint),
        text: complete.text.unwrap_or(preview.text),
        status: preview.status,
        data: ToolData {
            message_id: preview.data.message_id.or(complete.data.message_id),
            parent_tool_call_id: preview
                .data
                .parent_tool_call_id
                .or(complete.data.parent_tool_call_id),
            arguments: complete.data.arguments.or(preview.data.arguments),
            content: complete.data.content.or(preview.data.content),
            structured_content: complete
                .data
                .structured_content
                .or(preview.data.structured_content),
            details: complete.data.details.or(preview.data.details),
            display: complete.data.display.or(preview.data.display),
            progress: preview.data.progress.or(complete.data.progress),
            started_at: preview.data.started_at.or(complete.data.started_at),
            duration_ms: preview.data.duration_ms.or(complete.data.duration_ms),
            usage: complete.data.usage.or(preview.data.usage),
            full: None,
            not_run: preview.data.not_run.or(complete.data.not_run),
        },
    }
}

fn is_spilled_placeholder(text: &str) -> bool {
    matches!(
        text,
        "[Full tool data available]" | "[Full tool result available]"
    )
}

fn unavailable_tool(mut tool: Tool, asset_id: &str) -> Tool {
    let marker = format!("[Full tool output unavailable: {asset_id}]");
    if is_spilled_placeholder(&tool.text) || tool.text.is_empty() {
        tool.text.clone_from(&marker);
    }
    if let Some(display) = &mut tool.data.display {
        for block in &mut display.blocks {
            if let DisplayBlock::Text(text) = block
                && is_spilled_placeholder(&text.text)
            {
                text.text.clone_from(&marker);
            }
        }
    }
    if let Some(content) = &mut tool.data.content {
        let only_placeholder = matches!(
            content.as_slice(),
            [ContentBlock::Text(text)] if is_spilled_placeholder(&text.text)
        );
        if only_placeholder {
            *content = vec![ContentBlock::Text(TextContent {
                id: format!("{}:unavailable", tool.tool_call_id),
                text: marker,
                full: None,
                annotations: Vec::new(),
            })];
        }
    }
    tool.data.full = None;
    tool
}

/// Resolves the cell's full message or tool when its chain is loaded and collects the assets it still needs; `again`
/// also collects those the byte budget evicted.
fn cell_needs(store: &mut Store, id: &CellId, wanted: &mut Vec<String>, again: bool) {
    let transcript = &store.transcript;
    let Some(cell) = transcript.get(id) else {
        return;
    };
    if !cell.is_visible() {
        return;
    }
    let expanded = transcript.expand_all != cell.toggled;
    if let Some(tool) = cell.tool().filter(|tool| settled_tool(tool)) {
        if !reads_tool_body(tool, expanded) {
            return;
        }
        if tool.data.full.is_some() {
            match tool_chain(transcript, tool) {
                Chain::Fetch(asset) => {
                    want(&store.transcript, asset, wanted, again);
                    return;
                }
                Chain::Done(next) => {
                    store
                        .transcript
                        .update(id, |cell| cell.body = CellBody::Tool(next));
                }
            }
        }
        let transcript = &store.transcript;
        let Some(tool) = transcript.get(id).and_then(Cell::tool) else {
            return;
        };
        for asset in tool_block_assets(tool) {
            if !transcript.assets.contains_key(&asset.id) {
                want(transcript, asset.id.clone(), wanted, again);
            }
        }
        return;
    }
    let Some(message) = cell.message().filter(|message| settled(message)) else {
        return;
    };
    if message.full.is_some() {
        match chain(transcript, message) {
            Chain::Fetch(asset) => {
                want(&store.transcript, asset, wanted, again);
                return;
            }
            Chain::Done(next) => {
                store
                    .transcript
                    .update(id, |cell| cell.body = CellBody::Message(next));
            }
        }
    }
    let transcript = &store.transcript;
    let Some(message) = transcript.get(id).and_then(Cell::message) else {
        return;
    };
    if !(reads_blocks(message) || expanded) {
        return;
    }
    for asset in block_assets(message) {
        if !transcript.assets.contains_key(&asset.id) {
            want(transcript, asset.id.clone(), wanted, again);
        }
    }
}

fn want(transcript: &TranscriptSlice, asset: String, wanted: &mut Vec<String>, again: bool) {
    let state = &transcript.history;
    if !state.requested.contains(&asset)
        && !state.unavailable.contains(&asset)
        && (again || !state.evicted.contains(&asset))
        && !wanted.contains(&asset)
    {
        wanted.push(asset);
    }
}

fn send_reads(store: &mut Store, wanted: Vec<String>) -> Vec<Effect> {
    let mut effects = Vec::new();
    for asset_id in wanted {
        store.transcript.history.requested.insert(asset_id.clone());
        if let Some(effect) = store.send(Outgoing::AssetRead { asset_id }) {
            effects.push(effect);
        }
    }
    effects
}

/// The cells whose bodies may need an `asset.read`: every shown message and tool, and the read-only calls a batch row
/// stands for (the row hides them, but opening it draws each).
fn cell_ids(store: &Store) -> Vec<CellId> {
    let cells = store.transcript.cells();
    let mut ids = Vec::new();
    for index in store.transcript.visible_indices() {
        let cell = &cells[index];
        let batch = store.transcript.tool_batch(&cell.id);
        if batch.is_empty() {
            if cell.message().is_some() || cell.tool().is_some() {
                ids.push(cell.id.clone());
            }
        } else {
            ids.extend(batch.into_iter().map(|member| member.id.clone()));
        }
    }
    ids
}

fn requests(store: &mut Store, again: bool) -> Vec<Effect> {
    let mut wanted = Vec::new();
    for id in cell_ids(store) {
        cell_needs(store, &id, &mut wanted, again);
    }
    send_reads(store, wanted)
}

/// `asset.read` requests for every shown message's or expanded tool's full body, each asset once; full bodies already
/// held are resolved at once. Runs after a window, a page and an asset load.
pub fn asset_requests(store: &mut Store) -> Vec<Effect> {
    requests(store, false)
}

/// The same for one message that just started or completed.
pub fn message_requests(store: &mut Store, id: &CellId) -> Vec<Effect> {
    let mut wanted = Vec::new();
    cell_needs(store, id, &mut wanted, false);
    send_reads(store, wanted)
}

/// The same for one tool call that just completed.
pub fn tool_requests(store: &mut Store, id: &CellId) -> Vec<Effect> {
    let mut wanted = Vec::new();
    cell_needs(store, id, &mut wanted, false);
    send_reads(store, wanted)
}

/// After `ToggleExpandAll` or `ToggleCell`: the bodies an expanded cell now shows, those the byte budget evicted
/// included.
pub fn expansion_requests(store: &mut Store) -> Vec<Effect> {
    requests(store, true)
}

/// An `asset.read` answered (its payload is in `transcript.assets`): messages whose chain it completes take their
/// full form, and the next links or blocks are asked for.
pub fn on_asset_loaded(store: &mut Store, asset_id: &str) -> Vec<Effect> {
    if !store.transcript.history.requested.contains(asset_id) {
        return Vec::new();
    }
    asset_requests(store)
}

/// Whether this module asked for `asset_id` (its failure is then a marker, not a notice).
pub fn owns_asset(store: &Store, asset_id: &str) -> bool {
    store.transcript.history.requested.contains(asset_id)
}

/// An `asset.read` this module asked for failed: the host no longer has the asset. A message whose chain starts
/// there shows the unavailable marker; a block keeps its preview.
pub fn on_asset_failed(store: &mut Store, asset_id: &str) -> Vec<Effect> {
    if !owns_asset(store, asset_id) {
        return Vec::new();
    }
    store
        .transcript
        .history
        .unavailable
        .insert(asset_id.to_string());
    asset_requests(store)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::protocol::{ClientFrame, decode_host_line};
    use crate::store::transcript::TranscriptAction;
    use crate::store::{Action, reduce};

    fn page(value: Value) -> History {
        serde_json::from_value(value).unwrap_or_else(|error| panic!("page: {error}"))
    }

    fn message(id: &str, order: u64, at: f64) -> Value {
        json!({ "id": id, "role": "user", "text": id, "complete": true, "order": order, "timestamp": at,
            "content": [{ "id": "b", "type": "text", "text": id }] })
    }

    fn activity(id: &str, at: f64) -> Value {
        json!({ "id": id, "kind": "notice", "at": at, "text": id, "source": "session" })
    }

    fn live(id: &str, at: f64) -> Value {
        json!({ "id": id, "kind": "notice", "at": at, "text": id, "source": "live" })
    }

    fn load(slice: &mut TranscriptSlice, value: Value) -> Merge {
        merge_page(slice, page(value))
    }

    fn names(slice: &TranscriptSlice) -> Vec<String> {
        slice
            .cells()
            .iter()
            .map(|cell| match &cell.id {
                CellId::Message(id)
                | CellId::Tool(id)
                | CellId::Activity(id)
                | CellId::Error(id) => id.clone(),
                CellId::Local(n) => format!("local{n}"),
            })
            .collect()
    }

    #[test]
    fn a_page_prepends_dedupes_and_moves_the_cursors() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m3", 3, 30.0), message("m4", 4, 40.0)], "tools": [], "hasMore": true, "before": "m3" }),
        );
        let merge = load(
            &mut slice,
            json!({ "messages": [message("m1", 1, 10.0), message("m2", 2, 20.0), message("m3", 3, 30.0)], "tools": [],
                "before": "m1", "hasMore": false, "activities": [activity("entry:e1", 15.0)], "activityBefore": "entry:e1", "hasMoreActivities": true }),
        );
        assert_eq!(names(&slice), ["m1", "entry:e1", "m2", "m3", "m4"]);
        assert_eq!(merge.anchor, Some(CellId::Message("m3".into())));
        assert_eq!(merge.prepended, 3);
        assert_eq!(slice.history_before.as_deref(), Some("m1"));
        assert_eq!(slice.history.activity_before.as_deref(), Some("entry:e1"));
        assert!(slice.has_more_before, "older activities remain");
    }

    #[test]
    fn nothing_more_clears_the_flag_and_stops_requests() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m1", 0, 10.0)], "tools": [], "before": "m1", "hasMore": false, "hasMoreActivities": false }),
        );
        assert!(!slice.has_more_before);
        assert!(next_request(&slice).is_none());
    }

    #[test]
    fn persisted_activity_with_a_known_entry_is_not_added_twice() {
        let mut slice = TranscriptSlice::default();
        let first = json!({ "messages": [message("m1", 0, 10.0)], "tools": [], "hasMore": false, "activities": [activity("entry:e1", 20.0)] });
        load(&mut slice, first);
        let live = json!({ "id": "live-1", "kind": "notice", "at": 20.0, "text": "x", "source": "live", "entryId": "e1" });
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false, "activities": [live, activity("entry:e1", 20.0)] }),
        );
        assert_eq!(names(&slice), ["m1", "entry:e1"]);
    }

    #[test]
    fn activities_sit_by_time_among_messages_and_tools() {
        let mut slice = TranscriptSlice::default();
        let tool = json!({ "toolCallId": "t1", "toolName": "read", "text": "", "status": "completed", "order": 2, "startedAt": 25.0 });
        load(
            &mut slice,
            json!({ "messages": [message("m1", 1, 10.0), message("m3", 3, 30.0)], "tools": [tool], "hasMore": false,
                "activities": [activity("a0", 5.0), activity("a1", 12.0), activity("a1b", 12.0), activity("a2", 26.0), activity("a3", 99.0)] }),
        );
        assert_eq!(
            names(&slice),
            ["a0", "m1", "a1", "a1b", "t1", "a2", "m3", "a3"]
        );
    }

    #[test]
    fn a_second_page_re_places_activities_around_older_messages() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m5", 5, 50.0)], "tools": [], "hasMore": true, "activities": [activity("a1", 20.0)] }),
        );
        assert_eq!(names(&slice), ["a1", "m5"]);
        load(
            &mut slice,
            json!({ "messages": [message("m2", 2, 10.0), message("m3", 3, 30.0)], "tools": [], "hasMore": false }),
        );
        assert_eq!(names(&slice), ["m2", "a1", "m3", "m5"]);
    }

    fn job(id: &str, at: f64, data: &Value) -> Value {
        let mut entry = json!({ "customType": "octocode-turn", "state": "done", "ms": 9000 });
        for (key, value) in data.as_object().expect("fields") {
            entry[key] = value.clone();
        }
        json!({ "id": id, "kind": "custom", "at": at, "source": "session", "text": "Done 9s", "data": entry })
    }

    fn memory_line(id: &str, at: f64) -> Value {
        json!({ "id": id, "kind": "custom", "at": at, "source": "session", "text": "Memory tidied",
            "data": { "customType": "octocode-memory-pass" } })
    }

    fn said(id: &str, order: u64, at: f64, role: &str, text: &str) -> Value {
        json!({ "id": id, "role": role, "text": text, "complete": true, "order": order, "timestamp": at })
    }

    fn drawn(slice: &TranscriptSlice) -> Vec<String> {
        slice
            .visible()
            .map(|cell| match &cell.id {
                CellId::Message(id) | CellId::Activity(id) => id.clone(),
                other => format!("{other:?}"),
            })
            .collect()
    }

    #[test]
    fn a_compaction_leaves_no_job_line_or_memory_line_of_the_messages_it_dropped() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [said("summary", 0, 90.0, "compactionSummary", "Goal"), said("kept", 1, 50.0, "user", "go")],
                "tools": [], "hasMore": false,
                "activities": [memory_line("tidied", 1.0), job("old1", 10.0, &json!({})), job("old2", 20.0, &json!({ "open": ["B1"] })),
                    job("old3", 30.0, &json!({ "state": "failed" })), job("own", 60.0, &json!({}))] }),
        );
        assert_eq!(drawn(&slice), ["summary", "kept", "own"]);
    }

    #[test]
    fn a_job_line_returns_with_the_older_page_that_holds_its_messages() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [said("m5", 5, 50.0, "user", "next")], "tools": [], "hasMore": true,
                "activities": [job("j1", 20.0, &json!({}))] }),
        );
        assert_eq!(drawn(&slice), ["m5"]);
        load(
            &mut slice,
            json!({ "messages": [said("m1", 1, 10.0, "user", "first")], "tools": [], "hasMore": false }),
        );
        assert_eq!(drawn(&slice), ["m1", "j1", "m5"]);
    }

    #[test]
    fn a_job_that_said_nothing_adds_a_line_only_when_it_went_wrong_or_left_items_open() {
        for (data, shown) in [
            (json!({}), false),
            (json!({ "open": [] }), false),
            (json!({ "state": "failed" }), true),
            (json!({ "state": "cancelled" }), true),
            (json!({ "open": ["B1"] }), true),
        ] {
            let mut slice = TranscriptSlice::default();
            load(
                &mut slice,
                json!({ "messages": [said("m1", 1, 10.0, "assistant", "Fixed."), said("wake", 2, 30.0, "assistant", "")],
                    "tools": [], "hasMore": false,
                    "activities": [job("j1", 20.0, &json!({})), job("j2", 40.0, &data)] }),
            );
            assert_eq!(drawn(&slice).contains(&"j2".to_owned()), shown, "{data}");
            assert!(drawn(&slice).contains(&"j1".to_owned()));
        }
    }

    #[test]
    fn a_first_job_that_failed_before_any_message_keeps_its_line() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false,
                "activities": [job("ok", 10.0, &json!({})), job("bad", 20.0, &json!({ "state": "failed" }))] }),
        );
        assert_eq!(drawn(&slice), ["bad"]);
    }

    #[test]
    fn notices_and_failures_stay_above_a_compaction_summary() {
        let mut slice = TranscriptSlice::default();
        let mut failed = memory_line("failed", 2.0);
        failed["outcome"] = json!("failed");
        let notice = json!({ "id": "notice", "kind": "custom", "at": 1.0, "source": "session", "text": "Lean prompt on",
            "data": { "customType": "octocode-notice-line" } });
        load(
            &mut slice,
            json!({ "messages": [said("summary", 0, 90.0, "compactionSummary", "Goal")], "tools": [], "hasMore": false,
                "activities": [notice, failed, memory_line("tidied", 3.0)] }),
        );
        assert_eq!(drawn(&slice), ["notice", "failed", "summary"]);
    }

    #[test]
    fn a_line_of_messages_not_loaded_yet_waits_for_them() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [said("m5", 5, 50.0, "user", "next")], "tools": [], "hasMore": true,
                "activities": [memory_line("tidied", 1.0), job("bad", 20.0, &json!({ "state": "failed" }))] }),
        );
        assert_eq!(drawn(&slice), ["m5"]);
        let before = slice.structure();
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false }),
        );
        assert_eq!(drawn(&slice), ["tidied", "bad", "m5"]);
        assert_ne!(slice.structure(), before, "views rebuild");
    }

    #[test]
    fn a_memory_line_before_the_first_prompt_of_a_new_session_stays() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [said("m1", 0, 10.0, "user", "hi")], "tools": [], "hasMore": false,
                "activities": [memory_line("tidied", 1.0)] }),
        );
        assert_eq!(drawn(&slice), ["tidied", "m1"]);
    }

    #[test]
    fn an_older_activity_page_goes_before_the_newer_activities_of_the_same_place() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m1", 1, 10.0), message("m9", 9, 90.0)], "tools": [], "hasMore": false,
                "activities": [activity("a50", 50.0), activity("a60", 60.0)], "activityBefore": "a50", "hasMoreActivities": true }),
        );
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false,
                "activities": [activity("a20", 20.0), activity("a30", 30.0)], "activityBefore": "a20", "hasMoreActivities": false }),
        );
        assert_eq!(names(&slice), ["m1", "a20", "a30", "a50", "a60", "m9"]);
    }

    #[test]
    fn activities_older_than_every_message_keep_time_order_across_pages() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m5", 5, 50.0)], "tools": [], "hasMore": false,
                "activities": [activity("a5", 5.0), activity("a6", 6.0)], "hasMoreActivities": true }),
        );
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false, "activities": [activity("a3", 3.0), activity("a4", 4.0)] }),
        );
        assert_eq!(names(&slice), ["a3", "a4", "a5", "a6", "m5"]);
    }

    #[test]
    fn with_nothing_stamped_an_older_activity_page_goes_first() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false, "activities": [activity("a5", 5.0), activity("a6", 6.0)] }),
        );
        load(
            &mut slice,
            json!({ "messages": [], "tools": [], "hasMore": false, "activities": [activity("a1", 1.0), activity("a2", 2.0)] }),
        );
        assert_eq!(names(&slice), ["a1", "a2", "a5", "a6"]);
    }

    #[test]
    fn a_moved_activity_keeps_its_expansion_and_an_unmoved_one_its_revision() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m5", 5, 50.0)], "tools": [], "hasMore": true,
                "activities": [activity("a1", 20.0), activity("a9", 95.0)] }),
        );
        let a1 = CellId::Activity("a1".into());
        let a9 = CellId::Activity("a9".into());
        slice.update(&a1, |cell| cell.toggled = true);
        let a9_rev = slice.get(&a9).map(|cell| cell.rev);
        load(
            &mut slice,
            json!({ "messages": [message("m2", 2, 10.0)], "tools": [], "hasMore": false }),
        );
        assert_eq!(names(&slice), ["m2", "a1", "m5", "a9"]);
        assert_eq!(slice.get(&a1).map(|cell| cell.toggled), Some(true));
        assert_eq!(
            slice.get(&a9).map(|cell| cell.rev),
            a9_rev,
            "a cell in place is not rebuilt"
        );
    }

    #[test]
    fn a_tool_without_an_order_goes_by_its_start_time() {
        let mut slice = TranscriptSlice::default();
        let tool = json!({ "toolCallId": "t1", "toolName": "read", "text": "", "status": "completed", "startedAt": 15.0 });
        load(
            &mut slice,
            json!({ "messages": [message("m1", 1, 10.0), message("m2", 2, 20.0)], "tools": [tool], "hasMore": false }),
        );
        assert_eq!(names(&slice), ["m1", "t1", "m2"]);
    }

    #[test]
    fn requests_carry_both_cursors_and_wait_for_the_answer() {
        let mut slice = TranscriptSlice::default();
        load(
            &mut slice,
            json!({ "messages": [message("m4", 4, 40.0)], "tools": [], "hasMore": true, "activities": [activity("a9", 41.0)], "activityBefore": "a9", "hasMoreActivities": true }),
        );
        let request = next_request(&slice);
        assert!(matches!(
            &request,
            Some(Outgoing::History { before: Some(before), activity_before: Some(activity), limit: None })
                if before == "m4" && activity == "a9"
        ));
        let (before, activity) = prepare(&mut slice, "tui-1", None, None);
        assert_eq!(
            (before.as_deref(), activity.as_deref()),
            (Some("m4"), Some("a9"))
        );
        assert!(next_request(&slice).is_none(), "one request at a time");
        on_failed(&mut slice, "tui-1");
        assert!(next_request(&slice).is_some());
    }

    #[test]
    fn a_snapshot_window_starting_after_order_zero_has_older_items() {
        let mut slice = TranscriptSlice::default();
        slice.replace_wire(vec![(
            CellId::Message("m7".into()),
            Some(7),
            serde_json::from_value::<Message>(message("m7", 7, 70.0)).map_or_else(
                |error| panic!("{error}"),
                |message| CellBody::Message(Box::new(message)),
            ),
        )]);
        on_window(&mut slice, None, Some(false));
        assert!(slice.has_more_before);
        assert!(matches!(
            next_request(&slice),
            Some(Outgoing::History { before: Some(before), .. }) if before == "m7"
        ));
    }

    // -- Store level: the wire round trip --------------------------------------------------------------------

    fn host(value: Value) -> Action {
        match decode_host_line(&value.to_string()) {
            Ok(frame) => Action::Host(frame),
            Err(error) => panic!("fixture did not decode: {error}"),
        }
    }

    fn snapshot(messages: Value, activities: Value, more: bool) -> Action {
        let before = activities
            .get(0)
            .and_then(|first| first.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        host(json!({ "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": messages, "tools": [], "activities": activities,
                "activityBefore": before, "hasMoreActivities": more } }))
    }

    fn event(sequence: u64, event: Value) -> Action {
        host(json!({ "type": "event", "protocolVersion": 1,
            "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": sequence }, "at": 0, "event": event }))
    }

    /// A store after a snapshot, with the effects the snapshot produced.
    fn snapshot_store(messages: Value) -> (Store, Vec<Effect>) {
        let mut store = Store::new();
        let effects = reduce(
            &mut store,
            snapshot(messages, json!([activity("act-1", 1.0)]), true),
        );
        (store, effects)
    }

    fn frames(effects: &[Effect]) -> Vec<Value> {
        effects
            .iter()
            .filter_map(|effect| match effect {
                Effect::Send(frame) => serde_json::to_value(frame).ok(),
                _ => None,
            })
            .collect()
    }

    fn read_requests(effects: &[Effect]) -> Vec<(String, String)> {
        effects
            .iter()
            .filter_map(|effect| match effect {
                Effect::Send(ClientFrame::AssetRead { id, asset_id }) => {
                    Some((id.clone(), asset_id.clone()))
                }
                _ => None,
            })
            .collect()
    }

    fn asked_assets(effects: &[Effect]) -> Vec<String> {
        let mut ids: Vec<String> = read_requests(effects)
            .into_iter()
            .map(|(_, asset)| asset)
            .collect();
        ids.sort();
        ids
    }

    fn request_for(effects: &[Effect], asset: &str) -> String {
        read_requests(effects)
            .into_iter()
            .find_map(|(id, asked)| (asked == asset).then_some(id))
            .unwrap_or_else(|| panic!("no asset.read for {asset}"))
    }

    fn answer_asset(
        store: &mut Store,
        id: &str,
        asset: &str,
        mime: &str,
        data: &str,
    ) -> Vec<Effect> {
        reduce(
            store,
            host(json!({ "type": "response", "id": id, "ok": true, "data": {
                "asset": { "id": asset, "mimeType": mime, "size": data.len() },
                "encoding": "utf8", "data": data } })),
        )
    }

    fn text_of(store: &Store, id: &str) -> String {
        store
            .transcript
            .get(&CellId::Message(id.into()))
            .and_then(|cell| cell.message())
            .map(|message| {
                message
                    .content
                    .iter()
                    .flatten()
                    .map(ContentBlock::plain_text)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
    }

    /// The host's slim form of a large message: the whole message lives in `full`.
    #[test]
    fn expansion_covers_the_calls_a_batch_row_hides() {
        let mut store = Store::new();
        for id in ["r1", "r2", "r3"] {
            let tool: crate::protocol::Tool = serde_json::from_value(json!({
                "toolCallId": id, "toolName": "read", "status": "completed", "text": "",
                "display": { "title": "Read", "kind": "read", "blocks": [] }
            }))
            .unwrap();
            let key = store.transcript.key_after_last();
            store
                .transcript
                .upsert(CellId::Tool(id.into()), key, CellBody::Tool(Box::new(tool)));
        }
        assert_eq!(store.transcript.visible().count(), 1, "one batch row");
        let ids: Vec<String> = cell_ids(&store)
            .into_iter()
            .map(|id| format!("{id:?}"))
            .collect();
        assert_eq!(ids.len(), 3, "{ids:?}");
    }

    fn slim(id: &str, asset: &str) -> Value {
        json!({ "id": id, "role": "assistant", "text": "[Full message available]", "complete": true, "order": 4,
            "status": "completed", "timestamp": 40.0,
            "content": [{ "id": format!("{id}:full"), "type": "unsupported", "providerType": "large-message", "text": "Full message available" }],
            "full": { "id": asset, "mimeType": "application/json", "size": 99 } })
    }

    /// A reply whose long text block is a preview with its whole text in `full`.
    fn long_reply(id: &str, asset: &str, complete: bool) -> Value {
        let status = if complete { "completed" } else { "streaming" };
        json!({ "id": id, "role": "assistant", "text": "head … tail", "complete": complete, "order": 5,
            "status": status,
            "content": [{ "id": "b", "type": "text", "text": "head … tail", "full": { "id": asset, "mimeType": "text/plain", "size": 9000 } }] })
    }

    #[test]
    fn the_history_frame_carries_both_cursors_on_the_wire() {
        let (mut store, _) = snapshot_store(json!([message("m7", 7, 70.0)]));
        let effects = reduce(
            &mut store,
            Action::Send(Outgoing::History {
                before: None,
                activity_before: None,
                limit: None,
            }),
        );
        let sent = frames(&effects);
        let id = sent
            .first()
            .and_then(|frame| frame.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        assert_eq!(
            sent,
            [json!({ "type": "history", "id": id, "before": "m7", "activityBefore": "act-1" })]
        );
    }

    #[test]
    fn a_history_response_merges_through_the_reducer() {
        let (mut store, _) = snapshot_store(json!([message("m7", 7, 70.0)]));
        let effects = reduce(
            &mut store,
            Action::Send(Outgoing::History {
                before: None,
                activity_before: None,
                limit: None,
            }),
        );
        let id = effects
            .iter()
            .find_map(|effect| match effect {
                Effect::Send(ClientFrame::History { id, .. }) => Some(id.clone()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no history frame"));
        assert!(store.transcript.history.pending());
        reduce(
            &mut store,
            host(json!({ "type": "response", "id": id, "ok": true, "data": {
                "messages": [message("m5", 5, 50.0)], "tools": [], "before": "m5", "hasMore": true, "hasMoreActivities": false } })),
        );
        assert_eq!(names(&store.transcript), ["act-1", "m5", "m7"]);
        assert!(store.transcript.has_more_before);
        assert!(!store.transcript.history.pending());
        assert_eq!(store.transcript.history_before.as_deref(), Some("m5"));
    }

    #[test]
    fn a_page_answered_after_a_new_snapshot_is_dropped() {
        let (mut store, _) = snapshot_store(json!([message("m7", 7, 70.0)]));
        let effects = reduce(
            &mut store,
            Action::Send(Outgoing::History {
                before: None,
                activity_before: None,
                limit: None,
            }),
        );
        let id = effects
            .iter()
            .find_map(|effect| match effect {
                Effect::Send(ClientFrame::History { id, .. }) => Some(id.clone()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no history frame"));
        reduce(
            &mut store,
            snapshot(json!([message("m9", 9, 90.0)]), json!([]), false),
        );
        reduce(
            &mut store,
            host(json!({ "type": "response", "id": id, "ok": true, "data": {
                "messages": [message("m5", 5, 50.0)], "tools": [], "before": "m5", "hasMore": false } })),
        );
        assert_eq!(
            names(&store.transcript),
            ["m9"],
            "the page belonged to the old window"
        );
        assert!(
            store.transcript.has_more_before,
            "the new window still starts after order 0"
        );
    }

    #[test]
    fn without_an_activity_cursor_the_hosts_newest_activities_are_not_merged() {
        // A window with no activities: the request cannot name an activity cursor, so the host answers with its
        // newest activities (here a notice the client dropped as a repeat), which are not older ones.
        let mut store = Store::new();
        reduce(
            &mut store,
            snapshot(json!([message("m7", 7, 70.0)]), json!([]), false),
        );
        let effects = reduce(
            &mut store,
            Action::Send(Outgoing::History {
                before: None,
                activity_before: None,
                limit: None,
            }),
        );
        let id = effects
            .iter()
            .find_map(|effect| match effect {
                Effect::Send(ClientFrame::History {
                    id,
                    activity_before,
                    ..
                }) => {
                    assert_eq!(activity_before, &None);
                    Some(id.clone())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("no history frame"));
        reduce(
            &mut store,
            host(json!({ "type": "response", "id": id, "ok": true, "data": {
                "messages": [message("m5", 5, 50.0)], "tools": [], "before": "m5", "hasMore": false,
                "activities": [live("notice:1", 80.0)], "activityBefore": "notice:1", "hasMoreActivities": true } })),
        );
        assert_eq!(names(&store.transcript), ["m5", "m7"]);
        assert!(!store.transcript.history.more_activities);
        assert!(!store.transcript.has_more_before);
    }

    #[test]
    fn a_windows_live_activities_are_placed_by_time_too() {
        let mut store = Store::new();
        reduce(
            &mut store,
            snapshot(
                json!([message("m3", 3, 30.0), message("m4", 4, 40.0)]),
                json!([live("early", 10.0), activity("entry:e1", 35.0)]),
                false,
            ),
        );
        assert_eq!(names(&store.transcript), ["early", "m3", "entry:e1", "m4"]);
    }

    #[test]
    fn a_large_message_is_read_as_soon_as_it_arrives() {
        let (mut store, effects) = snapshot_store(json!([slim("m4", "blob-msg")]));
        let sent = frames(&effects);
        let id = request_for(&effects, "blob-msg");
        assert_eq!(
            sent,
            [json!({ "type": "asset.read", "id": id, "assetId": "blob-msg" })]
        );
        let full = json!({ "id": "m4", "role": "assistant", "text": "the whole answer", "complete": true, "status": "completed",
            "content": [{ "id": "b", "type": "text", "text": "the whole answer" }] });
        answer_asset(
            &mut store,
            &id,
            "blob-msg",
            "application/json",
            &full.to_string(),
        );
        let message = store
            .transcript
            .get(&CellId::Message("m4".into()))
            .and_then(|cell| cell.message().cloned())
            .unwrap_or_else(|| panic!("message gone"));
        assert_eq!(message.text, "the whole answer");
        assert!(message.full.is_none());
        assert_eq!(message.order, Some(4), "the preview's own fields win");
        let again = reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleExpandAll),
        );
        assert!(asked_assets(&again).is_empty(), "each asset once");
    }

    #[test]
    fn a_full_message_that_links_further_is_followed() {
        let (mut store, effects) = snapshot_store(json!([slim("m4", "outer")]));
        let id = request_for(&effects, "outer");
        // A projected message's full form may itself be the slim form of a larger message.
        let outer = json!({ "id": "m4", "role": "assistant", "text": "[Full message available]", "complete": true,
            "content": [{ "id": "m4:full", "type": "unsupported", "providerType": "large-message", "text": "Full message available" }],
            "full": { "id": "inner", "mimeType": "application/json", "size": 99 } });
        let next = answer_asset(
            &mut store,
            &id,
            "outer",
            "application/json",
            &outer.to_string(),
        );
        let inner_id = request_for(&next, "inner");
        assert!(
            text_of(&store, "m4").contains("Full message available"),
            "still waiting for the last link"
        );
        let inner = json!({ "id": "m4", "role": "assistant", "text": "all of it", "complete": true,
            "content": [{ "id": "b", "type": "text", "text": "all of it" }] });
        answer_asset(
            &mut store,
            &inner_id,
            "inner",
            "application/json",
            &inner.to_string(),
        );
        assert_eq!(text_of(&store, "m4"), "all of it");
    }

    #[test]
    fn a_missing_message_asset_leaves_the_unavailable_marker() {
        let (mut store, effects) = snapshot_store(json!([slim("m4", "blob-msg")]));
        let id = request_for(&effects, "blob-msg");
        let before = store.transcript.cells().len();
        reduce(
            &mut store,
            host(
                json!({ "type": "response", "id": id, "ok": false, "error": "Asset is not in this session" }),
            ),
        );
        assert_eq!(
            store.transcript.cells().len(),
            before,
            "no error notice for a body the host lost"
        );
        let text = text_of(&store, "m4");
        assert!(
            text.contains("[Full message unavailable: blob-msg]"),
            "{text}"
        );
    }

    fn toggle(store: &mut Store, id: &str) -> Vec<Effect> {
        reduce(
            store,
            Action::Transcript(TranscriptAction::ToggleCell(CellId::Message(id.into()))),
        )
    }

    #[test]
    fn an_evicted_body_is_read_again_when_its_cell_expands() {
        let mut store = Store::new();
        store.transcript.assets = crate::store::assets::Assets::with_budget(100);
        let mut second = long_reply("m6", "body-b", true);
        second["order"] = json!(6);
        let third = {
            let mut reply = long_reply("m7", "body-c", true);
            reply["order"] = json!(7);
            reply
        };
        let effects = reduce(
            &mut store,
            snapshot(
                json!([long_reply("m5", "body-a", true), second, third]),
                json!([]),
                false,
            ),
        );
        assert_eq!(asked_assets(&effects), ["body-a", "body-b", "body-c"]);
        let (a, b, c) = (
            request_for(&effects, "body-a"),
            request_for(&effects, "body-b"),
            request_for(&effects, "body-c"),
        );
        let big = "x".repeat(60);
        assert!(
            asked_assets(&answer_asset(&mut store, &a, "body-a", "text/plain", &big)).is_empty()
        );
        // The second body goes over the budget; the first, which nothing read meanwhile, leaves. The pass this load
        // starts does not fetch it back (it would push the second out in turn).
        let after = answer_asset(&mut store, &b, "body-b", "text/plain", &big);
        assert!(asked_assets(&after).is_empty(), "{after:?}");
        assert!(!store.transcript.assets.contains_key("body-a"));
        assert!(store.transcript.assets.contains_key("body-b"));
        let after = answer_asset(&mut store, &c, "body-c", "text/plain", &big);
        assert!(asked_assets(&after).is_empty(), "{after:?}");
        assert_eq!(store.transcript.assets.bytes(), 60);

        // Expanding a cell asks for what was evicted, once.
        let expanded = toggle(&mut store, "m5");
        assert_eq!(asked_assets(&expanded), ["body-a", "body-b"]);
        assert!(asked_assets(&toggle(&mut store, "m5")).is_empty());
        let again = request_for(&expanded, "body-a");
        answer_asset(&mut store, &again, "body-a", "text/plain", &big);
        assert_eq!(
            store
                .transcript
                .assets
                .get("body-a")
                .map(|payload| payload.data.len()),
            Some(60)
        );
    }

    fn snapshot_of(session: &str, messages: Value) -> Action {
        host(json!({ "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": session, "epoch": "e1", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": session, "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": messages, "tools": [], "activities": [] } }))
    }

    #[test]
    fn another_session_drops_what_the_old_one_fetched_and_a_reset_keeps_it() {
        let mut store = Store::new();
        let effects = reduce(
            &mut store,
            snapshot_of("s1", json!([long_reply("m5", "body-a", true)])),
        );
        let id = request_for(&effects, "body-a");
        answer_asset(&mut store, &id, "body-a", "text/plain", "the whole text");
        let cell = CellId::Message("m5".into());
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.clone(),
                run: 0,
            }),
        );
        store.transcript.mark_retried(true);
        let explicit = store.transcript.thinking_run_explicit(&cell, 0);
        assert!(explicit.is_some());

        // The same session again (a resync, a reset): the cells still refer to all of it, and nothing is read twice.
        let again = reduce(
            &mut store,
            snapshot_of("s1", json!([long_reply("m5", "body-a", true)])),
        );
        assert!(asked_assets(&again).is_empty(), "{again:?}");
        assert!(store.transcript.assets.contains_key("body-a"));
        assert!(store.transcript.retried.contains("m5"));
        assert_eq!(store.transcript.thinking_run_explicit(&cell, 0), explicit);

        // An `asset.read` of the old session is still under way when another session's snapshot arrives.
        let late = reduce(
            &mut store,
            Action::Send(Outgoing::AssetRead {
                asset_id: "late".into(),
            }),
        );
        let late = request_for(&late, "late");
        reduce(
            &mut store,
            snapshot_of("s2", json!([message("n1", 1, 10.0)])),
        );
        assert!(!store.transcript.assets.contains_key("body-a"));
        assert_eq!(store.transcript.assets.bytes(), 0);
        assert!(store.transcript.retried.is_empty());
        assert_eq!(store.transcript.thinking_run_explicit(&cell, 0), None);
        assert!(store.transcript.history.requested.is_empty());
        let cells = store.transcript.cells().len();
        answer_asset(&mut store, &late, "late", "text/plain", "old");
        assert!(!store.transcript.assets.contains_key("late"));
        assert_eq!(store.transcript.cells().len(), cells, "no notice either");
    }

    #[test]
    fn a_disconnect_forgets_the_requests_no_answer_will_come_for() {
        let (mut store, effects) = snapshot_store(json!([long_reply("m5", "body-a", true)]));
        assert_eq!(asked_assets(&effects), ["body-a"]);
        assert!(store.requests.pending() > 0);
        reduce(
            &mut store,
            Action::Disconnected {
                reason: "host closed".into(),
            },
        );
        assert_eq!(store.requests.pending(), 0);
    }

    #[test]
    fn a_long_block_is_read_once_its_message_is_final() {
        let (mut store, _) = snapshot_store(json!([message("m1", 1, 10.0)]));
        let started = reduce(
            &mut store,
            event(
                1,
                json!({ "type": "message.started", "message": long_reply("m5", "slot", false) }),
            ),
        );
        assert!(
            asked_assets(&started).is_empty(),
            "a streamed slot asset still grows"
        );
        let expanded = reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleExpandAll),
        );
        assert!(asked_assets(&expanded).is_empty(), "not even when expanded");
        let completed = reduce(
            &mut store,
            event(
                2,
                json!({ "type": "message.completed", "message": long_reply("m5", "final", true) }),
            ),
        );
        let sent = frames(&completed);
        let id = request_for(&completed, "final");
        assert_eq!(
            sent,
            [json!({ "type": "asset.read", "id": id, "assetId": "final" })]
        );
        answer_asset(&mut store, &id, "final", "text/plain", "the whole text");
        assert_eq!(
            store
                .transcript
                .assets
                .get("final")
                .map(|payload| &*payload.data),
            Some("the whole text")
        );
    }

    #[test]
    fn a_shell_output_file_is_read_only_when_its_cell_is_expanded() {
        let bash = json!({ "id": "sh1", "role": "bashExecution", "text": "$ ls", "complete": true, "order": 2, "status": "completed",
            "content": [{ "id": "c", "type": "text", "text": "$ ls" },
                { "id": "o", "type": "text", "text": "a\nb", "full": { "id": "out-file", "mimeType": "text/plain", "size": 5000000 } }] });
        let (mut store, effects) = snapshot_store(json!([bash]));
        assert!(asked_assets(&effects).is_empty());
        let toggled = reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleCell(CellId::Message("sh1".into()))),
        );
        assert_eq!(asked_assets(&toggled), ["out-file"]);
        let again = reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleCell(CellId::Message("sh1".into()))),
        );
        assert!(asked_assets(&again).is_empty());
    }

    #[test]
    fn a_page_asks_for_the_bodies_of_its_messages() {
        let (mut store, _) = snapshot_store(json!([message("m7", 7, 70.0)]));
        let effects = reduce(
            &mut store,
            Action::Send(Outgoing::History {
                before: None,
                activity_before: None,
                limit: None,
            }),
        );
        let id = effects
            .iter()
            .find_map(|effect| match effect {
                Effect::Send(ClientFrame::History { id, .. }) => Some(id.clone()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no history frame"));
        let merged = reduce(
            &mut store,
            host(json!({ "type": "response", "id": id, "ok": true, "data": {
                "messages": [slim("m4", "old-msg")], "tools": [], "before": "m4", "hasMore": false } })),
        );
        assert_eq!(asked_assets(&merged), ["old-msg"]);
    }

    #[test]
    fn an_expanded_spilled_tool_shows_loading_then_hydrates_its_full_output() {
        let spilled_tool = json!({
            "toolCallId": "t-spill",
            "toolName": "localFetch",
            "status": "completed",
            "order": 3,
            "text": "[Full tool data available]",
            "content": [{ "id": "t-spill:summary", "type": "text", "text": "[Full tool data available]" }],
            "display": {
                "title": "Read README.md",
                "blocks": [{ "type": "text", "text": "[Full tool data available]", "tone": "muted" }]
            },
            "full": { "id": "tool:t-spill:full", "mimeType": "application/json", "size": 90000 }
        });
        let mut store = Store::new();
        let initial = reduce(
            &mut store,
            host(json!({ "type": "snapshot", "protocolVersion": 1,
                "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": 0 }, "at": 0,
                "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                    "capabilities": [], "messages": [], "tools": [spilled_tool], "activities": [] } })),
        );
        // Collapsed completed tools do not eagerly read spilled bodies.
        assert!(asked_assets(&initial).is_empty());

        // Expanding the tool cell requests `asset.read` and renders `Loading full output…` with a live spinner tick.
        let toggled = reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleCell(CellId::Tool("t-spill".into()))),
        );
        let req_id = request_for(&toggled, "tool:t-spill:full");
        assert!(is_loading_asset(&store, "tool:t-spill:full"));

        let theme = crate::theme::Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        {
            let ctx =
                crate::ui::component::Ctx::new(&store, &theme, std::time::Instant::now(), 160.0);
            let cell = store
                .transcript
                .get(&CellId::Tool("t-spill".into()))
                .unwrap_or_else(|| panic!("missing tool cell"));
            let tool = cell.tool().unwrap_or_else(|| panic!("not a tool"));
            assert!(crate::ui::cells::tool::is_loading_output(cell, tool, &ctx));
            assert!(crate::ui::cells::animation(cell, &ctx).is_some());
            let rendered_lines: Vec<String> = crate::ui::cells::tool::layout(cell, tool, &ctx, 80)
                .lines
                .iter()
                .map(|line| {
                    line.spans
                        .iter()
                        .map(|s| s.content.as_ref())
                        .collect::<String>()
                })
                .collect();
            assert!(
                rendered_lines
                    .iter()
                    .any(|row| row.contains("Loading full output")),
                "expected Loading full output indicator, got {rendered_lines:?}"
            );
            assert!(
                rendered_lines
                    .iter()
                    .all(|row| !row.contains("[Full tool data available]")),
                "spilled placeholder should be replaced while loading, got {rendered_lines:?}"
            );
        }

        // Answering the outer JSON and block text hydrates the full output and clears the loading spinner.
        let full_payload = json!({
            "content": [{ "id": "c1", "type": "text", "text": "preview line", "full": { "id": "block:c1:full", "mimeType": "text/plain", "size": 4096 } }],
            "display": {
                "title": "Read README.md",
                "blocks": [{ "type": "output", "text": "preview line", "full": { "id": "block:c1:full", "mimeType": "text/plain", "size": 4096 } }]
            },
            "text": "preview line"
        });
        let next_effects = answer_asset(
            &mut store,
            &req_id,
            "tool:t-spill:full",
            "application/json",
            &full_payload.to_string(),
        );
        let block_req = request_for(&next_effects, "block:c1:full");
        assert!(is_loading_asset(&store, "block:c1:full"));
        answer_asset(
            &mut store,
            &block_req,
            "block:c1:full",
            "text/plain",
            "hydrated full output line 1\nhydrated full output line 2",
        );

        let ctx = crate::ui::component::Ctx::new(&store, &theme, std::time::Instant::now(), 320.0);
        let cell = store
            .transcript
            .get(&CellId::Tool("t-spill".into()))
            .unwrap_or_else(|| panic!("missing tool cell"));
        let tool = cell.tool().unwrap_or_else(|| panic!("not a tool"));
        assert!(!crate::ui::cells::tool::is_loading_output(cell, tool, &ctx));
        assert!(crate::ui::cells::animation(cell, &ctx).is_none());
        let hydrated_lines: Vec<String> = crate::ui::cells::tool::layout(cell, tool, &ctx, 80)
            .lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect();
        assert!(
            hydrated_lines
                .iter()
                .any(|row| row.contains("hydrated full output line 2")),
            "expected hydrated full output in layout, got {hydrated_lines:?}"
        );
    }

    #[test]
    fn a_missing_spilled_tool_asset_marks_output_unavailable() {
        let failed_tool = json!({
            "toolCallId": "t-gone",
            "toolName": "bash",
            "status": "failed",
            "order": 4,
            "text": "[Full tool data available]",
            "display": {
                "title": "Bash",
                "outcome": { "text": "exit 1", "tone": "error" },
                "blocks": [{ "type": "text", "text": "[Full tool data available]", "tone": "muted" }]
            },
            "full": { "id": "tool:t-gone:full", "mimeType": "application/json", "size": 70000 }
        });
        let (mut store, _) = snapshot_store(json!([]));
        // Failed tools show their body immediately, so `ToolCompleted` asks for `asset.read` right away.
        let effects = reduce(
            &mut store,
            event(
                1,
                json!({ "type": "tool.completed", "failed": true, "toolCallId": "t-gone", "toolName": "bash",
                "order": 4, "text": "[Full tool data available]",
                "display": failed_tool["display"], "full": failed_tool["full"] }),
            ),
        );
        let req_id = request_for(&effects, "tool:t-gone:full");
        reduce(
            &mut store,
            host(json!({ "type": "response", "id": req_id, "ok": false, "error": "gone" })),
        );
        let tool = store
            .transcript
            .get(&CellId::Tool("t-gone".into()))
            .and_then(Cell::tool)
            .unwrap_or_else(|| panic!("missing tool"));
        assert!(tool.data.full.is_none());
        assert_eq!(
            tool.text,
            "[Full tool output unavailable: tool:t-gone:full]"
        );
    }
}
