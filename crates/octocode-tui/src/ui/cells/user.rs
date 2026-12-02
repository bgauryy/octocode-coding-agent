//! User message cell: `▎` accent bar in the first pad cell, Markdown body (source list markers and backslash escapes
//! kept) in `userMessageText` on the user surface with one surface row above and below, never folded. Each text block
//! is its own box and attachments sit between them in content order; a skill invocation draws its skill block first.
//!
//! OSC 133 zones are not drawn: the cell layout
//! has no row marks yet. Source: `user-message.ts`, `user-message-render.ts`.

use ratatui::text::{Line, Span};

use crate::protocol::{ContentBlock, Message};
use crate::store::Cell;
use crate::theme::{SurfaceFill, Token, glyphs};
use crate::ui::cells::notice::{blank, fill_row, pad_of, sanitize, spaces};
use crate::ui::cells::summary::{parse_skill_block, skill_layout};
use crate::ui::cells::{CellLayout, assistant};
use crate::ui::component::Ctx;
use crate::ui::markdown;

/// `withoutSourceHeader`: the event loop's leading `[src <origin>] t<0-4>` headers, which the model reads and a
/// person does not.
pub fn without_source_header(text: &str) -> &str {
    let mut rest = text;
    while let Some(after) = rest.strip_prefix("[src ") {
        let Some(close) = after.find([']', '\n']) else {
            break;
        };
        if after.as_bytes().get(close) != Some(&b']') {
            break;
        }
        let Some(tier) = after[close + 1..].strip_prefix(" t") else {
            break;
        };
        let mut chars = tier.chars();
        if !chars
            .next()
            .is_some_and(|digit| ('0'..='4').contains(&digit))
        {
            break;
        }
        let tail = chars.as_str();
        rest = if let Some(tail) = tail.strip_prefix("\r\n") {
            tail
        } else if let Some(tail) = tail.strip_prefix('\n').or_else(|| tail.strip_prefix(' ')) {
            tail
        } else if tail.is_empty() {
            tail
        } else {
            break;
        };
    }
    rest
}

/// One drawn piece of a user message, in content order.
enum Piece<'a> {
    Text(String),
    Attachment(&'a ContentBlock),
}

/// The message's pieces: each text block (its fetched full text when it arrived), each attachment; else `text`.
fn pieces<'a>(message: &'a Message, ctx: &Ctx<'_>) -> Vec<Piece<'a>> {
    match &message.content {
        Some(content) if !content.is_empty() => content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(Piece::Text(assistant::full_text(
                    ctx,
                    &text.text,
                    text.full.as_ref(),
                ))),
                ContentBlock::ToolCall(_) => None,
                other => Some(Piece::Attachment(other)),
            })
            .collect(),
        _ => vec![Piece::Text(message.text.clone())],
    }
}

/// One text block's box (`MarkedMarkdown`, paddingY 1): a surface row, the body rows with the bar, a surface row.
/// Every row is filled to `width`, so the user surface spans the row.
fn user_box(text: &str, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let theme = ctx.theme;
    let pad = pad_of(ctx);
    let surface = theme.surface_fill(
        SurfaceFill::User,
        ctx.store.session.meta.settings.surface_fills,
    );
    let inner = width.saturating_sub(pad.saturating_mul(2)).max(1);
    let options = markdown::Options {
        preserve_markers: true,
        preserve_escapes: true,
        ..markdown::Options::default()
    };
    let body = markdown::render_with(
        text,
        ctx,
        inner,
        theme.style(Token::UserMessageText),
        0,
        &options,
    );
    if body.lines.is_empty() {
        return CellLayout::default();
    }
    let bar = |row: Vec<Span<'static>>| -> Line<'static> {
        // The bar replaces the first pad cell; with no pad there is no cell for it.
        let mut spans = Vec::with_capacity(row.len() + 2);
        if pad > 0 {
            spans.push(Span::styled(
                glyphs::set().user_bar,
                theme.style(Token::Accent),
            ));
            if pad > 1 {
                spans.push(spaces(pad - 1));
            }
        }
        spans.extend(row);
        fill_row(Line::from(spans), width).style(surface)
    };
    let mut layout = CellLayout::default();
    layout.lines.push(bar(Vec::new()));
    for line in body.lines {
        layout.lines.push(bar(line.spans));
    }
    layout.lines.push(bar(Vec::new()));
    layout.blocks = body
        .blocks
        .into_iter()
        .map(|mut block| {
            block.row += 1;
            block
        })
        .collect();
    layout.regions = body
        .regions
        .into_iter()
        .map(|mut region| {
            region.row += 1;
            region.col += pad;
            region
        })
        .collect();
    layout
}

