//! Painting the hover style, the context menu and the tooltip.

use super::*;
use crate::ui::design::Stress as _;

/// Paints the hovered target's hover style over every region it registered this frame (a card's toggle rows, both
/// halves of a wrapped link) when the hover policy lets it. Runs after the draw: hover never re-renders a component.
pub fn paint_hover(view: &ViewState, buf: &mut Buffer, theme: &Theme) {
    let Some(target) = view
        .pointer
        .hovered
        .as_ref()
        .filter(|target| view.pointer.hover_paints(target))
    else {
        return;
    };
    for region in view.interact.regions_for(target) {
        apply_hover(buf, region, theme);
    }
}

/// Draws the context menu above everything and registers its rows (call after the layers, before the hover pass).
pub fn paint_menu(ctx: &Ctx<'_>, view: &mut ViewState, buf: &mut Buffer) {
    let Some(menu) = view.pointer.menu.take() else {
        return;
    };
    draw_menu(ctx, &menu, view, buf);
    view.pointer.menu = Some(menu);
}

pub(super) fn draw_menu(ctx: &Ctx<'_>, menu: &ContextMenu, view: &mut ViewState, buf: &mut Buffer) {
    let area = buf.area;
    if area.width < 6 || area.height < 3 || menu.items.is_empty() {
        return;
    }
    let keymap = &ctx.store.keymap;
    let shortcuts: Vec<String> = menu
        .items
        .iter()
        .map(|item| {
            item.command
                .map(|command| keymap.shortcut_text(command))
                .filter(|text| text != "unbound")
                .unwrap_or_default()
        })
        .collect();
    let label_width = menu
        .items
        .iter()
        .map(|item| str_width(&item.label))
        .max()
        .unwrap_or(0);
    let key_width = shortcuts
        .iter()
        .map(|text| str_width(text))
        .max()
        .unwrap_or(0);
    let inner = label_width + if key_width > 0 { key_width + 2 } else { 0 };
    let width = u16::try_from(inner + 4)
        .unwrap_or(area.width)
        .min(area.width);
    let rows = u16::try_from(menu.items.len())
        .unwrap_or(area.height)
        .min(area.height.saturating_sub(2));
    let height = rows + 2;
    let x = menu
        .anchor
        .x
        .min(area.right().saturating_sub(width))
        .max(area.x);
    let y = menu
        .anchor
        .y
        .min(area.bottom().saturating_sub(height))
        .max(area.y);
    let rect = Rect::new(x, y, width, height);

    view.interact.set_z(MENU_Z);
    view.interact.blocker(area, MENU_LAYER);
    view.overlay_rects.push(rect);
    Clear.render(rect, buf);
    crate::ui::design::frame_block(ctx.theme, None, Token::Border).render(rect, buf);
    let text = ctx.theme.style(Token::Text);
    let muted = ctx.theme.style(Token::Muted);
    let selected_bg = crate::ui::design::selected_row_style(ctx.theme);
    let content_width = usize::from(width.saturating_sub(4));
    // Keep the selected row visible when the menu is taller than the screen.
    let first = menu
        .selected
        .saturating_sub(usize::from(rows).saturating_sub(1));
    for (row, index) in (first..menu.items.len())
        .take(usize::from(rows))
        .enumerate()
    {
        let item = &menu.items[index];
        let row_y = rect.y + 1 + u16::try_from(row).unwrap_or(0);
        let row_rect = Rect::new(rect.x + 1, row_y, width - 2, 1);
        // The key shows only beside a readable label; on a narrow screen the label keeps the row.
        let key = shortcuts[index].as_str();
        let key_width = str_width(key);
        let show_key = key_width > 0 && key_width + 2 + MENU_MIN_LABEL <= content_width;
        let (key, label_room) = if show_key {
            (key, content_width - key_width - 2)
        } else {
            ("", content_width)
        };
        let label = truncate(&item.label, label_room).into_owned();
        let pad = content_width
            .saturating_sub(str_width(&label))
            .saturating_sub(str_width(key));
        let is_selected = index == menu.selected;
        let base = if is_selected {
            text.patch(selected_bg)
                .emphasize(crate::ui::design::Emphasis::Strong)
        } else {
            text
        };
        let line = Line::from(vec![
            Span::styled(" ", base),
            Span::styled(label, base),
            Span::styled(" ".repeat(pad), base),
            Span::styled(key.to_string(), if is_selected { base } else { muted }),
            Span::styled(" ", base),
        ]);
        buf.set_line(row_rect.x, row_y, &line, row_rect.width);
        view.interact.add(
            Region::new(row_rect, Target::MenuItem(index))
                .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER),
        );
    }
}

/// Draws the tooltip of the hovered region once the pointer rested on it for `TOOLTIP_DWELL`: wrapped to at most
/// `TOOLTIP_MAX_WIDTH`, above the pointer (below when there is no room), kept on screen. A press or wheel hides it;
/// it asks for the frame that shows it, and for none afterwards. Only with extras while hover paints,
/// never under a screen reader or while unfocused.
pub fn paint_tooltip(ctx: &Ctx<'_>, view: &mut ViewState, buf: &mut Buffer, now: Instant) {
    let pointer = &view.pointer;
    if pointer.tooltip_hidden
        || pointer.menu.is_some()
        || pointer.dragging
        || !crate::ui::accessibility::tooltip_allowed(ctx)
        || pointer.options.hover != HoverPolicy::All
    {
        return;
    }
    let (Some(target), Some(since), Some(position)) = (
        pointer.hovered.as_ref(),
        pointer.hover_since,
        pointer.position,
    ) else {
        return;
    };
    let Some(tooltip) = view
        .interact
        .find(position, Accepts::HOVER)
        .filter(|region| &region.target == target)
        .and_then(|region| region.tooltip.clone())
    else {
        return;
    };
    let dwell = now.saturating_duration_since(since);
    if dwell < TOOLTIP_DWELL {
        view.request_frame_in(TOOLTIP_DWELL - dwell);
        return;
    }
    let area = buf.area;
    if area.width < 3 || area.height == 0 {
        return;
    }
    let max_width = usize::from(TOOLTIP_MAX_WIDTH.min(area.width.saturating_sub(2)));
    let lines: Vec<String> = wrap_text(&tooltip, max_width)
        .into_iter()
        .take(usize::from(area.height))
        .collect();
    if lines.is_empty() {
        return;
    }
    let widest = lines.iter().map(|line| str_width(line)).max().unwrap_or(0);
    let width = u16::try_from(widest + 2)
        .unwrap_or(area.width)
        .min(area.width);
    let height = u16::try_from(lines.len()).unwrap_or(area.height);
    let x = position
        .x
        .min(area.right().saturating_sub(width))
        .max(area.x);
    let y = if position.y >= area.y + height {
        position.y - height
    } else {
        (position.y + 1).min(area.bottom().saturating_sub(height))
    };
    view.overlay_rects.push(Rect::new(x, y, width, height));
    let style =
        crate::ui::design::selected_row_style(ctx.theme).patch(ctx.theme.style(Token::Text));
    for (row, line) in lines.iter().enumerate() {
        let pad = usize::from(width).saturating_sub(2 + str_width(line));
        let text = format!(" {line}{} ", " ".repeat(pad));
        buf.set_line(
            x,
            y + u16::try_from(row).unwrap_or(0),
            &Line::from(Span::styled(text, style)),
            width,
        );
    }
}
