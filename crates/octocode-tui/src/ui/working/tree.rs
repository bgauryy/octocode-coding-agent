//! The live activity tree: a running call the transcript shows no card for (one made inside another call) gets a row
//! above the status, nested under its parent, with its own spinner and elapsed time. A call with a card is not repeated
//! here, except to a screen reader. The tree is derived from the transcript's running tool cells, takes no rows when
//! nothing runs, and ticks only to turn the clock each second (and the spinner while motion is allowed).

use std::borrow::Cow;
use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use super::flash::{self, Flash};
use super::{decor_moves, plain_tool_words, rising_wait, spinner_span};
use crate::protocol::{ChecklistItem, ChecklistKind, Phase, Tool, ToolStatus, UiState};
use crate::store::transcript::CellBody;
use crate::text::{format_duration, str_width, truncate_line};
use crate::theme::Token;
use crate::theme::effects::state_token;
use crate::theme::glyphs::{self, Family};
use crate::ui::component::Ctx;
use crate::ui::design::{self, space};

/// Rows the running-tool tree takes at most, its overflow line included.
const MAX_ROWS: usize = 6;
/// Item rows the checklist takes at most under its header, its overflow summary included.
const MAX_ITEM_ROWS: usize = 7;
/// Half a pulse beat of a running row.
const PULSE_HALF_MS: f64 = 500.0;

struct Node<'a> {
    depth: usize,
    tool: &'a Tool,
}

/// Whether the session is actively running or waiting on background children/jobs (rows persist while background
/// children run even after the main stream ends).
fn active_work(ctx: &Ctx<'_>) -> bool {
    let session = &ctx.store.session;
    session.streaming
        || session.lists_background_work()
        || matches!(session.phase, Some(Phase::Working(_)))
}

/// Whether the agents widget below the editor lists subagents: it is then their only place, so the rows above the
/// editor leave them out.
pub(super) fn agents_widget_shows(ctx: &Ctx<'_>) -> bool {
    ctx.store
        .status
        .agents_widget
        .as_ref()
        .is_some_and(|widget| !widget.rows.is_empty())
}

/// Live task checklist items (active backlog steps and active/recent subagents) while work is active; subagents are
/// left to the agents widget while it shows.
pub(super) fn checklist_items<'a>(ctx: &'a Ctx<'_>) -> Cow<'a, [ChecklistItem]> {
    if !active_work(ctx) {
        return Cow::Borrowed(&[]);
    }
    let all = &ctx.store.session.footer.state.checklist;
    if agents_widget_shows(ctx) && all.iter().any(|item| item.kind == ChecklistKind::Subagent) {
        return Cow::Owned(
            all.iter()
                .filter(|item| item.kind != ChecklistKind::Subagent)
                .cloned()
                .collect(),
        );
    }
    Cow::Borrowed(all)
}

fn push_descendants<'a>(
    parent_id: &str,
    depth: usize,
    running: &[&'a Tool],
    visited: &mut Vec<usize>,
    out: &mut Vec<Node<'a>>,
) {
    for (idx, tool) in running.iter().enumerate() {
        if visited.contains(&idx) {
            continue;
        }
        if tool.data.parent_tool_call_id.as_deref() == Some(parent_id) {
            visited.push(idx);
            out.push(Node { depth, tool });
            push_descendants(&tool.tool_call_id, depth + 1, running, visited, out);
        }
    }
}

/// Whether the transcript draws a card for this call: it draws none for a call made inside another.
fn has_card(tool: &Tool) -> bool {
    tool.data.parent_tool_call_id.is_none()
}

/// The running tools in display order: each root, then its running descendants recursively. A root with a card is here
/// only to head its descendants; a screen reader, which hears these rows as announcements, gets every root once a
/// subagent or 2+ tools run. While the agents widget shows, top-level `agent` calls and their subtrees are its rows,
/// not the tree's.
fn nodes<'a>(ctx: &Ctx<'a>) -> Vec<Node<'a>> {
    let mut out = running_nodes(ctx);
    if agents_widget_shows(ctx) {
        let mut in_agent = false;
        out.retain(|node| {
            if node.depth == 0 {
                in_agent = node.tool.tool_name == "agent";
            }
            !in_agent
        });
        // One tool left beside the agents is the working line's own words.
        if let [only] = out.as_slice()
            && has_card(only.tool)
        {
            out.clear();
        }
    }
    out
}

fn running_nodes<'a>(ctx: &Ctx<'a>) -> Vec<Node<'a>> {
    if !active_work(ctx) {
        return Vec::new();
    }
    let running: Vec<&Tool> = ctx
        .store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| match &cell.body {
            CellBody::Tool(tool) if tool.status == ToolStatus::Running => Some(&**tool),
            _ => None,
        })
        .collect();
    let parent_runs = |tool: &Tool| {
        tool.data
            .parent_tool_call_id
            .as_deref()
            .is_some_and(|id| running.iter().any(|other| other.tool_call_id == id))
    };
    let announce_all = ctx.screen_reader
        && (running.len() > 1 || running.iter().any(|tool| tool.tool_name == "agent"));
    let mut visited = Vec::with_capacity(running.len());
    let mut out = Vec::with_capacity(running.len());
    for (idx, root) in running.iter().enumerate() {
        if visited.contains(&idx) || parent_runs(root) {
            continue;
        }
        visited.push(idx);
        out.push(Node {
            depth: 0,
            tool: root,
        });
        let head = out.len();
        push_descendants(&root.tool_call_id, 1, &running, &mut visited, &mut out);
        if out.len() == head && has_card(root) && !announce_all {
            out.pop();
        }
    }
    out
}

