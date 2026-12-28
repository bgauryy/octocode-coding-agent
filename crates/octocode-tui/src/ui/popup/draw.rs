//! Drawing (`SelectList.render`): rows, label column, window and foot.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Drawing (`SelectList.render`)
// ---------------------------------------------------------------------------------------------------------------

/// The end of `text` that fits `max`, with a leading `…` when it was cut (the nearest directories stay).
fn truncate_left(text: &str, max: usize) -> String {
    if str_width(text) <= max {
        return text.to_string();
    }
    let mut tail: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for grapheme in text.graphemes(true).rev() {
        let width = grapheme_width(grapheme);
        if used + width > max.saturating_sub(1) {
            break;
        }
        tail.push(grapheme);
        used += width;
    }
    tail.reverse();
    format!(
        "{ell}{}",
        tail.concat(),
        ell = crate::theme::glyphs::set().ellipsis
    )
}

/// `src/ui/popup.rs` as `src/ui/`; empty at the top level.
fn parent_directory(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rfind('/').map_or("", |at| &trimmed[..=at])
}

struct RowStyles {
    pub(super) selected: Style,
    selected_match: Style,
    pub(super) plain: Style,
    pub(super) matched: Style,
    pub(super) directory: Style,
    pub(super) description: Style,
}

impl RowStyles {
    pub(super) fn new(theme: &Theme) -> Self {
        Self {
            selected: theme.style(Token::Accent),
            selected_match: theme.bold(Token::Accent),
            plain: Style::default(),
            matched: theme.bold(Token::Accent),
            directory: theme.style(Token::MdLink),
            description: theme.style(Token::Muted),
        }
    }
}

fn row_prefix(selected: bool) -> String {
    crate::ui::list_row::cursor_text(selected)
}

fn command_row(
    item: &PopupItem,
    selected: bool,
    width: usize,
    column: usize,
    styles: &RowStyles,
) -> Vec<Span<'static>> {
    let prefix = row_prefix(selected);
    let prefix_width = str_width(&prefix);
    let style = if selected {
        styles.selected
    } else {
        styles.plain
    };
    if !item.description.is_empty() && width > 40 {
        let effective = column.min(width.saturating_sub(prefix_width + 4)).max(1);
        let max_primary = effective
            .saturating_sub(crate::ui::design::space::GAP)
            .max(1);
        let value = clip(&item.label, max_primary);
        let value_width = str_width(&value);
        let spacing = " ".repeat(effective.saturating_sub(value_width).max(1));
        let start = prefix_width + value_width + spacing.len();
        let remaining = width as isize - start as isize - 2;
        if remaining > MIN_DESCRIPTION as isize {
            let description = truncate(&item.description, remaining as usize).into_owned();
            return if selected {
                vec![Span::styled(
                    format!("{prefix}{value}{spacing}{description}"),
                    styles.selected,
                )]
            } else {
                vec![
                    Span::styled(format!("{prefix}{value}"), style),
                    Span::styled(format!("{spacing}{description}"), styles.description),
                ]
            };
        }
    }
    let max_width = width.saturating_sub(prefix_width + 2).max(1);
    vec![Span::styled(
        format!("{prefix}{}", clip(&item.label, max_width)),
        style,
    )]
}

fn path_row(
    item: &PopupItem,
    selected: bool,
    width: usize,
    styles: &RowStyles,
) -> Vec<Span<'static>> {
    let prefix = row_prefix(selected);
    let prefix_width = str_width(&prefix);
    let shown = clip(&item.label, width.saturating_sub(prefix_width + 2).max(1));
    let clipped = shown != item.label;
    let shown_chars = shown.chars().count();
    let base = if selected {
        styles.selected
    } else if item.kind == ItemKind::Directory {
        styles.directory
    } else {
        styles.plain
    };
    let highlight = if selected {
        styles.selected_match
    } else {
        styles.matched
    };
    let mut spans = vec![Span::styled(
        prefix,
        if selected {
            styles.selected
        } else {
            styles.plain
        },
    )];
    let mut run = String::new();
    let mut run_matched = false;
    for (offset, ch) in shown.chars().enumerate() {
        let is_ellipsis = clipped && offset + 1 == shown_chars;
        let is_match = !is_ellipsis && item.matches.contains(&offset);
        if is_match != run_matched && !run.is_empty() {
            spans.push(Span::styled(
                std::mem::take(&mut run),
                if run_matched { highlight } else { base },
            ));
        }
        run_matched = is_match;
        run.push(ch);
    }
    if !run.is_empty() {
        spans.push(Span::styled(
            run,
            if run_matched { highlight } else { base },
        ));
    }
    let parent = parent_directory(&item.description);
    let room = width as isize - prefix_width as isize - str_width(&shown) as isize - 4;
    if !parent.is_empty() && room > 3 {
        spans.push(Span::styled(
            format!("  {}", truncate_left(parent, room as usize)),
            if selected {
                styles.selected
            } else {
                styles.description
            },
        ));
    }
    spans
}

