//! Overlays painted over the rows: selection, search matches, scrollbar, pill, flashes and the search box.

use super::*;
use crate::ui::design::Stress as _;

mod highlights;
pub(super) use highlights::{paint_search_matches, paint_selection};

/// The scrollbar in the last column of `body` (the whole transcript area): `│` track, `┃` thumb (`█` while hovered
/// or dragged); `auto` shows it for a second after the view moves, `always` keeps it, `hidden` never draws it.
/// Registers its region so hover reveals it and a press pages or drags. Returns its column when it is drawn.
pub(super) fn paint_scrollbar(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
    total: usize,
    top: usize,
) -> Option<u16> {
    if view.inline.is_some() {
        view.transcript.scrollbar = None;
        view.transcript.scrollbar_visible = false;
        return None;
    }
    let column = body.right().saturating_sub(1);
    let mode = ctx
        .store
        .session
        .meta
        .settings
        .interaction
        .scrollbar
        .as_str();
    let geometry = if mode == "hidden" {
        None
    } else {
        scroll::scrollbar_geometry(column, body.y, body.height, total, top)
    };
    let st = &mut view.transcript;
    st.scrollbar = geometry;
    st.scrollbar_visible = false;
    if mode == "hidden" {
        return None;
    }
    if mode == "always" && geometry.is_none() {
        // Nothing to scroll: the column is still drawn, with a thumb as long as the track.
        paint_scrollbar_column(
            ctx,
            body,
            buf,
            view,
            column,
            crate::theme::glyphs::set().scroll_thumb,
            |_| true,
        );
        view.transcript.scrollbar_visible = true;
        return Some(column);
    }
    if st.scrollbar_poke {
        st.scrollbar_poke = false;
        st.scrollbar_until = Some(ctx.now + scroll::SCROLLBAR_HIDE);
    }
    let geometry = geometry?;
    let region_rect = Rect {
        x: column,
        y: body.y,
        width: 1,
        height: body.height,
    };
    let scrollbar_target = Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    };
    let pointer_on_col = view.pointer.position.is_some_and(|pos| {
        if !(pos.x == column && pos.y >= body.y && pos.y < body.bottom()) {
            return false;
        }
        // In `"auto"` mode, hovering an interactive cell button/link at `column` (such as `[copy]`, a link, or a
        // path) must not summon the scrollbar on top of that control and shadow its click.
        !matches!(
            view.interact.find(pos, Accepts::CLICK).map(|r| &r.target),
            Some(
                Target::CopyCode(_)
                    | Target::Link { .. }
                    | Target::Path { .. }
                    | Target::BatchToggle(_)
            )
        )
    });
    let active = view.pointer.hovered.as_ref() == Some(&scrollbar_target)
        || pointer_on_col
        || view.transcript.scrollbar_grab.is_some();
    let st = &mut view.transcript;
    let remaining = st
        .scrollbar_until
        .map(|until| until.saturating_duration_since(ctx.now))
        .filter(|left| !left.is_zero());
    let visible = active || mode == "always" || remaining.is_some();
    if !active
        && mode != "always"
        && let Some(left) = remaining
    {
        view.request_frame_in(left);
    }
    if visible || view.transcript.scrollbar_grab.is_some() {
        if mode == "always" || view.transcript.scrollbar_grab.is_some() {
            view.interact.add(
                Region::new(region_rect, scrollbar_target)
                    .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
            );
        } else {
            // In `"auto"` mode, split the 1-column scrollbar region around interactive cell controls (`CopyCode`,
            // `Link`, `Path`, `BatchToggle`) that occupy `column` so clicking `[copy]` on the right margin works even
            // while the transient `"auto"` scrollbar is visible.
            let mut seg_start = body.y;
            for y in body.y..body.bottom() {
                let pos = Position { x: column, y };
                let blocked = matches!(
                    view.interact.find(pos, Accepts::CLICK).map(|r| &r.target),
                    Some(
                        Target::CopyCode(_)
                            | Target::Link { .. }
                            | Target::Path { .. }
                            | Target::BatchToggle(_)
                    )
                );
                if blocked {
                    if y > seg_start {
                        view.interact.add(
                            Region::new(
                                Rect::new(column, seg_start, 1, y - seg_start),
                                scrollbar_target.clone(),
                            )
                            .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
                        );
                    }
                    seg_start = y + 1;
                }
            }
            if body.bottom() > seg_start {
                view.interact.add(
                    Region::new(
                        Rect::new(column, seg_start, 1, body.bottom() - seg_start),
                        scrollbar_target,
                    )
                    .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
                );
            }
        }
    }
    if !visible {
        return None;
    }
    view.transcript.scrollbar_visible = true;
    let set = crate::theme::glyphs::set();
    let glyph = if active {
        set.scroll_thumb_active
    } else {
        set.scroll_thumb
    };
    paint_scrollbar_column(ctx, body, buf, view, column, glyph, |y| {
        geometry.on_thumb(y)
    });
    Some(column)
}

/// The transcript's scrollbar column: the shared widget, leaving image rows whole (`replaceScrollbarCell`).
fn paint_scrollbar_column(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &ViewState,
    column: u16,
    glyph: &str,
    thumb_at: impl Fn(u16) -> bool,
) {
    crate::ui::widgets::scrollbar::paint_column(
        ctx.theme,
        body,
        buf,
        column,
        glyph,
        thumb_at,
        |y| is_image_row(&view.transcript, y),
    );
}

