//! Bounded collapsed previews. Expanded cards use the original ordered blocks.
use super::*;
use crate::ui::design::Stress as _;

/// Progress is a single card even when a host emits a long line or a burst
/// of rows. Remember whether the user can expand or collapse it.
pub(super) fn progress(
    text: &str,
    ctx: &Ctx<'_>,
    width: usize,
    open: bool,
) -> (Vec<Line<'static>>, bool) {
    let (clipped, omitted) = clip_body_text(text, Preview::Head);
    let clean = crate::text::sanitize_terminal_text(clipped);
    let mut rows = Vec::new();
    let mut folded = omitted.is_some();
    let mut truncated = omitted.is_some();
    let indent = " ".repeat(crate::ui::design::space::gutter_width().min(width.saturating_sub(1)));
    let options = WrapOptions::indent(Span::raw(indent.clone()));
    let max = if open {
        MAX_BODY_LINES
    } else {
        COLLAPSED_SUB_LINES
    };
    for part in clean.split('\n') {
        if rows.len() >= max {
            truncated = true;
            break;
        }
        let token = if rows.is_empty() {
            Token::Muted
        } else {
            Token::Dim
        };
        let part = crate::text::expand_tabs(part, crate::text::TAB_STOP).into_owned();
        let wide = indent.len() + str_width(&part) > width;
        folded |= wide;
        if open && wide {
            let line = Line::from(Span::styled(part, ctx.theme.style(token)));
            let wrapped = wrap_line(&line, u16::try_from(width).unwrap_or(u16::MAX), &options);
            let room = max - rows.len();
            truncated |= wrapped.len() > room;
            rows.extend(wrapped.into_iter().take(room));
        } else {
            let line = Line::from(Span::styled(
                format!("{indent}{part}"),
                ctx.theme.style(token),
            ));
            rows.push(if wide {
                truncate_line(&line, width)
            } else {
                line
            });
        }
    }
    folded |= truncated || rows.len() > COLLAPSED_SUB_LINES;
    if truncated || (!open && folded) {
        let note = if open {
            "progress truncated".to_string()
        } else {
            tools_expand(ctx, "expand")
        };
        rows.push(truncate_line(
            &Line::from(Span::styled(
                format!("{indent}{} {note}", glyphs::set().ellipsis),
                ctx.theme.style(Token::Dim),
            )),
            width,
        ));
    }
    (rows, folded)
}

/// Show the latest activity while a child works. Finished reports keep their normal fold.
pub(super) fn activity(
    tool: &Tool,
    shown: &[&DisplayBlock],
    ctx: &Ctx<'_>,
    spec: &mut ResultSpec<'_>,
) -> bool {
    let is_running_agent = tool.status == ToolStatus::Running
        && tool.data.display.as_ref().and_then(|d| d.kind.as_ref()) == Some(&ToolKind::Agent);
    if let [DisplayBlock::List(list)] = shown {
        if is_running_agent
            && !list.items.is_empty()
            && list.items.len() <= 8
            && list.items.iter().all(|item| item.state.is_some())
        {
            return running_subagent_tree(list, ctx, spec);
        }
        return checklist(list, ctx, spec);
    }
    if tool.status != ToolStatus::Running
        || tool.data.display.as_ref().and_then(|d| d.kind.as_ref()) != Some(&ToolKind::Agent)
        || shown.is_empty()
        || !shown
            .iter()
            .all(|block| matches!(block, DisplayBlock::Text(_)))
    {
        return false;
    }
    let lines: Vec<_> = shown[shown.len().saturating_sub(2)..]
        .iter()
        .map(|block| {
            let text = clip(block.text(), RESULT_SUMMARY_CHARS);
            let style = if crate::protocol::marks::is_thought(&text) {
                ctx.theme
                    .style(Token::ThinkingText)
                    .emphasize(crate::ui::design::Emphasis::Italic)
            } else {
                ctx.theme.style(Token::Muted)
            };
            StyledLine::plain(Line::from(Span::styled(text, style)))
        })
        .collect();
    spec.total_lines = Some(shown.len());
    spec.preview = Preview::Tail;
    spec.max = Some(lines.len());
    spec.body = Body::Lines(lines);
    true
}