/// The label column: the widest label in view plus a gap, within 12..=32 for a `/` list
/// (`SLASH_COMMAND_SELECT_LIST_LAYOUT`), else the fixed 32 of a list without a layout.
fn label_column(items: &[PopupItem], slash: bool) -> usize {
    let (min, max) = if slash {
        (COLUMN_MIN, COLUMN_MAX)
    } else {
        (COLUMN_DEFAULT, COLUMN_DEFAULT)
    };
    items
        .iter()
        .map(|item| str_width(&item.label) + crate::ui::design::space::GAP)
        .max()
        .unwrap_or(0)
        .clamp(min, max)
}

/// The rows in view: `[start, end)`, the selection centred.
pub(super) fn window(selected: usize, count: usize, rows: usize) -> (usize, usize) {
    let top = (selected.saturating_sub(rows / 2)).min(count.saturating_sub(rows));
    (top, (top + rows).min(count))
}

/// The foot: `a–b/total` while the list scrolls, then the hint; none when neither shows.
fn foot_text(
    start: usize,
    end: usize,
    count: usize,
    hint: Option<&str>,
    width: usize,
) -> Option<String> {
    let position = (start > 0 || end < count).then(|| {
        format!(
            "{}{}{end}/{count}",
            start + 1,
            crate::theme::glyphs::set().range_dash
        )
    });
    let text = match (position, hint) {
        (None, None) => return None,
        (Some(position), Some(hint)) => format!("  {position}  {hint}"),
        (Some(text), None) => format!("  {text}"),
        (None, Some(text)) => format!("  {text}"),
    };
    Some(truncate(&text, width).into_owned())
}

/// Placement bounds handed to [`Popup::render_in`] by `render_root`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PopupPlacement {
    /// Reserved space directly below the editor (never overlapping `below_area` or `footer_area`).
    pub below: Rect,
    /// Topmost row the popup may reach when placed above the editor.
    pub above_limit: u16,
}

/// The popup component (drawn over what is below or above the editor box).
pub struct Popup;