/// The rows below the working line: the checklist's item rows (its header is the working line), else the tree.
pub fn height(ctx: &Ctx<'_>) -> u16 {
    let checklist = checklist_items(ctx);
    if !checklist.is_empty() {
        return u16::try_from(checklist.len().min(MAX_ITEM_ROWS)).unwrap_or(0);
    }
    u16::try_from(nodes(ctx).len().min(MAX_ROWS)).unwrap_or(0)
}

fn elapsed_since(started_at: Option<f64>, ctx: &Ctx<'_>) -> Option<Duration> {
    let ms = ctx.wall_ms - started_at?;
    (ms.is_finite() && ms >= 0.0).then(|| Duration::from_millis(ms as u64))
}

fn elapsed(tool: &Tool, ctx: &Ctx<'_>) -> Option<Duration> {
    elapsed_since(tool.data.started_at, ctx)
}

/// A checklist row's mark (`design.rs`, spinner and mark rule): a running subagent spins the orbit; a running
/// step holds the still running light; every other state draws its outcome mark in its state colour.
fn item_mark(item: &ChecklistItem, ctx: &Ctx<'_>) -> Span<'static> {
    let state = &item.state;
    let token = state_token(state);
    let set = glyphs::set();
    match state {
        UiState::Running if item.kind == ChecklistKind::Subagent && decor_moves(ctx) => {
            spinner_span(ctx, token, Family::Orbit)
        }
        UiState::Running => {
            // Not the finished light `●`: only its colour would tell the two apart.
            Span::styled(set.light(state), pulse_style(ctx, token))
        }
        UiState::Done => {
            let style = match flash::of(ctx, &item.id) {
                Some(Flash::Bright) => ctx.theme.bold(token),
                _ => ctx.theme.style(token),
            };
            Span::styled(set.state(state).to_string(), style)
        }
        _ => Span::styled(set.state(state).to_string(), ctx.theme.style(token)),
    }
}

/// Cells of the header's progress bar.
const BAR_CELLS: usize = 8;

/// The header's progress bar: done steps fill it in the success colour, the step in progress is one accent cell that
/// shimmers while decoration moves, the rest is dim. Empty when no step counts.
pub(super) fn progress_bar(ctx: &Ctx<'_>, items: &[ChecklistItem]) -> Vec<Span<'static>> {
    let steps: Vec<&ChecklistItem> = items
        .iter()
        .filter(|item| counted(item, ChecklistKind::Step))
        .collect();
    if steps.is_empty() {
        return Vec::new();
    }
    let done = steps
        .iter()
        .filter(|item| item.state == UiState::Done)
        .count();
    let active = steps.iter().any(|item| item.state == UiState::Running);
    let filled = done * BAR_CELLS / steps.len();
    let set = glyphs::set();
    let (full, live, rest) = if set.is_ascii() {
        (set.bar_full, "=", set.bar_empty)
    } else {
        (set.bar_full, set.bar_full, set.bar_empty)
    };
    let mut spans = Vec::new();
    for cell in 0..BAR_CELLS {
        let span = if cell < filled {
            Span::styled(full, ctx.theme.style(Token::Success))
        } else if cell == filled && active {
            Span::styled(live, pulse_style(ctx, Token::Running))
        } else {
            Span::styled(rest, ctx.theme.style(Token::Dim))
        };
        spans.push(span);
    }
    spans
}

/// Whether the live pulse is in its bright half (two beats a second); always bright while decoration is still.
pub(super) fn pulse_bright(ctx: &Ctx<'_>) -> bool {
    !decor_moves(ctx) || ((ctx.wall_ms / PULSE_HALF_MS) as u64).is_multiple_of(2)
}

/// A running row's mark style: bold while the pulse is bright, plain in its dim half.
fn pulse_style(ctx: &Ctx<'_>, token: Token) -> ratatui::style::Style {
    if pulse_bright(ctx) {
        ctx.theme.bold(token)
    } else {
        ctx.theme.style(token)
    }
}

/// A checklist row's label style: a running row is bold (and pulses while decoration moves), a freshly done one
/// flashes, the rest take [`label_token`].
fn label_style(ctx: &Ctx<'_>, item: &ChecklistItem) -> ratatui::style::Style {
    match item.state {
        UiState::Running => ctx.theme.bold(Token::Text),
        UiState::Done => match flash::of(ctx, &item.id) {
            Some(Flash::Bright) => ctx.theme.bold(Token::Success),
            Some(Flash::Settling) => ctx.theme.style(Token::Success),
            None => ctx.theme.style(Token::Dim),
        },
        _ => ctx.theme.style(label_token(&item.state)),
    }
}

/// A checklist row's label colour: active rows read as text, done ones recede, stopped and pending ones stay muted.
fn label_token(state: &UiState) -> Token {
    match state {
        UiState::Running | UiState::Waiting | UiState::Failed => Token::Text,
        UiState::Done => Token::Dim,
        UiState::Stopped | UiState::Pending | UiState::Other(_) => Token::Muted,
    }
}

/// Whether a row counts toward its kind's total: a stopped (dropped) row counts in neither.
fn counted(item: &ChecklistItem, kind: ChecklistKind) -> bool {
    item.kind == kind && item.state != UiState::Stopped
}

/// `Plan N/M`, the subagents' `Agents N active` / `Agents A/B done`, or both joined: steps and subagents are counted
/// apart and a stopped row is in neither denominator. `None` when nothing counts.
pub(super) fn checklist_counts(items: &[ChecklistItem]) -> Option<String> {
    let tally = |kind: ChecklistKind| {
        let total = items.iter().filter(|item| counted(item, kind)).count();
        let done = items
            .iter()
            .filter(|item| counted(item, kind) && item.state == UiState::Done)
            .count();
        (done, total)
    };
    let (steps_done, steps) = tally(ChecklistKind::Step);
    let (agents_done, agents) = tally(ChecklistKind::Subagent);
    let steps_text = (steps > 0).then(|| format!("Plan {steps_done}/{steps}"));
    let agents_text = match (agents_done, agents) {
        (_, 0) => None,
        (0, _) => Some(format!("Agents {agents} active")),
        (done, total) if done == total => Some(format!("Agents {total} done")),
        (done, total) => Some(format!("Agents {done}/{total} done")),
    };
    match (steps_text, agents_text) {
        (Some(steps), Some(agents)) => Some(format!("{steps}{}{agents}", glyphs::set().sep)),
        (steps, agents) => steps.or(agents),
    }
}

/// The row the run is on: the first running row, else the first waiting, else the first pending.
fn current_item(items: &[ChecklistItem]) -> Option<&ChecklistItem> {
    [UiState::Running, UiState::Waiting, UiState::Pending]
        .iter()
        .find_map(|state| items.iter().find(|item| item.state == *state))
}

/// The current row's action words: a step's label; a subagent's live tool activity, or its label without one.
pub(super) fn checklist_action(items: &[ChecklistItem]) -> Option<&str> {
    let item = current_item(items)?;
    let detail = item.detail.as_deref().filter(|detail| !detail.is_empty());
    Some(match (item.kind, detail) {
        (ChecklistKind::Subagent, Some(detail)) => detail,
        _ => item.label.as_str(),
    })
}

/// The order rows claim the capped slots: running, waiting and failed rows first, then pending rows in list order
/// (the next ones), then finished rows newest first.
fn priority(item: &ChecklistItem) -> u8 {
    match item.state {
        UiState::Running | UiState::Waiting | UiState::Failed => 0,
        UiState::Pending | UiState::Other(_) => 1,
        UiState::Done | UiState::Stopped => 2,
    }
}

/// The indices of the rows shown, in list order: every row when they fit, else the overflow summary takes the last
/// slot and the rest go by [`priority`].
fn visible_indices(items: &[ChecklistItem]) -> Vec<usize> {
    if items.len() <= MAX_ITEM_ROWS {
        return (0..items.len()).collect();
    }
    let slots = MAX_ITEM_ROWS - 1;
    let mut ranked: Vec<usize> = (0..items.len()).collect();
    ranked.sort_by_key(|&at| {
        let rank = priority(&items[at]);
        // Finished rows: the newest (last in the list) first; others keep list order.
        let order = if rank == 2 { items.len() - at } else { at };
        (rank, order)
    });
    let mut shown: Vec<usize> = ranked.into_iter().take(slots).collect();
    shown.sort_unstable();
    shown
}

/// `+3 done · +1 pending`: what the cap hid, by state.
fn overflow_text(items: &[ChecklistItem], shown: &[usize]) -> String {
    let mut tally: Vec<(&str, usize)> = Vec::new();
    for (at, item) in items.iter().enumerate() {
        if shown.binary_search(&at).is_ok() {
            continue;
        }
        let word = match item.state {
            UiState::Running | UiState::Waiting => "active",
            UiState::Failed => "failed",
            UiState::Pending | UiState::Other(_) => "pending",
            UiState::Done => "done",
            UiState::Stopped => "stopped",
        };
        match tally.iter_mut().find(|(seen, _)| *seen == word) {
            Some((_, count)) => *count += 1,
            None => tally.push((word, 1)),
        }
    }
    tally.sort_by_key(|(word, _)| {
        ["active", "failed", "done", "pending", "stopped"]
            .iter()
            .position(|known| known == word)
    });
    tally
        .iter()
        .map(|(word, count)| format!("+{count} {word}"))
        .collect::<Vec<_>>()
        .join(glyphs::set().sep)
}

/// One checklist row, its mark under the title: ` ✓ <label> · <detail>`, and a live row's time in the right column; the
/// label clips before the time.
fn item_line(ctx: &Ctx<'_>, item: &ChecklistItem, width: usize) -> Line<'static> {
    let mark = item_mark(item, ctx);
    let width = width.saturating_sub(space::PAD);
    let clock = matches!(item.state, UiState::Running | UiState::Waiting)
        .then(|| elapsed_since(item.started_at, ctx).map(format_duration))
        .flatten();
    let room = clock
        .as_deref()
        .map_or(width, |clock| design::beside(clock, width))
        .saturating_sub(space::PAD + str_width(&mark.content) + 1);
    let text = match item.detail.as_deref().filter(|detail| !detail.is_empty()) {
        Some(detail) => format!("{}{}{detail}", item.label, glyphs::set().sep),
        None => item.label.clone(),
    };
    let spans = vec![
        Span::raw(" ".repeat(space::PAD)),
        mark,
        Span::raw(" "),
        Span::styled(
            crate::text::truncate(&text, room).into_owned(),
            label_style(ctx, item),
        ),
    ];
    let spans = design::with_time(ctx, spans, clock.as_deref(), width);
    truncate_line(&Line::from(spans), width)
}

/// The overflow summary row, aligned with the item rows.
fn overflow_line(ctx: &Ctx<'_>, text: &str, width: usize) -> Line<'static> {
    let line = Line::from(Span::styled(
        format!("{}{text}", " ".repeat(space::PAD)),
        ctx.theme.style(Token::Dim),
    ));
    truncate_line(&line, width)
}

/// The checklist's rows under the working line (which carries its counts, action and clock): the rows the cap
/// keeps by [`priority`], in list order, then the overflow summary.
fn render_checklist(ctx: &Ctx<'_>, items: &[ChecklistItem], area: Rect, buf: &mut Buffer) {
    flash::observe(ctx, items);
    if area.width == 0 || area.height == 0 {
        return;
    }
    let width = usize::from(area.width);
    let shown = visible_indices(items);
    let overflow = shown.len() < items.len();
    let mut lines: Vec<Line<'static>> = shown
        .iter()
        .map(|&at| item_line(ctx, &items[at], width))
        .collect();
    if overflow {
        lines.push(overflow_line(ctx, &overflow_text(items, &shown), width));
    }
    for (row, line) in lines.iter().enumerate() {
        let Ok(offset) = u16::try_from(row) else {
            break;
        };
        if offset >= area.height {
            break;
        }
        buf.set_line(area.x, area.y + offset, line, area.width);
    }
}

/// A running tool row's words: they pulse between text and muted while decoration moves; others stay muted.
fn tool_words_style(ctx: &Ctx<'_>, state: &UiState) -> ratatui::style::Style {
    if *state == UiState::Running && decor_moves(ctx) && pulse_bright(ctx) {
        ctx.theme.style(Token::Text)
    } else {
        ctx.theme.style(Token::Muted)
    }
}

pub fn render(ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
    let checklist = checklist_items(ctx);
    if !checklist.is_empty() {
        render_checklist(ctx, &checklist, area, buf);
        return;
    }
    let all = nodes(ctx);
    let hidden = all.len().saturating_sub(MAX_ROWS - 1);
    let shown = if all.len() > MAX_ROWS {
        MAX_ROWS - 1
    } else {
        all.len()
    };
    let width = usize::from(area.width);
    for (row, node) in all.iter().take(shown).enumerate() {
        let Ok(offset) = u16::try_from(row) else {
            break;
        };
        if offset >= area.height {
            break;
        }
        let state = crate::ui::cells::tool::shown_state(node.tool, ctx);
        let mark = if state == UiState::Running && decor_moves(ctx) {
            spinner_span(ctx, state_token(&state), Family::Braille)
        } else {
            Span::styled(
                glyphs::set().light(&state).to_string(),
                ctx.theme.style(state_token(&state)),
            )
        };
        let clock = elapsed(node.tool, ctx)
            .map(format_duration)
            .unwrap_or_default();
        // Narrow terminals clamp deep trees shallower so tool words and the clock keep their room.
        let max_depth = if width < 72 { 2 } else { 4 };
        let lead = space::PAD + node.depth.min(max_depth) * space::INDENT;
        let mark_w = str_width(&mark.content) + 1;
        let clock_w = str_width(&clock) + 1;
        let room = width.saturating_sub(lead + mark_w + clock_w);
        let plain = plain_tool_words(node.tool);
        let full_words = if node.depth > max_depth {
            format!("{} {plain}", glyphs::set().arrow_right)
        } else {
            plain
        };
        let words = crate::text::truncate(&full_words, room).into_owned();
        let pad = width.saturating_sub(lead + mark_w + str_width(&words) + clock_w);
        let line = Line::from(vec![
            Span::raw(" ".repeat(lead)),
            mark,
            Span::raw(" "),
            Span::styled(words, tool_words_style(ctx, &state)),
            Span::raw(" ".repeat(pad)),
            Span::styled(clock, ctx.theme.style(crate::theme::Token::Dim)),
        ]);
        buf.set_line(
            area.x,
            area.y + offset,
            &truncate_line(&line, width),
            area.width,
        );
    }
    if all.len() > MAX_ROWS {
        let offset = u16::try_from(shown).unwrap_or(0);
        if offset < area.height {
            let text = format!("{}+{hidden} more running", " ".repeat(space::PAD));
            let line = Line::from(Span::styled(
                text,
                ctx.theme.style(crate::theme::Token::Dim),
            ));
            buf.set_line(
                area.x,
                area.y + offset,
                &truncate_line(&line, width),
                area.width,
            );
        }
    }
}

/// The next redraw the tree/checklist needs: the soonest clock turn of any row, and the spinner step while motion is allowed.
pub fn next_frame_in(ctx: &Ctx<'_>) -> Option<Duration> {
    let checklist = checklist_items(ctx);
    if !checklist.is_empty() {
        flash::observe(ctx, &checklist);
        let shown = visible_indices(&checklist);
        let mut spins_orbit = false;
        let mut pulses_step = false;
        let mut clock_wait: Option<Duration> = None;
        let mut want_clock = |delay: Duration| {
            clock_wait = Some(clock_wait.map_or(delay, |current| current.min(delay)));
        };
        for &idx in &shown {
            let item = &checklist[idx];
            if item.state == UiState::Running {
                if item.kind == ChecklistKind::Subagent {
                    spins_orbit = true;
                } else {
                    pulses_step = true;
                }
            }
            if matches!(item.state, UiState::Running | UiState::Waiting)
                && let Some(time) = elapsed_since(item.started_at, ctx)
            {
                want_clock(rising_wait(time.as_secs_f64() * 1000.0));
            }
        }
        let moving = (spins_orbit || pulses_step) && decor_moves(ctx);
        let mut next: Option<Duration> = clock_wait.map(|wait| {
            if spins_orbit && decor_moves(ctx) {
                super::motion::snap_clock_to_motion(ctx.wall_ms, wait, ctx.focused)
            } else {
                wait
            }
        });
        if moving {
            let base_interval = if spins_orbit {
                Family::Orbit.interval()
            } else {
                Duration::from_millis(PULSE_HALF_MS as u64)
            };
            let step = glyphs::next_step(
                ctx.wall_ms,
                glyphs::session_decor_every(
                    ctx.focused,
                    ctx.store.session.background_only(),
                    base_interval,
                ),
            );
            next = Some(next.map_or(step, |current| current.min(step)));
        }
        if let Some(settle) = flash::next_frame_in(ctx) {
            next = Some(next.map_or(settle, |current| current.min(settle)));
        }
        return next;
    }
    let all = nodes(ctx);
    if all.is_empty() {
        return None;
    }
    let shown = if all.len() > MAX_ROWS {
        MAX_ROWS - 1
    } else {
        all.len()
    };
    let mut spins = false;
    let mut clock_wait: Option<Duration> = None;
    for node in all.iter().take(shown) {
        if crate::ui::cells::tool::shown_state(node.tool, ctx) == UiState::Running {
            spins = true;
        }
        if let Some(time) = elapsed(node.tool, ctx) {
            let delay = rising_wait(time.as_secs_f64() * 1000.0);
            clock_wait = Some(clock_wait.map_or(delay, |current| current.min(delay)));
        }
    }
    if spins && decor_moves(ctx) {
        return Some(glyphs::next_step(
            ctx.wall_ms,
            glyphs::session_decor_every(
                ctx.focused,
                ctx.store.session.background_only(),
                Family::Braille.interval(),
            ),
        ));
    }
    clock_wait
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::store::Store;
    use crate::store::transcript::{CellBody, CellId, SortKey};
    use crate::theme::{ColorMode, Theme};

    fn tool(value: serde_json::Value) -> CellBody {
        let tool: Tool = serde_json::from_value(value).unwrap_or_else(|error| panic!("{error}"));
        CellBody::Tool(Box::new(tool))
    }

    /// A tool still waiting for approval shows its cell's `◇`, not a spinner.
    #[test]
    fn a_waiting_tool_row_shows_the_waiting_light() {
        let mut store = Store::new();
        store.session.streaming = true;
        for (at, value) in [
            serde_json::json!({"toolCallId":"a","toolName":"agent","status":"running","text":""}),
            serde_json::json!({"toolCallId":"b","toolName":"bash","status":"running","startedAt":1.0,
                "parentToolCallId":"a","text":""}),
        ]
        .into_iter()
        .enumerate()
        {
            let id = CellId::Tool(value["toolCallId"].as_str().unwrap_or("").to_string());
            store
                .transcript
                .upsert(id, SortKey::activity(at as u64), tool(value));
        }
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        let area = Rect::new(0, 0, 40, 2);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        assert_eq!(buf[(1, 0)].symbol(), "◇");
        assert_eq!(
            buf[(1, 0)].fg,
            theme
                .style(state_token(&UiState::Waiting))
                .fg
                .unwrap_or_default()
        );
        assert_ne!(buf[(3, 1)].symbol(), "◇");
    }

    fn row_text(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    fn step(id: &str, label: &str, state: UiState) -> ChecklistItem {
        ChecklistItem {
            id: id.to_string(),
            label: label.to_string(),
            state,
            kind: crate::protocol::ChecklistKind::Step,
            detail: None,
            started_at: None,
        }
    }

    fn agent(id: &str, label: &str, state: UiState, detail: Option<&str>) -> ChecklistItem {
        ChecklistItem {
            kind: ChecklistKind::Subagent,
            detail: detail.map(str::to_string),
            started_at: Some(1000.0),
            ..step(id, label, state)
        }
    }

    /// Every row's mark sits in the title's column and takes its state colour (`design.rs`, spinner and mark rule); a
    /// live row's time ends one cell inside the edge, as every pinned row's does.
    #[test]
    fn checklist_rows_sit_on_the_grid_with_state_marks() {
        let mut store = Store::new();
        store.session.streaming = true;
        store.session.footer.state.checklist = vec![
            step("T1", "Inspect diff", UiState::Done),
            ChecklistItem {
                detail: Some("B602".to_string()),
                started_at: Some(2000.0),
                ..step("T2", "Implement checklist", UiState::Running)
            },
            step("T3", "Wait for approval", UiState::Waiting),
            step("T4", "Broken check", UiState::Failed),
            step("T5", "Cancelled task", UiState::Stopped),
            step("T6", "Later", UiState::Pending),
        ];
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        ctx.reduced_motion = true;
        assert_eq!(height(&ctx), 6);

        let area = Rect::new(0, 0, 60, 6);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);

        assert_eq!(row_text(&buf, 0), " ✓ Inspect diff");
        assert_eq!(
            row_text(&buf, 1),
            format!("{:<57}3s", " ◐ Implement checklist · B602")
        );
        assert_eq!(row_text(&buf, 5), " ○ Later");
        let expected: [(u16, &str, UiState, Token); 6] = [
            (0, "✓", UiState::Done, Token::Dim),
            (1, "◐", UiState::Running, Token::Text),
            (2, "◇", UiState::Waiting, Token::Text),
            (3, "✗", UiState::Failed, Token::Text),
            (4, "⊘", UiState::Stopped, Token::Muted),
            (5, "○", UiState::Pending, Token::Muted),
        ];
        for (row, glyph, state, label) in expected {
            assert_eq!(buf[(1, row)].symbol(), glyph, "mark col on row {row}");
            assert_eq!(
                buf[(1, row)].fg,
                theme.style(state_token(&state)).fg.unwrap_or_default(),
                "mark colour for {state:?} on row {row}"
            );
            assert_eq!(
                buf[(3, row)].fg,
                theme.style(label).fg.unwrap_or_default(),
                "label colour for {state:?} on row {row}"
            );
        }
    }

    /// C1: past the cap, running steps and subagents are never hidden behind old done steps; the newest done rows
    /// fill what is left and the summary names what the cap hid.
    #[test]
    fn the_cap_keeps_active_rows_and_summarises_the_rest() {
        let mut store = Store::new();
        store.session.streaming = true;
        let mut items: Vec<ChecklistItem> = (1..=6)
            .map(|n| step(&format!("T{n}"), &format!("Step {n}"), UiState::Done))
            .collect();
        items.push(step("T7", "Run release gates", UiState::Running));
        items.push(step("T8", "Write report", UiState::Pending));
        items.push(agent(
            "bold-lynx",
            "bold-lynx",
            UiState::Running,
            Some("Audit TS theme"),
        ));
        store.session.footer.state.checklist = items;
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 13_000.0);
        ctx.reduced_motion = true;
        assert_eq!(height(&ctx), MAX_ITEM_ROWS as u16);

        let area = Rect::new(0, 0, 60, MAX_ITEM_ROWS as u16);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        let rows: Vec<String> = (0..area.height).map(|y| row_text(&buf, y)).collect();
        assert_eq!(
            rows,
            [
                " ✓ Step 4".to_string(),
                " ✓ Step 5".to_string(),
                " ✓ Step 6".to_string(),
                " ◐ Run release gates".to_string(),
                " ○ Write report".to_string(),
                format!("{:<56}12s", " ◐ bold-lynx · Audit TS theme"),
                " +3 done".to_string(),
            ]
        );

        // Pending rows beyond the slots are summarised too.
        let mut store = Store::new();
        store.session.streaming = true;
        let mut items = vec![step("T1", "Old", UiState::Done)];
        items.extend(
            (2..=9).map(|n| step(&format!("T{n}"), &format!("Next {n}"), UiState::Pending)),
        );
        items.push(step("T10", "Broken", UiState::Failed));
        store.session.footer.state.checklist = items;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        assert!(
            row_text(&buf, 5).contains("✗ Broken"),
            "{:?}",
            row_text(&buf, 5)
        );
        assert_eq!(row_text(&buf, 6), " +1 done · +3 pending");
    }

    /// C3: steps and subagents are counted apart; stopped (dropped) rows are in neither denominator.
    #[test]
    fn counts_keep_steps_and_agents_apart_and_drop_stopped_rows() {
        let steps = vec![
            step("T1", "a", UiState::Done),
            step("T2", "b", UiState::Done),
            step("T3", "c", UiState::Running),
            step("T4", "dropped", UiState::Stopped),
        ];
        assert_eq!(checklist_counts(&steps).as_deref(), Some("Plan 2/3"));
        let mut both = steps.clone();
        both.push(agent("a1", "a1", UiState::Done, None));
        both.push(agent("a2", "a2", UiState::Running, None));
        both.push(agent("a3", "a3", UiState::Stopped, None));
        assert_eq!(
            checklist_counts(&both).as_deref(),
            Some("Plan 2/3 · Agents 1/2 done")
        );
        let agents: Vec<ChecklistItem> = ["a1", "a2", "a3", "a4"]
            .iter()
            .map(|id| agent(id, id, UiState::Running, Some("read")))
            .collect();
        assert_eq!(
            checklist_counts(&agents).as_deref(),
            Some("Agents 4 active")
        );
        let mut finished = agents.clone();
        for item in &mut finished {
            item.state = UiState::Done;
        }
        assert_eq!(
            checklist_counts(&finished).as_deref(),
            Some("Agents 4 done")
        );
        assert_eq!(checklist_counts(&[step("T1", "x", UiState::Stopped)]), None);
    }

    /// The action a checklist names: a step's label, never its detail; a subagent's live activity.
    #[test]
    fn the_action_is_a_steps_label_or_a_subagents_activity() {
        let running_step = ChecklistItem {
            detail: Some("B602".to_string()),
            ..step("T1", "Implement", UiState::Running)
        };
        assert_eq!(checklist_action(&[running_step]), Some("Implement"));
        let live = agent("a1", "bold-lynx", UiState::Running, Some("Reading a.rs"));
        assert_eq!(checklist_action(&[live]), Some("Reading a.rs"));
        let quiet = agent("a1", "bold-lynx", UiState::Running, None);
        assert_eq!(checklist_action(&[quiet]), Some("bold-lynx"));
    }

    #[test]
    fn checklist_persists_while_background_children_run_after_stream_ends() {
        let mut store = Store::new();
        store.session.streaming = false;
        store.session.phase = Some(Phase::Waiting(crate::protocol::PhaseWaiting {
            agents: 1,
            bash: 0,
            external: 0,
            queued: 0,
            names: None,
            words: None,
        }));
        store.session.footer.state.checklist = vec![ChecklistItem {
            id: "sub-1".to_string(),
            label: "sub-1: audit renderer".to_string(),
            state: UiState::Running,
            kind: crate::protocol::ChecklistKind::Subagent,
            detail: Some("read".to_string()),
            started_at: Some(1000.0),
        }];
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 4000.0);
        assert!(store.session.lists_background_work());
        assert_eq!(height(&ctx), 1);

        let area = Rect::new(0, 0, 60, 1);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        assert!(row_text(&buf, 0).contains("sub-1: audit renderer"));

        // Once the background work finishes and the session is idle, checklist takes 0 rows.
        store.session.phase = Some(Phase::Done(crate::protocol::NoFields {}));
        let idle_ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        assert_eq!(height(&idle_ctx), 0);
    }

    #[test]
    fn nested_calls_render_to_depth_two_and_parallel_tools_with_cards_do_not() {
        let mut store = Store::new();
        store.session.streaming = true;
        for (at, value) in [
            serde_json::json!({
                "toolCallId": "r1",
                "toolName": "agent",
                "status": "running",
                "startedAt": 1000.0,
                "text": "",
                "display": { "title": "RootAgent", "blocks": [] }
            }),
            serde_json::json!({
                "toolCallId": "d1",
                "parentToolCallId": "r1",
                "toolName": "agent",
                "status": "running",
                "startedAt": 1100.0,
                "text": "",
                "display": { "title": "ChildAgent", "blocks": [] }
            }),
            serde_json::json!({
                "toolCallId": "d2",
                "parentToolCallId": "d1",
                "toolName": "bash",
                "status": "running",
                "startedAt": 1200.0,
                "text": "",
                "display": { "title": "DeepBash", "blocks": [] }
            }),
        ]
        .into_iter()
        .enumerate()
        {
            let id = CellId::Tool(value["toolCallId"].as_str().unwrap_or("").to_string());
            store
                .transcript
                .upsert(id, SortKey::activity(at as u64), tool(value));
        }
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 2000.0);
        let tree_nodes = nodes(&ctx);
        assert_eq!(tree_nodes.len(), 3);
        assert_eq!(
            tree_nodes.iter().map(|n| n.depth).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );

        // Two parallel top-level tools each have a card in the transcript: no row repeats it.
        let mut parallel = Store::new();
        parallel.session.streaming = true;
        for (at, value) in [
            serde_json::json!({
                "toolCallId": "p1",
                "toolName": "read",
                "status": "running",
                "startedAt": 1000.0,
                "text": "",
                "display": { "title": "ReadA", "blocks": [] }
            }),
            serde_json::json!({
                "toolCallId": "p2",
                "toolName": "bash",
                "status": "running",
                "startedAt": 1000.0,
                "text": "",
                "display": { "title": "BashB", "blocks": [] }
            }),
        ]
        .into_iter()
        .enumerate()
        {
            let id = CellId::Tool(value["toolCallId"].as_str().unwrap_or("").to_string());
            parallel
                .transcript
                .upsert(id, SortKey::activity(at as u64), tool(value));
        }
        let mut ctx = Ctx::new(&parallel, &theme, Instant::now(), 2000.0);
        assert!(nodes(&ctx).is_empty());
        assert_eq!(height(&ctx), 0);

        // A screen reader hears the running tools as words, which a card's light is not.
        ctx.screen_reader = true;
        assert_eq!(nodes(&ctx).len(), 2);
        let area = Rect::new(0, 0, 40, 2);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        assert!(row_text(&buf, 1).contains("Running BashB"), "{buf:?}");
    }

    /// A nested call has no card of its own, so it keeps its row when the call that made it no longer runs.
    #[test]
    fn a_call_without_a_card_keeps_its_row_when_its_parent_has_ended() {
        let store = running_store(vec![serde_json::json!({
            "toolCallId": "c1",
            "parentToolCallId": "gone",
            "toolName": "bash",
            "status": "running",
            "startedAt": 1000.0,
            "text": ""
        })]);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 2000.0);
        assert_eq!(nodes(&ctx).len(), 1);
        assert_eq!(height(&ctx), 1);
    }

    /// While the agents widget lists subagents below the editor, the rows above it leave them out: the checklist keeps
    /// its steps, the tree drops top-level `agent` calls and their subtrees.
    #[test]
    fn the_agents_widget_owns_subagent_rows() {
        use crate::protocol::{AgentRow, AgentRowState, AgentsWidget, HostWidgets};
        let call = |id: &str, name: &str, parent: Option<&str>| {
            serde_json::json!({
                "toolCallId": id,
                "parentToolCallId": parent,
                "toolName": name,
                "status": "running",
                "startedAt": 1000.0,
                "text": "",
                "display": { "title": id, "blocks": [] }
            })
        };
        let mut store = running_store(vec![
            call("a1", "agent", None),
            call("a1-read", "read", Some("a1")),
            call("a2", "agent", None),
            call("b1", "bash", None),
            call("b1-read", "read", Some("b1")),
            call("b2", "read", None),
        ]);
        store.session.footer.state.checklist = vec![
            step("T1", "Plan", UiState::Done),
            agent("a1", "a1", UiState::Running, Some("read")),
            step("T2", "Build", UiState::Running),
            agent("a2", "a2", UiState::Running, None),
        ];
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 2000.0);
        assert!(!agents_widget_shows(&ctx));
        assert_eq!(checklist_items(&ctx).len(), 4);
        let ids = |ctx: &Ctx<'_>| -> Vec<String> {
            nodes(ctx)
                .iter()
                .map(|node| node.tool.tool_call_id.clone())
                .collect()
        };
        assert_eq!(ids(&ctx), ["a1", "a1-read", "b1", "b1-read"]);

        store.status.apply_structured_widgets(HostWidgets {
            agents: Some(AgentsWidget {
                rows: vec![AgentRow {
                    id: "a1".into(),
                    name: "a1".into(),
                    state: AgentRowState::Running,
                    ..AgentRow::default()
                }],
                ..AgentsWidget::default()
            }),
            delivery: None,
        });
        let ctx = Ctx::new(&store, &theme, Instant::now(), 2000.0);
        assert!(agents_widget_shows(&ctx));
        let items = checklist_items(&ctx);
        assert!(items.iter().all(|item| item.kind == ChecklistKind::Step));
        assert_eq!(items.len(), 2);
        assert_eq!(checklist_counts(&items).as_deref(), Some("Plan 1/2"));
        assert_eq!(ids(&ctx), ["b1", "b1-read"]);

        // One tool left beside the agents is the working line's own words: no tree.
        store.session.footer.state.checklist.clear();
        let lone = running_store(vec![call("a1", "agent", None), call("b1", "bash", None)]);
        let mut lone = lone;
        lone.status = store.status.clone();
        let ctx = Ctx::new(&lone, &theme, Instant::now(), 2000.0);
        assert!(nodes(&ctx).is_empty());
        assert_eq!(height(&ctx), 0);
    }

    /// Upserts running tool rows into a streaming store, in order.
    fn running_store(values: Vec<serde_json::Value>) -> Store {
        let mut store = Store::new();
        store.session.streaming = true;
        for (at, value) in values.into_iter().enumerate() {
            let id = CellId::Tool(value["toolCallId"].as_str().unwrap_or("").to_string());
            store
                .transcript
                .upsert(id, SortKey::activity(at as u64), tool(value));
        }
        store
    }

    /// A depth-4 row on a 48-column terminal clamps to depth 2 and marks the hidden depth.
    #[test]
    fn a_deep_row_on_a_narrow_terminal_clamps_its_indent() {
        let mut values = Vec::new();
        for depth in 0..5 {
            let mut value = serde_json::json!({
                "toolCallId": format!("t{depth}"),
                "toolName": if depth == 4 { "bash" } else { "agent" },
                "status": "running",
                "startedAt": 1000.0,
                "text": "",
                "display": { "title": format!("Level{depth}"), "blocks": [] }
            });
            if depth > 0 {
                value["parentToolCallId"] = serde_json::json!(format!("t{}", depth - 1));
            }
            values.push(value);
        }
        let store = running_store(values);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        assert_eq!(nodes(&ctx).last().map(|n| n.depth), Some(4));
        let area = Rect::new(0, 0, 48, 5);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        let deep = row_text(&buf, 4);
        let lead = space::PAD + 2 * space::INDENT;
        assert!(deep.chars().take(lead).all(|c| c == ' '), "{deep:?}");
        assert_ne!(buf[(lead as u16, 4)].symbol(), " ", "{deep:?}");
        assert!(deep.contains(glyphs::set().arrow_right), "{deep:?}");
        // Depth 2 is within the clamp and carries no depth mark.
        assert!(!row_text(&buf, 2).contains(glyphs::set().arrow_right));
        for y in 0..5 {
            assert!(str_width(&row_text(&buf, y)) <= 48);
        }
    }

    /// The `+N more running` row truncates with an ellipsis on an ultra-narrow terminal.
    #[test]
    fn the_overflow_row_truncates_on_a_narrow_terminal() {
        let values = (0..(MAX_ROWS + 2))
            .map(|at| {
                serde_json::json!({
                    "toolCallId": format!("p{at}"),
                    "parentToolCallId": (at > 0).then_some("p0"),
                    "toolName": "bash",
                    "status": "running",
                    "startedAt": 1000.0,
                    "text": ""
                })
            })
            .collect();
        let store = running_store(values);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 5000.0);
        let area = Rect::new(0, 0, 8, MAX_ROWS as u16);
        let mut buf = Buffer::empty(area);
        render(&ctx, area, &mut buf);
        let overflow = row_text(&buf, (MAX_ROWS - 1) as u16);
        assert!(overflow.starts_with(" +3"), "{overflow:?}");
        assert!(overflow.ends_with(glyphs::set().ellipsis), "{overflow:?}");
        assert!(str_width(&overflow) <= 8);
    }
}