/// The jump-to-latest label on the last row, centred, when the view left the end.
pub(super) fn paint_pill(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
    total: usize,
    top: usize,
    following: bool,
    scrollbar_column: Option<u16>,
) {
    if following || body.height == 0 {
        return;
    }
    let row = body.bottom() - 1;
    if is_image_row(&view.transcript, row) {
        return;
    }
    let viewport = usize::from(body.height);
    let rows_below = total.saturating_sub(top + viewport);
    let percent = scroll::percent(top, total, viewport);
    // `keyText("tui.altScreen.bottom")`: every bound key as hints print them, nothing when unbound.
    let key = ctx.store.keymap.shortcut_text(cmd::BOTTOM);
    let key = (key != "unbound").then_some(key);
    let label = scroll::pill_label(
        rows_below,
        percent,
        view.transcript.arrivals.arrived > 0,
        key.as_deref(),
    );
    let label = truncate(&label, usize::from(body.width)).into_owned();
    let label_width = u16::try_from(str_width(&label)).unwrap_or(0);
    let column = body.x + (body.width.saturating_sub(label_width)) / 2;
    let right_edge = scrollbar_column.unwrap_or(body.right());
    let available = usize::from(right_edge.saturating_sub(column));
    let text = truncate(&label, available).into_owned();
    let text_width = u16::try_from(str_width(&text)).unwrap_or(0);
    if text_width == 0 {
        return;
    }
    blank_if_cut(buf, row, body.x, column, text_width, right_edge);
    let style = crate::ui::design::selected_row_style(ctx.theme).fg(ctx.theme.fg(Token::Text));
    buf.set_stringn(column, row, &text, usize::from(text_width), style);
    view.interact.add(Region::new(
        Rect {
            x: column,
            y: row,
            width: text_width,
            height: 1,
        },
        Target::JumpToBottom,
    ));
}

/// Flash notices right-aligned over the top rows, oldest first, in reverse video.
pub(super) fn paint_flashes(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    let live: Vec<_> = ctx.store.transcript.live_flashes(ctx.now).collect();
    for (index, flash) in live.iter().enumerate() {
        let Ok(offset) = u16::try_from(index) else {
            break;
        };
        if offset >= body.height {
            break;
        }
        let y = body.y + offset;
        view.request_frame_in(flash.expires().saturating_duration_since(ctx.now));
        // `truncateToWidth(" message ", width, "")`.
        let text = crate::text::clip(&format!(" {} ", flash.text), usize::from(body.width));
        let text_width = u16::try_from(str_width(&text)).unwrap_or(0);
        if text_width == 0 {
            continue;
        }
        let column = body.right().saturating_sub(text_width);
        // An image row keeps its image beside the flash; a text row the flash would cut is blanked.
        if !is_image_row(&view.transcript, y) {
            blank_if_cut(buf, y, body.x, column, text_width, body.right());
        }
        buf.set_stringn(
            column,
            y,
            &text,
            usize::from(text_width),
            Style::default().emphasize(crate::ui::design::Emphasis::Reverse),
        );
    }
}

/// The search box with its button regions.
pub(super) fn paint_search_box(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    if !view.transcript.search.open || body.height == 0 {
        return;
    }
    let rect = search::box_rect(body);
    if rect.width == 0 || rect.height == 0 {
        return;
    }
    // The first bound key as hints print it; the box capitalizes each part (`Shift+Enter`, `Option+N` on macOS).
    let keymap = &ctx.store.keymap;
    let platform = KeyPlatform::from_host(ctx.store.session.meta.platform.as_deref());
    let key_text = |command: &str| {
        keymap
            .keys(command)
            .first()
            .map(|key| format_key_text(key, platform))
    };
    let previous = key_text(cmd::SEARCH_PREVIOUS);
    let next = key_text(cmd::SEARCH_NEXT);
    let st = &view.transcript;
    let result = st
        .search
        .result_text(usize::from(rect.width.saturating_sub(2)));
    let styles = BoxStyles {
        base: ctx.theme.style(Token::Text),
        dim: ctx.theme.style(Token::Dim),
        hovered: ctx
            .theme
            .style(Token::Text)
            .emphasize(crate::ui::design::Emphasis::Underline),
    };
    let render = search::render_box(
        rect.width,
        &st.search.query,
        st.search.cursor,
        &result,
        previous.as_deref(),
        next.as_deref(),
        // Hover underlines a button through its region's `HoverStyle`, after the draw.
        None,
        styles,
    );
    for (offset, line) in render.lines.iter().enumerate() {
        let Ok(offset) = u16::try_from(offset) else {
            break;
        };
        if offset >= rect.height {
            break;
        }
        buf.set_line(rect.x, rect.y + offset, line, rect.width);
    }
    view.interact.add(
        Region::new(
            rect,
            Target::Custom {
                owner: CUSTOM_OWNER,
                id: CUSTOM_SEARCH_BOX,
            },
        )
        .accepts(Accepts::CLICK | Accepts::DRAG),
    );
    if rect.height >= 3 {
        for (span, id) in [
            (render.buttons.previous, CUSTOM_SEARCH_PREVIOUS),
            (render.buttons.next, CUSTOM_SEARCH_NEXT),
        ] {
            if let Some((start, end)) = span {
                view.interact.add(
                    Region::new(
                        Rect {
                            x: rect.x + start,
                            y: rect.y + 2,
                            width: end.saturating_sub(start),
                            height: 1,
                        },
                        Target::Custom {
                            owner: CUSTOM_OWNER,
                            id,
                        },
                    )
                    .hover(HoverStyle::Underline),
                );
            }
        }
    }
}