/// Renders a running multi-subagent batch as nested, indented tree branches (`├─ ◐ name · action`) with live state
/// lights so parallel subagents stay legible without expanding the whole card.
fn running_subagent_tree(list: &ListBlock, ctx: &Ctx<'_>, spec: &mut ResultSpec<'_>) -> bool {
    let set = glyphs::set();
    let total = list.items.len();
    let done = list
        .items
        .iter()
        .filter(|item| matches!(item.state, Some(UiState::Done)))
        .count();
    let opts = crate::theme::effects::LightOptions {
        now_ms: ctx.wall_ms,
        // The list carries no finish time per item, so a finished one holds still instead of glowing at the parent's start.
        since_ms: None,
        reduced_motion: !crate::ui::accessibility::motion_allowed(ctx),
    };
    let mut lines = Vec::with_capacity(total);
    for (index, item) in list.items.iter().enumerate() {
        let Some(state) = item.state.as_ref() else {
            return false;
        };
        let branch = if index + 1 == total {
            set.tree_elbow
        } else {
            set.tree_tee
        };
        let mut spans = vec![
            Span::styled(branch, ctx.theme.style(Token::Dim)),
            design::state_light_for(ctx.theme, state, opts, ctx.focused),
            Span::raw(" "),
            Span::styled(
                clip(&item.text, RESULT_SUMMARY_CHARS),
                ctx.theme.style(if matches!(state, UiState::Running) {
                    Token::Text
                } else {
                    Token::Muted
                }),
            ),
        ];
        if let Some(detail) = item
            .detail
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty())
        {
            spans.push(Span::styled(
                format!("{}{}", set.sep, clip(detail, 120)),
                ctx.theme.style(Token::Dim),
            ));
        }
        lines.push(StyledLine::plain(Line::from(spans)));
    }
    if spec.summary.is_empty() {
        spec.summary = format!("{done}/{total} done");
        spec.summary_token = Some(Token::Dim);
    }
    spec.total_lines = Some(total);
    spec.preview = Preview::Head;
    spec.max = Some(total);
    spec.body = Body::Lines(lines);
    true
}

/// A plan can have hundreds of rows. Scan once and draw the item needing
/// attention first. Untyped lists follow the ordinary tool preview rules.
fn checklist(list: &ListBlock, ctx: &Ctx<'_>, spec: &mut ResultSpec<'_>) -> bool {
    let mut focus = None;
    let mut best = usize::MAX;
    let mut done = 0;
    let mut total = 0;
    for item in &list.items {
        let rank = match item.state {
            Some(UiState::Failed) => 0,
            Some(UiState::Waiting) => 1,
            Some(UiState::Running) => 2,
            Some(UiState::Pending) => 3,
            Some(UiState::Stopped) => 4,
            Some(UiState::Done) => {
                done += 1;
                5
            }
            _ => return false,
        };
        total += 1 + item
            .detail
            .as_deref()
            .map_or(0, |detail| detail.split('\n').count());
        if rank < best {
            best = rank;
            focus = Some(item);
        }
    }
    let Some(item) = focus else {
        return false;
    };
    let theme = ctx.theme;
    let mut spans = Vec::new();
    if list.items.len() > 1 {
        spans.push(Span::styled(
            format!("{done}/{} done", list.items.len()),
            theme.style(if done == list.items.len() {
                Token::Success
            } else {
                Token::Muted
            }),
        ));
        spans.push(design::sep(theme));
    }
    if let Some(state) = &item.state {
        spans.push(design::item_mark(theme, state));
    }
    spans.push(Span::styled(
        clip(&item.text, 300),
        theme.style(design::tone_token(item.tone.as_ref(), Token::ToolOutput)),
    ));
    spec.max = Some(1);
    spec.total_lines = Some(total);
    spec.body = Body::Lines(vec![StyledLine::plain(Line::from(spans))]);
    true
}
