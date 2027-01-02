//! A batch of read-only tool calls: two or more consecutive reads, searches or fetches draw as one row,
//! `✓ Read & Search · 4 calls ▸`, anchored at the first call (the store folds the others into it, see
//! `TranscriptSlice::tool_batch`). Its mark is the worst outcome of its calls, and failed or stopped calls are counted
//! beside it. While a call runs, or once the batch is opened, each call shows under the header on
//! a `├─` / `└─` branch with its own header and outcome, and clicking a call toggles that call alone.

use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::protocol::{ToolStatus, UiState};
use crate::store::Cell;
use crate::store::transcript::CellBody;
use crate::text::{format_duration, format_duration_precise, truncate_line};
use crate::theme::effects::{self, LightOptions};
use crate::theme::{Token, glyphs};
use crate::ui::cells::{CellLayout, CellRegion, expanded};
use crate::ui::component::Ctx;
use crate::ui::interact::{HoverStyle, Target};

const LABEL: &str = "Read & Search";

/// Whether a call of the group still runs; one the run left behind is stopped, as on its own card.
fn is_active(tool: &crate::protocol::Tool, ctx: &Ctx<'_>) -> bool {
    tool.status == ToolStatus::Running
        && crate::ui::cells::tool::shown_state(tool, ctx) != UiState::Stopped
}

/// The state of a settled group, its worst call, and what to say of the calls that did not finish well.
fn settled_state(tools: &[&crate::protocol::Tool], ctx: &Ctx<'_>) -> (UiState, Vec<Span<'static>>) {
    let mut state = UiState::Done;
    let mut notes = Vec::new();
    for (wanted, word) in [(UiState::Failed, "failed"), (UiState::Stopped, "stopped")] {
        let calls = tools
            .iter()
            .filter(|tool| crate::ui::cells::tool::shown_state(tool, ctx) == wanted)
            .count();
        if calls == 0 {
            continue;
        }
        notes.push(crate::ui::design::sep(ctx.theme));
        notes.push(Span::styled(
            format!("{calls} {word}"),
            ctx.theme.style(effects::state_token(&wanted)),
        ));
        if state == UiState::Done {
            state = wanted;
        }
    }
    (state, notes)
}

/// Builds row `0` (the batch header line) for the current frame.
fn header_row(
    tools: &[&crate::protocol::Tool],
    done: usize,
    total: usize,
    open: bool,
    ctx: &Ctx<'_>,
    pad: usize,
    inner: usize,
) -> (Line<'static>, bool) {
    let running = done < total;
    let theme = ctx.theme;
    let reduced_motion = !crate::ui::accessibility::motion_allowed(ctx);
    let dim = theme.style(Token::Dim);
    let (mark, mark_style, tail, time, header_moves) = if running {
        let opts = LightOptions {
            now_ms: ctx.wall_ms,
            since_ms: None,
            reduced_motion,
        };
        let every = glyphs::decor_every(ctx.focused, glyphs::PHASE_FRAME);
        (
            effects::light_glyph_at(&UiState::Running, opts, every),
            theme.style(Token::Running),
            vec![Span::styled(
                format!("{done}/{total} calls{}", glyphs::set().ellipsis),
                dim,
            )],
            running_time(tools, ctx.wall_ms),
            effects::light_moves(&UiState::Running, opts),
        )
    } else {
        // Parallel calls overlap: the group took from its earliest start to its latest end, not the sum.
        let first_start = tools
            .iter()
            .filter_map(|tool| tool.data.started_at)
            .fold(None::<f64>, |acc, at| {
                Some(acc.map_or(at, |first| first.min(at)))
            });
        let finished_at = tools
            .iter()
            .filter_map(|tool| Some(tool.data.started_at? + tool.data.duration_ms.unwrap_or(0.0)))
            .fold(None::<f64>, |acc, end| {
                Some(acc.map_or(end, |prev| prev.max(end)))
            });
        let ms = match (first_start, finished_at) {
            (Some(start), Some(end)) if end >= start => end - start,
            _ => tools.iter().filter_map(|tool| tool.data.duration_ms).sum(),
        };
        let timing =
            (ms >= 500.0).then(|| format_duration_precise(Duration::from_secs_f64(ms / 1000.0)));
        let arrow = if open {
            glyphs::set().expanded
        } else {
            glyphs::set().collapsed
        };
        let opts = LightOptions {
            now_ms: ctx.wall_ms,
            since_ms: finished_at,
            reduced_motion,
        };
        let (state, notes) = settled_state(tools, ctx);
        let mut tail = vec![Span::styled(format!("{total} calls"), dim)];
        tail.extend(notes);
        tail.push(Span::styled(format!(" {arrow}"), dim));
        (
            glyphs::set().state(&state),
            effects::light_style(theme, &state, opts),
            tail,
            timing,
            effects::light_moves_in(&state, opts, theme.mode),
        )
    };
    let mut left = vec![
        Span::raw(" ".repeat(pad)),
        Span::styled(mark.to_string(), mark_style),
        Span::styled(format!(" {LABEL}"), theme.style(Token::Text)),
        crate::ui::design::sep(theme),
    ];
    left.extend(tail);
    let header = Line::from(crate::ui::design::with_time(
        ctx,
        left,
        time.as_deref(),
        inner + pad,
    ));
    (truncate_line(&header, inner + pad), header_moves)
}

