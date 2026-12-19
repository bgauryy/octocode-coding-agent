//! The live activity tree: while a subagent or several tools run, each one gets a row above the status, nested under
//! its parent, with its own spinner and elapsed time. It is derived from the transcript's running tool cells, takes no
//! rows when nothing runs, and ticks only to turn the clock each second (and the spinner while motion is allowed).

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use super::{SpinnerPaint, decor_moves, plain_tool_words, rising_wait, spinner_span};
use crate::protocol::{Tool, ToolStatus, UiState};
use crate::store::transcript::CellBody;
use crate::text::{format_duration, str_width, truncate_line};
use crate::theme::glyphs::{self, Family};
use crate::ui::component::Ctx;
use crate::ui::design::{space, state_token};

/// Rows the tree takes at most, its overflow line included.
const MAX_ROWS: usize = 6;

struct Node<'a> {
    depth: usize,
    tool: &'a Tool,
}

/// The running tools in display order: each root, then its running children. Empty unless a subagent runs or a call
/// runs inside another (a lone running tool is already the working line's words).
fn nodes<'a>(ctx: &Ctx<'a>) -> Vec<Node<'a>> {
    if !ctx.store.session.streaming {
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
    let nested = running.iter().any(|tool| parent_runs(tool));
    let agent = running.iter().any(|tool| tool.tool_name == "agent");
    if !nested && !agent {
        return Vec::new();
    }
    let mut out = Vec::new();
    for root in running.iter().filter(|tool| !parent_runs(tool)) {
        out.push(Node {
            depth: 0,
            tool: root,
        });
        out.extend(
            running
                .iter()
                .filter(|tool| {
                    tool.data.parent_tool_call_id.as_deref() == Some(root.tool_call_id.as_str())
                })
                .map(|tool| Node { depth: 1, tool }),
        );
    }
    out
}

pub fn height(ctx: &Ctx<'_>) -> u16 {
    u16::try_from(nodes(ctx).len().min(MAX_ROWS)).unwrap_or(0)
}

fn elapsed(tool: &Tool, ctx: &Ctx<'_>) -> Option<Duration> {
    let ms = ctx.wall_ms - tool.data.started_at?;
    (ms.is_finite() && ms >= 0.0).then(|| Duration::from_millis(ms as u64))
}

pub fn render(ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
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
            spinner_span(
                ctx,
                SpinnerPaint::Tone(state_token(&state)),
                Family::Braille,
            )
        } else {
            Span::styled(
                glyphs::set().light(&state).to_string(),
                ctx.theme.style(state_token(&state)),
            )
        };
        let clock = elapsed(node.tool, ctx)
            .map(format_duration)
            .unwrap_or_default();
        let lead = 1 + node.depth * space::INDENT;
        let room = width.saturating_sub(lead + 2 + clock.len() + 1);
        let words = crate::text::truncate(&plain_tool_words(node.tool), room).into_owned();
        let pad = width.saturating_sub(lead + 2 + str_width(&words) + clock.len() + 1);
        let line = Line::from(vec![
            Span::raw(" ".repeat(lead)),
            mark,
            Span::raw(" "),
            Span::styled(words, ctx.theme.style(crate::theme::Token::Muted)),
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
            let text = format!(" +{hidden} more running");
            buf.set_line(
                area.x,
                area.y + offset,
                &Line::from(Span::styled(
                    text,
                    ctx.theme.style(crate::theme::Token::Dim),
                )),
                area.width,
            );
        }
    }
}

/// The next redraw the tree needs: the soonest clock turn of any row, and the spinner step while motion is allowed.
pub fn next_frame_in(ctx: &Ctx<'_>) -> Option<Duration> {
    let all = nodes(ctx);
    if all.is_empty() {
        return None;
    }
    let mut next: Option<Duration> = None;
    let mut want = |delay: Duration| {
        next = Some(next.map_or(delay, |current| current.min(delay)));
    };
    for node in &all {
        if let Some(time) = elapsed(node.tool, ctx) {
            want(rising_wait(time.as_secs_f64() * 1000.0));
        }
    }
    if decor_moves(ctx) {
        want(glyphs::next_step(
            ctx.wall_ms,
            glyphs::decor_every(ctx.focused, Family::Braille.interval()),
        ));
    }
    next
}