impl Popup {
    /// Renders the already-synced popup within `placement`, clipping visible rows when neither side fits full
    /// `max_visible` so the popup never overwrites `footer_area` or disappears. Returns the drawn bounds.
    pub fn render_in(
        ctx: &Ctx<'_>,
        placement: PopupPlacement,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) -> Option<Rect> {
        let popup = &view.popup;
        if !popup.is_open() {
            return None;
        }
        let editor = view.editor.area;
        if editor.width < 4 || editor.height == 0 {
            return None;
        }
        // The editor's content columns: inside the box (`│ `) and its `editorPaddingX` (`Editor.render`).
        let geometry = crate::ui::editor::geometry(
            editor.width,
            ctx.store.session.meta.settings.editor_padding_x,
        );
        let inset = if geometry.boxed { BOX_INSET } else { 0 } + geometry.padding;
        let x = editor.x + inset;
        let width = geometry
            .content
            .min(editor.width.saturating_sub(inset))
            .max(1);
        let width_cells = usize::from(width);
        let theme = ctx.theme;
        let styles = RowStyles::new(theme);
        let max_vis = max_visible(ctx.store);
        let hint = popup
            .prefix
            .starts_with('@')
            .then(|| file_hint(popup.enter_runs_line(ctx.store)));

        let room_below = placement.below.height;
        let room_above = editor.y.saturating_sub(placement.above_limit);
        let full_rows = if popup.items.is_empty() {
            1usize
        } else {
            let shown = popup.items.len().min(max_vis);
            let has_foot = popup.items.len() > shown || hint.is_some();
            shown + usize::from(has_foot)
        };
        let full_height = u16::try_from(full_rows).unwrap_or(u16::MAX);
        let (place_below, avail_height) = if room_below >= full_height && room_below > 0 {
            (true, full_height)
        } else if room_above >= full_height && room_above > 0 {
            (false, full_height)
        } else if room_below >= room_above && room_below > 0 {
            (true, room_below)
        } else if room_above > 0 {
            (false, room_above)
        } else {
            return None;
        };

        // The lines: item rows (with their item index), then the foot; or the one placeholder row.
        let mut lines: Vec<(Line<'static>, Option<usize>)> = Vec::new();
        if popup.items.is_empty() {
            let text = popup.empty_text.clone().unwrap_or_default();
            lines.push((
                Line::from(Span::styled(
                    truncate(&format!("  {text}"), width_cells).into_owned(),
                    styles.description,
                )),
                None,
            ));
        } else {
            let avail_usize = usize::from(avail_height);
            let need_foot = avail_usize >= 2 && (popup.items.len() > avail_usize || hint.is_some());
            let item_cap = if need_foot {
                avail_usize.saturating_sub(1).min(max_vis).max(1)
            } else {
                avail_usize.min(max_vis).max(1)
            };
            let (start, end) = window(popup.selected, popup.items.len(), item_cap);
            let column = label_column(
                &popup.items[start..end],
                matches!(popup.kind, Some(PopupKind::Command | PopupKind::Skill)),
            );
            for index in start..end {
                let item = &popup.items[index];
                let selected = index == popup.selected;
                let spans = match item.kind {
                    ItemKind::File | ItemKind::Directory => {
                        path_row(item, selected, width_cells, &styles)
                    }
                    ItemKind::Command | ItemKind::Plain => {
                        command_row(item, selected, width_cells, column, &styles)
                    }
                };
                lines.push((Line::from(spans), Some(index)));
            }
            if need_foot
                && let Some(foot) =
                    foot_text(start, end, popup.items.len(), hint.as_deref(), width_cells)
            {
                let style = if hint.is_some() {
                    theme.style(Token::Dim)
                } else {
                    styles.description
                };
                lines.push((Line::from(Span::styled(foot, style)), None));
            }
        }

        let height = u16::try_from(lines.len())
            .unwrap_or(u16::MAX)
            .min(avail_height);
        if height == 0 {
            return None;
        }
        let y0 = if place_below {
            placement.below.y
        } else {
            editor.y.saturating_sub(height)
        };
        let bounds = Rect {
            x,
            y: y0,
            width,
            height,
        }
        .intersection(buf.area);
        if bounds.is_empty() {
            return None;
        }
        Clear.render(bounds, buf);
        view.interact
            .add(Region::scrollable(bounds, Target::Popup).accepts(Accepts::SCROLL));
        let row_width = usize::from(bounds.width);
        for (offset, (line, item)) in lines.iter().enumerate().take(usize::from(bounds.height)) {
            let y = bounds.y + u16::try_from(offset).unwrap_or(0);
            if *item == Some(popup.selected) {
                let row_rect = Rect {
                    x: bounds.x,
                    y,
                    width: bounds.width,
                    height: 1,
                };
                buf.set_style(row_rect, crate::ui::design::selected_row_style(theme));
            }
            let clipped = crate::text::truncate_line(line, row_width);
            buf.set_line(bounds.x, y, &clipped, bounds.width);
            if let Some(index) = item {
                view.interact.add(
                    Region::new(
                        Rect {
                            x: bounds.x,
                            y,
                            width: bounds.width,
                            height: 1,
                        },
                        Target::PopupItem(*index),
                    )
                    .hover(HoverStyle::Bg(Token::SelectedBg)),
                );
            }
        }
        view.overlay_rects.push(bounds);
        // The progress row counts up, and a miss re-ranks when the rebuild lands: a timer, so only while focused
        // (`kind: "info"` ticks through reduced motion). An idle list asks for no frame.
        let waiting = view.popup.indexing
            || (view.popup.awaiting_refresh
                && view.popup.kind == Some(PopupKind::File)
                && ctx.store.session.files_status.building);
        if waiting && ctx.focused {
            view.request_frame_in(INDEXING_TICK);
        }
        Some(bounds)
    }
}

impl Component for Popup {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        0
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        view.popup.sync(ctx.store);
        let editor = view.editor.area;
        let below_y = editor.y.saturating_add(editor.height);
        let below = Rect {
            x: editor.x,
            y: below_y,
            width: editor.width.min(buf.area.width),
            height: buf.area.bottom().saturating_sub(below_y),
        };
        let _ = Self::render_in(
            ctx,
            PopupPlacement {
                below,
                above_limit: area.y,
            },
            buf,
            view,
        );
    }
}