/// How long the running group has run, from its earliest start.
fn running_time(tools: &[&crate::protocol::Tool], wall_ms: f64) -> Option<String> {
    let since = tools
        .iter()
        .filter_map(|tool| tool.data.started_at)
        .fold(None::<f64>, |acc, at| {
            Some(acc.map_or(at, |first| first.min(at)))
        });
    since
        .filter(|at| wall_ms > *at)
        .map(|at| format_duration(Duration::from_secs_f64((wall_ms - at) / 1000.0)))
}

/// The batch `cell` heads, laid out; `None` when the cell opens no batch (the caller draws the tool itself).
pub fn layout(cell: &Cell, ctx: &Ctx<'_>, width: u16) -> Option<CellLayout> {
    let members = ctx.store.transcript.tool_batch(&cell.id);
    if members.is_empty() {
        return None;
    }
    let tools: Vec<_> = members
        .iter()
        .filter_map(|member| match &member.body {
            CellBody::Tool(tool) => Some(tool.as_ref()),
            _ => None,
        })
        .collect();
    let total = tools.len();
    let done = tools.iter().filter(|tool| !is_active(tool, ctx)).count();
    let running = done < total;
    let open = expanded(cell, ctx);
    let theme = ctx.theme;
    let pad = usize::from(crate::ui::design::output_pad(ctx, width));
    let inner = usize::from(width).saturating_sub(2 * pad).max(1);

    let (header_line, header_moves) = header_row(&tools, done, total, open, ctx, pad, inner);
    let mut layout = CellLayout::from_lines(vec![header_line]);
    layout.push_region(CellRegion {
        hover: HoverStyle::Bg(Token::SelectedBg),
        ..CellRegion::row(0, Target::BatchToggle(cell.id.clone()))
    });
    if !running && !open {
        layout.animated = header_moves.then_some(0..1);
        return Some(layout);
    }
    // The calls, each on an indented branch directly beneath the batch header's status mark.
    let tee = glyphs::set().tree_tee;
    let elbow = glyphs::set().tree_elbow;
    let pipe = glyphs::set().tree_pipe;
    let lead = crate::text::str_width(tee);
    let child_width = width
        .saturating_sub(u16::try_from(lead).unwrap_or(0))
        .max(1);
    let child_pad = usize::from(crate::ui::design::output_pad(ctx, child_width));
    let pad_prefix = " ".repeat(pad);
    let mut anim_start: Option<usize> = header_moves.then_some(0);
    let mut anim_end: usize = usize::from(header_moves);
    let mut all_repaintable = true;
    for (index, member) in members.iter().enumerate() {
        let CellBody::Tool(tool) = &member.body else {
            continue;
        };
        let member_offset = layout.lines.len();
        let mut child = crate::ui::cells::tool::layout(member, tool, ctx, child_width);
        if let Some(child_anim) = &child.animated {
            let start = member_offset + child_anim.start;
            let end = member_offset + child_anim.end;
            anim_start = Some(anim_start.map_or(start, |cur| cur.min(start)));
            anim_end = anim_end.max(end);
        } else if crate::ui::cells::tool::cell_animation(member, tool, ctx).is_some() {
            all_repaintable = false;
        }
        let branch = if index + 1 == total { elbow } else { tee };
        let stripped = strip_child_pad(&mut child.lines, child_pad);
        for (row, line) in child.lines.iter_mut().enumerate() {
            let guide = if row == 0 {
                branch
            } else if index + 1 == total {
                ""
            } else {
                pipe
            };
            let text = if guide.is_empty() {
                " ".repeat(pad + lead)
            } else {
                format!("{pad_prefix}{guide}")
            };
            line.spans
                .insert(0, Span::styled(text, theme.style(Token::Dim)));
        }
        let shift = u16::try_from((pad + lead).saturating_sub(stripped)).unwrap_or(0);
        for region in &mut child.regions {
            if region.width > 0 {
                region.col = region.col.saturating_add(shift);
            }
        }
        for block in &mut child.blocks {
            block.col = block.col.saturating_add(shift);
        }
        let rows = child.lines.len();
        if rows > 0 {
            if child.chrome_cols.len() < rows {
                child.chrome_cols.resize(rows, 0);
            }
            for slot in &mut child.chrome_cols[..rows] {
                *slot = u16::try_from(usize::from(*slot).saturating_sub(stripped) + pad + lead)
                    .unwrap_or(u16::MAX);
            }
        }
        layout.append(child);
    }
    layout.animated = if all_repaintable {
        anim_start.map(|start| start..anim_end)
    } else {
        None
    };
    Some(layout)
}

