//! Selection and search only paint rows that intersect the viewport.
use super::*;

fn visible_rows(top: i64, bottom: i64, y0: i64) -> std::ops::Range<usize> {
    let row = |y: i64| usize::try_from(y.saturating_sub(y0)).unwrap_or(0);
    row(top)..row(bottom)
}

/// Reverse video over the selected columns of the rows in view.
pub(in crate::ui::transcript) fn paint_selection(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    let store = ctx.store;
    let st = &mut view.transcript;
    let Some(range) = st.selection.range(|id| store.transcript.index_of(id)) else {
        return;
    };
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    for index in 0..st.window.len() {
        let (store_idx, y0) = {
            let window = &st.window[index];
            let Some(store_idx) = store.transcript.index_of(&window.id) else {
                continue;
            };
            if store_idx < range.start.0 || store_idx > range.end.0 {
                continue;
            }
            (store_idx, window.y0)
        };
        let Some(rows) = st.cache.text_rows(&st.window[index].id) else {
            continue;
        };
        let visible = visible_rows(top, bottom, y0);
        for (row, text) in rows
            .text
            .iter()
            .enumerate()
            .take(visible.end)
            .skip(visible.start)
        {
            let y = y0 + i64::try_from(row).unwrap_or(0);
            let Some((start, end)) = range.columns(store_idx, row, text) else {
                continue;
            };
            let x = body.x.saturating_add(start);
            let width = end
                .saturating_sub(start)
                .min(body.right().saturating_sub(x));
            if width == 0 {
                continue;
            }
            buf.set_style(
                Rect {
                    x,
                    y: u16::try_from(y).unwrap_or(0),
                    width,
                    height: 1,
                },
                Style::default().emphasize(crate::ui::design::Emphasis::Reverse),
            );
        }
    }
}

/// Underlines the matches in view; the current one is bold and reversed.
pub(in crate::ui::transcript) fn paint_search_matches(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    let st = &view.transcript;
    if !st.search.open || !st.search.is_searching() {
        return;
    }
    let matched = Style::default()
        .fg(ctx.theme.fg(Token::SearchMatchText))
        .bg(ctx.theme.bg(Token::SearchMatchBg))
        .emphasize(crate::ui::design::Emphasis::Underline);
    let current_style = crate::ui::design::Emphasis::Strong.modifier()
        | crate::ui::design::Emphasis::Reverse.modifier();
    // The band glows toward the accent in the middle of a match (`searchMatchText`); flat when it cannot blend.
    let gradient = ctx.theme.search_match_gradient();
    let current = st
        .search
        .selected_match()
        .map(|(found, _)| (found.id.clone(), found.inner));
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    for window in &st.window {
        let visible = visible_rows(top, bottom, window.y0);
        let matches = st.search.cell_matches(&window.id);
        // Non-overlapping matches are stored in row order. Include a wrap starting above the viewport.
        let first =
            matches.partition_point(|m| m.segs.last().is_some_and(|s| s.row < visible.start));
        for (inner, found) in matches.iter().enumerate().skip(first) {
            if found.segs.first().is_some_and(|s| s.row >= visible.end) {
                break;
            }
            let is_current = current
                .as_ref()
                .is_some_and(|(id, index)| *id == window.id && *index == inner);
            let from = found.segs.partition_point(|s| s.row < visible.start);
            for seg in found.segs[from..]
                .iter()
                .take_while(|s| s.row < visible.end)
            {
                let y = window.y0 + i64::try_from(seg.row).unwrap_or(0);
                let x = body.x.saturating_add(seg.start);
                let width = seg
                    .end
                    .saturating_sub(seg.start)
                    .min(body.right().saturating_sub(x));
                if width == 0 {
                    continue;
                }
                let y = u16::try_from(y).unwrap_or(0);
                for offset in 0..width {
                    let style = gradient.map_or(matched, |gradient| {
                        gradient.style_at(usize::from(offset), usize::from(width), matched)
                    });
                    let style = if is_current {
                        style.add_modifier(current_style)
                    } else {
                        style
                    };
                    buf.set_style(
                        Rect {
                            x: x + offset,
                            y,
                            width: 1,
                            height: 1,
                        },
                        style,
                    );
                }
            }
        }
    }
}