pub fn layout(cell: &Cell, message: &Message, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let pieces = pieces(message, ctx);
    let only_text = pieces.iter().all(|piece| matches!(piece, Piece::Text(_)));
    let joined: String = pieces
        .iter()
        .filter_map(|piece| match piece {
            Piece::Text(text) => Some(text.as_str()),
            Piece::Attachment(_) => None,
        })
        .collect();
    // `if (!message.content?.length && !text) return;`
    let has_content = message
        .content
        .as_ref()
        .is_some_and(|content| !content.is_empty());
    if !has_content && joined.is_empty() {
        return CellLayout::default();
    }
    // `Spacer(1)` before the row when the transcript already has rows.
    let first_visible = ctx
        .store
        .transcript
        .visible()
        .next()
        .is_some_and(|first| first.id == cell.id);
    let mut layout = CellLayout::default();
    if !first_visible {
        layout.lines.push(blank());
    }

    // A skill invocation (text blocks only): the skill block, then the rest of the message as a normal user row.
    let skill = only_text
        .then(|| parse_skill_block(&sanitize(without_source_header(&joined))))
        .flatten();
    if let Some(skill) = skill {
        layout.append(skill_layout(cell, &skill, ctx, width));
        if let Some(rest) = skill.user_message {
            layout.lines.push(blank());
            layout.append(user_box(&rest, ctx, width));
        }
        return layout;
    }

    for piece in &pieces {
        match piece {
            Piece::Text(text) => {
                layout.append(user_box(&sanitize(without_source_header(text)), ctx, width));
            }
            Piece::Attachment(block) => {
                layout.append(assistant::attachment_layout(block, ctx, width));
            }
        }
    }
    layout
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::store::Store;
    use crate::text::str_width;
    use crate::ui::cells::notice::testing::*;

    fn user_cell(value: serde_json::Value) -> Cell {
        let mut base = json!({"id": "u1", "role": "user", "complete": true, "text": ""});
        if let (Some(target), Some(extra)) = (base.as_object_mut(), value.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        cell(serde_json::from_value(base).expect("message json"))
    }

    fn lay(cell: &Cell, store: &Store, width: u16) -> CellLayout {
        with_ctx(store, |ctx| {
            super::layout(cell, cell.message().expect("message"), ctx, width)
        })
    }

    #[test]
    fn draws_the_bar_over_the_first_pad_cell_with_surface_rows_around() {
        let store = Store::new();
        let layout = lay(&user_cell(json!({"text": "hello"})), &store, 30);
        // A lone cell is the first visible one only when the store holds it; here a spacer precedes it.
        assert_eq!(rows(&layout), vec!["", "▎", "▎hello", "▎"]);
        let buf = draw(&layout, 30);
        assert_eq!(buffer_row(&buf, 2), "▎hello");
        // The surface covers the whole row, the pad on the right included.
        let surface = with_ctx(&store, |ctx| {
            ctx.theme.surface_fill(SurfaceFill::User, false).bg
        });
        assert!(surface.is_some());
        for y in 1..=3 {
            assert_eq!(Some(buf[(29, y)].bg), surface, "row {y}");
        }
        assert_ne!(Some(buf[(29, 0)].bg), surface);
        // The bar is the accent colour on the surface.
        let accent = with_ctx(&store, |ctx| ctx.theme.style(Token::Accent).fg);
        assert_eq!(Some(buf[(0, 2)].fg), accent);
    }

    #[test]
    fn output_pad_zero_has_no_bar_and_wider_pads_indent_the_text() {
        let mut store = Store::new();
        store.session.meta.settings.output_pad = 0;
        let rows0 = rows(&lay(&user_cell(json!({"text": "hi"})), &store, 20));
        assert_eq!(rows0, vec!["", "", "hi", ""]);
        store.session.meta.settings.output_pad = 3;
        let rows3 = rows(&lay(&user_cell(json!({"text": "hi"})), &store, 20));
        assert_eq!(rows3[2], "▎  hi");
    }

    #[test]
    fn wraps_inside_both_pads_and_never_folds() {
        let store = Store::new();
        let body = (0..300)
            .map(|i| format!("w{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        let layout = lay(&user_cell(json!({"text": body})), &store, 24);
        assert!(layout.lines.len() > 40);
        for row in rows(&layout) {
            assert!(str_width(&row) <= 23, "{row:?}");
        }
        assert!(
            rows(&layout)
                .iter()
                .all(|row| !row.contains("lines hidden"))
        );
        assert!(layout.regions.is_empty());
    }

    #[test]
    fn source_markers_and_escapes_are_kept() {
        let store = Store::new();
        let cell = user_cell(json!({"text": "3) third\n4) fourth\n\nnot \\*emphasis\\*"}));
        let rows = rows(&lay(&cell, &store, 40));
        assert!(rows.iter().any(|row| row.contains("3) third")), "{rows:?}");
        assert!(rows.iter().any(|row| row.contains("4) fourth")), "{rows:?}");
        assert!(
            rows.iter().any(|row| row.contains("not \\*emphasis\\*")),
            "{rows:?}"
        );
    }

    #[test]
    fn each_text_block_is_its_own_box_and_source_headers_are_removed() {
        let store = Store::new();
        let cell = user_cell(json!({
            "text": "[src tty] t0\none\ntwo",
            "content": [
                {"type": "text", "id": "t1", "text": "[src tty] t0\none"},
                {"type": "text", "id": "t2", "text": "two"}
            ]
        }));
        let rows = rows(&lay(&cell, &store, 30));
        assert_eq!(rows, vec!["", "▎", "▎one", "▎", "▎", "▎two", "▎"]);
        assert_eq!(without_source_header("[src a] t1 [src b] t2 hi"), "hi");
        assert_eq!(without_source_header("[src a] t9 hi"), "[src a] t9 hi");
        assert_eq!(without_source_header("plain"), "plain");
    }

    #[test]
    fn skill_invocation_draws_the_block_then_the_rest() {
        let store = Store::new();
        let text = "<skill name=\"deploy\" location=\"/p/SKILL.md\">\nsteps\n</skill>\n\nship it";
        let rows = rows(&lay(&user_cell(json!({"text": text})), &store, 80));
        // The transcript's spacer and the collapsible's spacer, then the skill head.
        assert_eq!(rows[0], "");
        assert_eq!(rows[1], "");
        assert!(rows[2].starts_with(" [skill] deploy"), "{rows:?}");
        assert!(rows.iter().any(|row| row == "▎ship it"), "{rows:?}");
    }

    #[test]
    fn the_first_row_of_the_transcript_has_no_spacer() {
        let mut store = Store::new();
        let message: Message = serde_json::from_value(json!({
            "id": "u-first", "role": "user", "complete": true, "text": "hello", "order": 0
        }))
        .expect("message json");
        let key = store.transcript.key_for_order(Some(0));
        store.transcript.upsert(
            crate::store::CellId::Message("u-first".to_string()),
            key,
            crate::store::CellBody::Message(Box::new(message)),
        );
        let first = store.transcript.cells().first().cloned().expect("the cell");
        let rows = rows(&lay(&first, &store, 30));
        assert_eq!(rows, vec!["▎", "▎hello", "▎"]);
    }

    #[test]
    fn attachments_keep_their_place_between_text_blocks() {
        let store = Store::new();
        let with_image = user_cell(json!({
            "text": "see",
            "content": [
                {"type": "text", "id": "t1", "text": "see"},
                {"type": "image", "id": "i1", "asset": {"id": "a", "mimeType": "image/png", "size": 10, "name": "x.png"}},
                {"type": "text", "id": "t2", "text": "after"}
            ]
        }));
        let layout = lay(&with_image, &store, 40);
        assert_eq!(layout.blocks.len(), 1);
        let image_row = layout.blocks[0].row;
        let rows = rows(&layout);
        let see = rows.iter().position(|row| row == "▎see");
        let after = rows.iter().position(|row| row == "▎after");
        assert!(see.is_some_and(|see| see < image_row), "{rows:?}");
        assert!(after.is_some_and(|after| after > image_row), "{rows:?}");
    }

    #[test]
    fn empty_messages_draw_nothing_and_attachment_only_messages_draw_the_attachment() {
        let store = Store::new();
        assert!(
            lay(&user_cell(json!({"text": ""})), &store, 30)
                .lines
                .is_empty()
        );
        let only_image = user_cell(json!({
            "content": [
                {"type": "image", "id": "i1", "asset": {"id": "a", "mimeType": "image/png", "size": 10, "name": "x.png"}}
            ]
        }));
        let layout = lay(&only_image, &store, 40);
        assert_eq!(layout.blocks.len(), 1);
        assert_eq!(rows(&layout)[0], "");
    }

    #[test]
    fn wide_text_stays_inside_narrow_widths() {
        let store = Store::new();
        let cell = user_cell(json!({"text": "日本語のテキスト 🎉🎉 mixed with english words"}));
        for width in [6u16, 12, 40] {
            for row in rows(&lay(&cell, &store, width)) {
                assert!(str_width(&row) <= usize::from(width), "{row:?} at {width}");
            }
        }
        for width in [0u16, 1, 2] {
            assert!(!lay(&cell, &store, width).lines.is_empty());
        }
    }
}