/// Redraws the animated member header rows of a batch `layout` in place, without laying out the batch again.
/// Returns `false` when the batch structure or a member's header width changed so the caller lays out the batch.
pub fn repaint(cell: &Cell, ctx: &Ctx<'_>, width: u16, layout: &mut CellLayout) -> bool {
    let Some(rows) = layout.animated.clone() else {
        return false;
    };
    if rows.end > layout.lines.len() {
        return false;
    }
    let members = ctx.store.transcript.tool_batch(&cell.id);
    if members.is_empty() {
        return false;
    }
    let tools: Vec<(&Cell, &crate::protocol::Tool)> = members
        .iter()
        .filter_map(|member| match &member.body {
            CellBody::Tool(tool) => Some((*member, tool.as_ref())),
            _ => None,
        })
        .collect();
    let total = tools.len();
    let tool_refs: Vec<&crate::protocol::Tool> = tools.iter().map(|(_, t)| *t).collect();
    let done = tool_refs
        .iter()
        .filter(|tool| !is_active(tool, ctx))
        .count();
    let running = done < total;
    let open = expanded(cell, ctx);
    let pad = usize::from(crate::ui::design::output_pad(ctx, width));
    let inner = usize::from(width).saturating_sub(2 * pad).max(1);
    let mut updates: Vec<(usize, Line<'static>)> = Vec::new();
    if rows.contains(&0) {
        let (fresh_head, _) = header_row(&tool_refs, done, total, open, ctx, pad, inner);
        if crate::text::line_width(&fresh_head) != crate::text::line_width(&layout.lines[0]) {
            return false;
        }
        updates.push((0, fresh_head));
    }
    if !running && !open {
        if updates.is_empty() {
            return false;
        }
        for (row, line) in updates {
            layout.lines[row] = line;
        }
        return true;
    }

    let tee = glyphs::set().tree_tee;
    let elbow = glyphs::set().tree_elbow;
    let lead = crate::text::str_width(tee);
    let child_width = width
        .saturating_sub(u16::try_from(lead).unwrap_or(0))
        .max(1);
    let child_pad = usize::from(crate::ui::design::output_pad(ctx, child_width));
    let pad_prefix = " ".repeat(pad);
    let branch_tee = format!("{pad_prefix}{tee}");
    let branch_elbow = format!("{pad_prefix}{elbow}");

    // Locate each member's header row (row 0 of its branch) by its tree guide span.
    let mut member_rows = Vec::with_capacity(total);
    for (row, line) in layout.lines.iter().enumerate().skip(1) {
        if line
            .spans
            .first()
            .is_some_and(|span| span.content == branch_tee || span.content == branch_elbow)
        {
            member_rows.push(row);
        }
    }
    if member_rows.len() != total {
        return false;
    }

    let theme = ctx.theme;
    for (index, ((member, tool), member_row)) in tools.into_iter().zip(member_rows).enumerate() {
        if crate::ui::cells::tool::cell_animation(member, tool, ctx).is_none() {
            continue;
        }
        if !rows.contains(&member_row) {
            return false;
        }
        let old_line = &layout.lines[member_row];
        let Some((_, rest)) = old_line.spans.split_first() else {
            return false;
        };
        let mut child_spans = Vec::with_capacity(rest.len() + usize::from(child_pad > 0));
        if child_pad > 0 {
            child_spans.push(Span::raw(" ".repeat(child_pad)));
        }
        child_spans.extend_from_slice(rest);
        let child_old = Line::from(child_spans);
        let Some(mut fresh) =
            crate::ui::cells::tool::animated_rows(member, tool, ctx, child_width, &[child_old])
        else {
            return false;
        };
        strip_child_pad(&mut fresh, child_pad);
        let Some(mut line) = fresh.pop().filter(|_| fresh.is_empty()) else {
            return false;
        };
        let branch = if index + 1 == total {
            &branch_elbow
        } else {
            &branch_tee
        };
        line.spans
            .insert(0, Span::styled(branch.clone(), theme.style(Token::Dim)));
        updates.push((member_row, line));
    }
    if updates.is_empty() {
        return false;
    }
    for (row, line) in updates {
        layout.lines[row] = line;
    }
    true
}

/// Strips `child_pad` leading spaces from each child row so the tree guide (`├─ `) owns the single separating space.
fn strip_child_pad(lines: &mut [Line<'static>], child_pad: usize) -> usize {
    if child_pad == 0 {
        return 0;
    }
    let expected = " ".repeat(child_pad);
    if !lines.iter().all(|line| {
        line.spans.first().is_some_and(|s| {
            s.style == ratatui::style::Style::default() && s.content.as_ref() == expected
        })
    }) {
        return 0;
    }
    for line in lines {
        line.spans.remove(0);
    }
    child_pad
}

/// The batch's own motion: the first running call's clock or light, which re-lays the batch each tick.
pub fn animation(members: &[&Cell], ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    let mut best: Option<(u64, Duration)> = None;
    for member in members {
        let CellBody::Tool(tool) = &member.body else {
            continue;
        };
        if let Some((tick, next)) = crate::ui::cells::tool::cell_animation(member, tool, ctx) {
            best = Some(match best {
                Some((sum, soonest)) => (sum.wrapping_add(tick), soonest.min(next)),
                None => (tick, next),
            });
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use serde_json::json;

    use super::*;
    use crate::store::transcript::CellBody;
    use crate::store::{CellId, Store};
    use crate::theme::{ColorMode, Theme};

    fn read(id: &str, status: &str, kind: &str) -> (CellId, CellBody) {
        let tool: crate::protocol::Tool = serde_json::from_value(json!({
            "toolCallId": id, "toolName": "read", "status": status, "text": "", "startedAt": 1_000.0,
            "display": { "title": "Read", "summary": id, "kind": kind,
                "outcome": { "text": "12 lines" }, "blocks": [] }
        }))
        .unwrap();
        (CellId::Tool(id.into()), CellBody::Tool(Box::new(tool)))
    }

    fn store_of(tools: &[(&str, &str, &str)]) -> Store {
        let mut store = Store::new();
        for (id, status, kind) in tools {
            let (cell, body) = read(id, status, kind);
            let key = store.transcript.key_after_last();
            store.transcript.upsert(cell, key, body);
        }
        store
    }

    fn rows(store: &Store, id: &str, width: u16) -> Vec<String> {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let cell = store.transcript.get(&CellId::Tool(id.into())).unwrap();
        crate::ui::cells::layout(
            cell,
            &ctx,
            width,
            &mut crate::ui::cells::StreamCaches::default(),
        )
        .lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|s| s.content.as_ref())
                .collect::<String>()
        })
        .collect()
    }

    #[test]
    fn two_finished_reads_fold_into_one_row_anchored_at_the_first() {
        let store = store_of(&[("r1", "completed", "read"), ("r2", "completed", "search")]);
        let heads: Vec<_> = store.transcript.visible_indices().collect();
        assert_eq!(heads.len(), 1, "followers are absorbed");
        let shown = rows(&store, "r1", 60);
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(
            shown[0]
                .trim_start()
                .starts_with("✓ Read & Search · 2 calls"),
            "settled batch must draw Done mark ✓, not Pending ○: {shown:?}"
        );
        assert!(shown[0].trim_end().ends_with('▸'), "{shown:?}");
    }

    /// A settled group is only as good as its worst call: a failure or a stop is named on the folded row.
    #[test]
    fn a_settled_batch_shows_its_failed_and_stopped_calls() {
        let failed = store_of(&[
            ("r1", "completed", "read"),
            ("r2", "failed", "read"),
            ("r3", "completed", "search"),
        ]);
        let shown = rows(&failed, "r1", 60);
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert!(
            shown[0]
                .trim_start()
                .starts_with("✗ Read & Search · 3 calls · 1 failed ▸"),
            "{shown:?}"
        );

        let mut stopped = store_of(&[("r1", "completed", "read")]);
        let (id, mut body) = read("r2", "failed", "read");
        if let CellBody::Tool(tool) = &mut body {
            tool.data.not_run = Some(true);
        }
        let key = stopped.transcript.key_after_last();
        stopped.transcript.upsert(id, key, body);
        let shown = rows(&stopped, "r1", 60);
        assert!(
            shown[0]
                .trim_start()
                .starts_with("⊘ Read & Search · 2 calls · 1 stopped ▸"),
            "{shown:?}"
        );
    }

    #[test]
    fn a_running_member_opens_the_batch_with_branches() {
        let store = store_of(&[("r1", "completed", "read"), ("r2", "running", "read")]);
        let shown = rows(&store, "r1", 60);
        assert!(shown[0].contains(" · 1/2 calls"), "{shown:?}");
        assert!(
            shown.iter().any(|row| row.trim_start().starts_with('├')),
            "{shown:?}"
        );
        assert!(
            shown.iter().any(|row| row.trim_start().starts_with('└')),
            "{shown:?}"
        );
    }

    #[test]
    fn a_click_or_ctrl_o_opens_the_batch() {
        use crate::store::transcript::TranscriptAction;
        use crate::store::{Action, reduce};
        let mut store = store_of(&[("r1", "completed", "read"), ("r2", "completed", "read")]);
        let id = CellId::Tool("r1".into());
        assert_eq!(rows(&store, "r1", 60).len(), 1);
        // The click on the header (`Target::BatchToggle`) toggles the head cell.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleCell(id.clone())),
        );
        let opened = rows(&store, "r1", 60);
        assert!(opened[0].trim_end().ends_with('▾'), "{opened:?}");
        assert!(
            opened.iter().any(|row| row.trim_start().starts_with('└')),
            "{opened:?}"
        );
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleCell(id)),
        );
        assert_eq!(rows(&store, "r1", 60).len(), 1);
        // Ctrl+O opens every batch.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleExpandAll),
        );
        let all = rows(&store, "r1", 60);
        assert!(
            all.iter().any(|row| row.trim_start().starts_with('├')),
            "{all:?}"
        );
    }

    #[test]
    fn a_running_group_header_shows_how_long_it_has_run() {
        let store = store_of(&[("r1", "completed", "read"), ("r2", "running", "read")]);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let cell = store.transcript.get(&CellId::Tool("r1".into())).unwrap();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 6_000.0);
        let layout = crate::ui::cells::layout(
            cell,
            &ctx,
            60,
            &mut crate::ui::cells::StreamCaches::default(),
        );
        let head: String = layout.lines[0]
            .spans
            .iter()
            .map(|s| s.content.as_ref())
            .collect();
        assert!(head.contains(" · 1/2 calls"), "{head:?}");
        assert!(head.trim_end().ends_with("  5s"), "{head:?}");
    }

    #[test]
    fn a_lone_read_or_an_edit_call_never_batches() {
        let store = store_of(&[("r1", "completed", "read")]);
        assert!(
            store
                .transcript
                .tool_batch(&CellId::Tool("r1".into()))
                .is_empty()
        );
        let store = store_of(&[
            ("r1", "completed", "read"),
            ("r2", "failed", "read"),
            ("r3", "completed", "edit"),
        ]);
        // The failed read stays in its group (the head and the edit draw); only the edit stands apart.
        assert_eq!(
            store
                .transcript
                .tool_batch(&CellId::Tool("r1".into()))
                .len(),
            2
        );
        assert_eq!(store.transcript.visible_indices().count(), 2);
    }

    #[test]
    fn the_open_batch_waits_in_the_live_transcript_while_the_reply_streams() {
        let store = store_of(&[("r1", "completed", "read"), ("r2", "completed", "read")]);
        let id = CellId::Tool("r1".into());
        assert!(store.transcript.tool_batch_open(&id, true));
        assert!(!store.transcript.tool_batch_open(&id, false));
        let store = store_of(&[("r1", "completed", "read"), ("r2", "running", "read")]);
        assert!(store.transcript.tool_batch_open(&id, false));
    }

    #[test]
    fn running_batch_exposes_animated_range_and_repaints_spinner_in_place() {
        let store = store_of(&[("r1", "completed", "read"), ("r2", "running", "read")]);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let cell = store.transcript.get(&CellId::Tool("r1".into())).unwrap();
        let ctx1 = Ctx::new(&store, &theme, Instant::now(), 2_000.0);
        let mut layout = crate::ui::cells::layout(
            cell,
            &ctx1,
            60,
            &mut crate::ui::cells::StreamCaches::default(),
        );
        let animated = layout
            .animated
            .clone()
            .expect("running batch should expose an animated row range");
        assert!(!animated.is_empty(), "animated range must be non-empty");
        assert_eq!(
            animated.start, 0,
            "batch header row 0 animates its phase light"
        );
        let anim_row = animated.end - 1;
        let line_text =
            |line: &Line<'_>| -> String { line.spans.iter().map(|s| s.content.as_ref()).collect() };
        let head_before = line_text(&layout.lines[0]);
        let completed_before = line_text(&layout.lines[1]);
        let running_before = line_text(&layout.lines[anim_row]);

        let ctx2 = Ctx::new(&store, &theme, Instant::now(), 2_200.0);
        assert!(
            crate::ui::cells::repaint(cell, &ctx2, 60, &mut layout),
            "cells::repaint should update running batch spinner in place"
        );
        let running_after = line_text(&layout.lines[anim_row]);
        assert_ne!(
            running_before, running_after,
            "running member header should advance on spinner tick"
        );
        assert!(
            running_after
                .trim_start()
                .starts_with(glyphs::set().tree_elbow),
            "branch guide must be preserved: {running_after:?}"
        );
        assert_ne!(
            line_text(&layout.lines[0]),
            head_before,
            "running batch header should step its phase light in place"
        );
        assert_eq!(line_text(&layout.lines[1]), completed_before);

        let rebuilt = crate::ui::cells::layout(
            cell,
            &ctx2,
            60,
            &mut crate::ui::cells::StreamCaches::default(),
        );
        assert_eq!(layout.lines[0], rebuilt.lines[0]);
        assert_eq!(layout.lines[anim_row], rebuilt.lines[anim_row]);
    }

    #[test]
    fn expanded_batch_offsets_chrome_cols_and_rich_blocks() {
        let mut store = Store::new();
        store.session.meta.settings.show_images = true;
        store.session.meta.terminal.images = true;
        let first_body = CellBody::Tool(Box::new(
            serde_json::from_value(json!({
                "toolCallId": "b1",
                "toolName": "read",
                "status": "done",
                "text": "",
                "content": [{
                    "type": "image",
                    "id": "c1",
                    "asset": { "id": "img-b1", "mimeType": "image/png", "size": 64 }
                }],
                "display": { "title": "Read", "summary": "a.png", "kind": "read", "outcome": { "text": "1 line" }, "blocks": [] }
            }))
            .unwrap_or_else(|e| panic!("{e}")),
        ));
        let k1 = store.transcript.key_after_last();
        store
            .transcript
            .upsert(CellId::Tool("b1".into()), k1, first_body);
        crate::store::reduce(
            &mut store,
            crate::store::Action::Transcript(crate::store::TranscriptAction::ToggleCell(
                CellId::Tool("b1".into()),
            )),
        );
        let (id2, body2) = read("b2", "done", "read");
        let k2 = store.transcript.key_after_last();
        store.transcript.upsert(id2, k2, body2);

        let cell = store.transcript.get(&CellId::Tool("b1".into())).unwrap();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let layout = layout(cell, &ctx, 60).expect("batch layout");
        let text_rows = crate::ui::cells::text_rows(&layout);
        for (row, &chrome) in text_rows.text[1..].iter().zip(&text_rows.chrome_cols[1..]) {
            if text_rows.opaque.iter().any(|&o| o) && chrome == 0 {
                continue;
            }
            let copied: String = row.chars().skip(usize::from(chrome)).collect();
            assert!(
                !copied.contains('│') && !copied.contains('├') && !copied.contains('└'),
                "expanded batch copy past chrome_cols={chrome} must exclude tree chrome: {copied:?}"
            );
        }
        assert!(
            !layout.blocks.is_empty() && layout.blocks.iter().all(|b| b.col > 0),
            "rich blocks inside batch must be shifted by lead: {:?}",
            layout.blocks
        );
    }
}
