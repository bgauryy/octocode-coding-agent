//! Shared text and hit regions for the trust and theme dialogs.
use super::ask::{Content, Hit};
use super::list_kit::{ListRow, RowStyle, row_line};
use crate::text::sanitize::sanitize_terminal_text;
use crate::text::{WrapOptions, truncate_line, wrap_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::Ctx;
use crate::ui::interact::Target;
use ratatui::text::{Line, Span};

fn inert(text: &str) -> String {
    sanitize_terminal_text(text).replace(['\r', '\n'], " ")
}

pub(super) fn paragraph(
    content: &mut Content,
    text: &str,
    style: ratatui::style::Style,
    width: u16,
) {
    let cleaned = sanitize_terminal_text(text).into_owned();
    for line in cleaned.split('\n') {
        let wrapped = wrap_line(
            &Line::from(Span::styled(line.to_string(), style)),
            width.saturating_sub(1).max(1),
            &WrapOptions::default(),
        );
        if wrapped.is_empty() {
            content.lines.push(Line::default());
        }
        for row in wrapped {
            let mut spans = vec![Span::raw(" ")];
            spans.extend(row.spans);
            content.lines.push(Line::from(spans));
        }
    }
}

pub(super) fn numbered_rows<'a>(
    content: &mut Content,
    ctx: &Ctx<'_>,
    width: u16,
    layer: u64,
    cursor_index: usize,
    rows: impl IntoIterator<Item = (&'a str, &'a str)>,
) {
    let theme = ctx.theme;
    let style = RowStyle {
        numbered: true,
        inline: true,
        ..RowStyle::default()
    };
    let first = content.lines.len();
    for (index, (label, note)) in rows.into_iter().enumerate() {
        let selected = index == cursor_index;
        let list_row = ListRow::new(inert(label)).detail(inert(note));
        let line = row_line(
            ctx,
            &list_row,
            selected,
            &style,
            index,
            usize::from(width).saturating_sub(3),
            0,
        );
        let cursor = if selected {
            Span::styled(
                format!("{} ", glyphs::set().cursor),
                theme.style(Token::Accent),
            )
        } else {
            Span::raw("  ")
        };
        let mut spans = vec![Span::raw(" "), cursor];
        spans.extend(line.spans);
        content
            .lines
            .push(truncate_line(&Line::from(spans), usize::from(width)));
        content.hits.push(Hit {
            line: first + index,
            lines: 1,
            col: 0,
            width,
            target: Target::ListRow {
                layer: layer,
                index,
            },
        });
    }
    content.focus = Some((first + cursor_index, first + cursor_index + 1));
}
