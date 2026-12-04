//! Assistant message cell: content blocks in order (Markdown text, thinking runs, images, other attachments),
//! interrupted, error and truncation rows, the long-response fold, citations.
//!
//! Source: `assistant-message.ts`,
//! `assistant-markdown.ts`, `long-response.ts`, `reasoning-label.ts`.

use std::collections::VecDeque;
use std::time::Duration;

use ratatui::style::Style;
use ratatui::text::Line;

use crate::protocol::{Annotation, Asset, ContentBlock, Message, MessageStatus};
use crate::store::Cell;
use crate::text::{WrapOptions, wrap_plain};
use crate::theme::Token;
use crate::ui::cells::notice::{
    RESPONSE_FOLD_ROWS, blank, fold, pad_of, sanitize, spaces, with_pad,
};
use crate::ui::cells::{CellLayout, expanded, thinking};
use crate::ui::component::Ctx;
use crate::ui::markdown;
use crate::ui::markdown::stream::StreamCache;
use crate::ui::rich::RichBlock;
use crate::ui::rich::image::ImageBlock;

/// Whether the message is still streaming.
pub fn is_streaming(message: &Message) -> bool {
    message.status == Some(MessageStatus::Streaming) || !message.complete
}

/// How a turn ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Aborted,
    Error,
    Length,
}

/// The stop reason, read from `stopReason` alone as the Node UI does (`appendStopReasonFooter`): `status` is derived
/// from it on the host (`length` reads `interrupted` there), so it adds nothing.
pub fn stop_of(message: &Message) -> Option<Stop> {
    match message.stop_reason.as_deref() {
        Some("aborted") => Some(Stop::Aborted),
        Some("error") => Some(Stop::Error),
        Some("length") => Some(Stop::Length),
        _ => None,
    }
}

/// `isAbortWording`: the runtime's own "aborted" messages (case-insensitive, optional `AbortError: ` prefix and
/// trailing `.`).
pub fn is_abort_wording(message: Option<&str>) -> bool {
    let text = message.map(str::trim).unwrap_or("");
    let lower = text.strip_suffix('.').unwrap_or(text).to_ascii_lowercase();
    let text = lower
        .strip_prefix("aborterror:")
        .map_or(lower.as_str(), str::trim_start);
    matches!(
        text,
        "this operation was aborted"
            | "the operation was aborted"
            | "request was aborted"
            | "operation aborted"
            | "aborted"
    )
}

/// `interruptedText`: `Interrupted`, or a specific message (a retry's) as it is.
pub fn interrupted_text(message: Option<&str>) -> String {
    let text = message.map(str::trim).unwrap_or("");
    if text.is_empty() || is_abort_wording(Some(text)) {
        "Interrupted".to_string()
    } else {
        text.to_string()
    }
}

/// The text of a block whose preview may be shortened: the fetched full text when the asset has arrived.
pub fn full_text(ctx: &Ctx<'_>, preview: &str, full: Option<&Asset>) -> String {
    if let Some(asset) = full
        && let Some(payload) = ctx.store.transcript.assets.get(&asset.id)
        && payload.encoding == "utf8"
    {
        return payload.data.clone();
    }
    preview.to_string()
}

/// One citation row: `[title, url ?? fileId ?? text]` joined by ` · `.
pub fn annotation_source(annotation: &Annotation) -> String {
    let second = annotation
        .url
        .as_deref()
        .filter(|text| !text.is_empty())
        .or(annotation
            .file_id
            .as_deref()
            .filter(|text| !text.is_empty()))
        .or(annotation.text.as_deref().filter(|text| !text.is_empty()));
    [
        annotation.title.as_deref().filter(|text| !text.is_empty()),
        second,
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ")
}

/// Streaming blocks kept: the reply that streams now (and one or two that just finished).
const STREAM_CACHES: usize = 4;

/// The stable-prefix Markdown rows of the blocks that stream now, by block key, newest last: a delta renders only what
/// follows the last stable paragraph instead of the whole reply (`markdown::stream::render_cached`). The transcript's
/// layout cache owns one and passes it down; a layout built without one (the exit transcript) starts empty.
#[derive(Default)]
pub struct StreamCaches(VecDeque<(String, StreamCache)>);

impl std::fmt::Debug for StreamCaches {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamCaches")
            .field("blocks", &self.0.len())
            .finish()
    }
}

impl StreamCaches {
    /// The committed part of a streaming block as Markdown, through the block's stream cache.
    fn markdown(
        &mut self,
        key: &str,
        committed: &str,
        ctx: &Ctx<'_>,
        width: u16,
        base: Style,
        indent: u16,
    ) -> CellLayout {
        // A streaming reply shows Mermaid as source until it is final.
        let options = markdown::Options {
            plain_diagrams: true,
            ..markdown::Options::default()
        };
        let position = self.0.iter().position(|(id, _)| id == key);
        let mut entry = match position.and_then(|index| self.0.remove(index)) {
            Some(entry) => entry,
            None => (key.to_string(), StreamCache::default()),
        };
        let layout = markdown::stream::render_cached(
            &mut entry.1,
            committed,
            ctx,
            width,
            base,
            indent,
            &options,
        );
        self.0.push_back(entry);
        while self.0.len() > STREAM_CACHES {
            self.0.pop_front();
        }
        layout
    }

    /// Drops the stream cache of a block that stopped streaming.
    fn forget(&mut self, key: &str) {
        self.0.retain(|(id, _)| id != key);
    }
}

/// Markdown while final; committed lines as Markdown and the partial last line as plain text while streaming.
/// The text is trimmed as `contentText(..).trim()` is; a streaming text keeps its end, which the commit
/// boundary reads.
fn text_layout(
    streams: &mut StreamCaches,
    key: &str,
    text: &str,
    streaming: bool,
    ctx: &Ctx<'_>,
    width: u16,
) -> CellLayout {
    let pad = pad_of(ctx);
    let base = ctx.theme.style(Token::Text);
    let inner = width.saturating_sub(pad);
    let text = sanitize(text);
    if !streaming {
        streams.forget(key);
        return markdown::render(text.trim(), ctx, inner, base, pad);
    }
    let split = markdown::stream::split(text.trim_start());
    let mut layout = streams.markdown(key, split.committed, ctx, inner, base, pad);
    if !split.tail.trim().is_empty() {
        layout.lines.extend(wrap_plain(
            split.tail,
            base,
            inner,
            &WrapOptions::indent(spaces(pad)),
        ));
    }
    layout
}

fn dim_rows(text: &str, ctx: &Ctx<'_>, width: u16, pad: u16) -> Vec<Line<'static>> {
    with_pad(
        wrap_plain(
            &sanitize(text),
            ctx.theme.style(Token::Dim),
            width.saturating_sub(pad.saturating_mul(2)).max(1),
            &WrapOptions::default(),
        ),
        pad,
    )
}

/// A non-text block: an image as a rich block (or its text fallback when images are off), anything else as its
/// dim description.
pub fn attachment_layout(block: &ContentBlock, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let ContentBlock::Image(image) = block else {
        return CellLayout::from_lines(dim_rows(&block.plain_text(), ctx, width, 1));
    };
    if !ctx.store.session.meta.settings.show_images {
        let name = image
            .asset
            .name
            .as_deref()
            .unwrap_or(&image.asset.mime_type);
        let text = format!("[Image attachment: {name}, {} bytes]", image.asset.size);
        return CellLayout::from_lines(dim_rows(&text, ctx, width, 1));
    }
    let mut layout = CellLayout::default();
    let block = RichBlock::Image(ImageBlock {
        text: block.plain_text(),
        asset: image.asset.clone(),
        pixel_width: None,
        pixel_height: None,
    });
    let height = crate::ui::accessibility::rich_height(ctx, &block, width);
    layout.push_block(block, height);
    layout
}

/// A footer text (`Text(line, outputPad, 0)`): wrapped inside the output pad on both sides.
fn footer_rows(text: &str, style: Style, ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
    let pad = pad_of(ctx);
    with_pad(
        wrap_plain(
            &sanitize(text),
            style,
            width.saturating_sub(pad.saturating_mul(2)).max(1),
            &WrapOptions::default(),
        ),
        pad,
    )
}

/// The blocks to draw: the content, else the text as one block.
enum Piece<'a> {
    Block(&'a ContentBlock),
    Plain(&'a str),
}

fn pieces(message: &Message) -> Vec<Piece<'_>> {
    match &message.content {
        Some(content) if !content.is_empty() => content.iter().map(Piece::Block).collect(),
        _ => vec![Piece::Plain(&message.text)],
    }
}

pub fn layout(
    cell: &Cell,
    message: &Message,
    ctx: &Ctx<'_>,
    width: u16,
    streams: &mut StreamCaches,
) -> CellLayout {
    let theme = ctx.theme;
    let pad = pad_of(ctx);
    let streaming = is_streaming(message);
    let open = expanded(cell, ctx);
    let stop = stop_of(message);
    let pieces = pieces(message);

    let has_tool_calls = pieces
        .iter()
        .any(|piece| matches!(piece, Piece::Block(ContentBlock::ToolCall(_))));
    // `hasVisibleContent`: anything but a tool call or a blank text (a blank thinking block still counts).
    let visible = pieces.iter().any(|piece| match piece {
        Piece::Plain(text) => !text.trim().is_empty(),
        Piece::Block(ContentBlock::ToolCall(_)) => false,
        Piece::Block(ContentBlock::Text(text)) => !text.text.trim().is_empty(),
        Piece::Block(_) => true,
    });

    let mut layout = CellLayout::default();
    if visible {
        layout.lines.push(blank());
    }

    let interrupted = !streaming && stop.is_some();
    let mut index = 0usize;
    // Thinking runs drawn so far: the next one's index (its click target and override key).
    let mut runs = 0usize;
    while index < pieces.len() {
        match &pieces[index] {
            Piece::Plain(text) => {
                if !text.trim().is_empty() {
                    let key = format!("{}\u{0}text", message.id);
                    let body = text_layout(streams, &key, text, streaming, ctx, width);
                    layout.append(fold_text(body, cell, ctx, open, streaming, width));
                }
                index += 1;
            }
            Piece::Block(ContentBlock::Text(text)) => {
                if !text.text.trim().is_empty() {
                    let full = full_text(ctx, &text.text, text.full.as_ref());
                    let key = format!("{}\u{0}{}", message.id, text.id);
                    let mut body = text_layout(streams, &key, &full, streaming, ctx, width);
                    for annotation in &text.annotations {
                        let source = annotation_source(annotation);
                        if !source.is_empty() {
                            body.lines.extend(dim_rows(&source, ctx, width, pad));
                        }
                    }
                    layout.append(fold_text(body, cell, ctx, open, streaming, width));
                }
                index += 1;
            }
            Piece::Block(ContentBlock::Thinking(_)) => {
                // One run: consecutive thinking blocks.
                let mut ids: Vec<&str> = Vec::new();
                let mut texts: Vec<String> = Vec::new();
                while let Some(Piece::Block(ContentBlock::Thinking(thought))) = pieces.get(index) {
                    ids.push(thought.id.as_str());
                    let text = full_text(ctx, &thought.text, thought.full.as_ref());
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        texts.push(trimmed.to_string());
                    }
                    index += 1;
                }
                // A run with no text (blank or redacted reasoning) draws nothing.
                if texts.is_empty() {
                    continue;
                }
                let has_visible_after = pieces[index..].iter().any(|piece| match piece {
                    Piece::Block(ContentBlock::Text(text)) => !text.text.trim().is_empty(),
                    Piece::Block(ContentBlock::Thinking(thought)) => {
                        !thought.text.trim().is_empty()
                    }
                    _ => false,
                });
                let joined = texts.join("\n\n");
                let run = thinking::Run {
                    index: runs,
                    ids: &ids,
                    text: &joined,
                    active: streaming && index == pieces.len(),
                    interrupted,
                    has_visible_after,
                };
                runs += 1;
                layout.append(thinking::layout(cell, &run, ctx, width));
            }
            // Tool calls draw as their own tool cells.
            Piece::Block(ContentBlock::ToolCall(_)) => index += 1,
            Piece::Block(other) => {
                layout.append(attachment_layout(other, ctx, width));
                index += 1;
            }
        }
    }

    // The stop footer: `Spacer(1)` then the row.
    let error_text = message.error_message.as_deref();
    match stop {
        Some(Stop::Length) => {
            layout.lines.push(blank());
            layout.lines.extend(footer_rows(
                "Response was truncated before completion.",
                theme.style(Token::Error),
                ctx,
                width,
            ));
        }
        Some(Stop::Error) if !is_abort_wording(error_text) => {
            let detail = sanitize(error_text.unwrap_or(""));
            let detail = if detail.is_empty() {
                "Unknown error".to_string()
            } else {
                detail
            };
            let retried = ctx.store.transcript.retried.contains(&message.id);
            let (text, style) = if retried {
                (
                    format!("Retried after error: {detail}"),
                    theme.style(Token::Dim),
                )
            } else {
                (format!("Error: {detail}"), theme.style(Token::Error))
            };
            let rows = CellLayout::from_lines(footer_rows(&text, style, ctx, width));
            layout.lines.push(blank());
            layout.append(fold(rows, &cell.id, ctx, open, RESPONSE_FOLD_ROWS, width));
        }
        // An abort with tool calls shows on their rows.
        Some(Stop::Aborted | Stop::Error) if !has_tool_calls => {
            layout.lines.push(blank());
            layout.lines.extend(footer_rows(
                &interrupted_text(error_text),
                theme.style(Token::Error),
                ctx,
                width,
            ));
        }
        _ => {}
    }
    layout
}

/// A text block is a `LongResponse`: it folds when final, never while it streams.
fn fold_text(
    body: CellLayout,
    cell: &Cell,
    ctx: &Ctx<'_>,
    open: bool,
    streaming: bool,
    width: u16,
) -> CellLayout {
    if streaming {
        return body;
    }
    fold(body, &cell.id, ctx, open, RESPONSE_FOLD_ROWS, width)
}

/// The reply animates nothing of its own: the working row owns the spinner and `Thinking…` is still text.
pub fn animation(_message: &Message, _ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    None
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::store::Store;
    use crate::ui::cells::notice::RESPONSE_HEAD_ROWS;
    use crate::ui::cells::notice::testing::*;
    use crate::ui::interact::Target;

    fn assistant(content: serde_json::Value, extra: serde_json::Value) -> Cell {
        let mut value = json!({
            "id": "a1", "role": "assistant", "text": "", "complete": true, "content": content
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        cell(serde_json::from_value(value).expect("message json"))
    }

    fn lay(cell: &Cell, store: &Store, width: u16) -> CellLayout {
        lay_with(&mut StreamCaches::default(), cell, store, width)
    }

    fn lay_with(streams: &mut StreamCaches, cell: &Cell, store: &Store, width: u16) -> CellLayout {
        with_ctx(store, |ctx| {
            super::layout(cell, cell.message().expect("message"), ctx, width, streams)
        })
    }

    fn text_block(id: &str, text: &str) -> serde_json::Value {
        json!({"type": "text", "id": id, "text": text})
    }

    fn paragraphs(count: usize) -> String {
        (0..count)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    #[test]
    fn tool_only_messages_get_no_leading_blank() {
        let store = Store::new();
        let cell = assistant(
            json!([{"type": "toolCall", "id": "c1", "toolCallId": "t1", "name": "bash", "arguments": {}}]),
            json!({}),
        );
        assert!(lay(&cell, &store, 40).lines.is_empty());
    }

    #[test]
    fn text_gets_a_leading_blank_and_the_output_pad() {
        let store = Store::new();
        let cell = assistant(json!([text_block("x1", "hello world")]), json!({}));
        let layout = lay(&cell, &store, 40);
        let buf = draw(&layout, 40);
        assert_eq!(buffer_row(&buf, 0), "");
        assert_eq!(buffer_row(&buf, 1), " hello world");
    }

    #[test]
    fn blocks_draw_in_order() {
        let store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th1", "text": "ponder"},
                text_block("x1", "answer"),
            ]),
            json!({}),
        );
        let rows = rows(&lay(&cell, &store, 40));
        let thought = rows.iter().position(|row| row.contains("Thought"));
        let answer = rows.iter().position(|row| row.contains("answer"));
        assert!(thought < answer, "{rows:?}");
        // A blank row separates the run from the text that follows.
        let body = rows
            .iter()
            .position(|row| row.contains("ponder"))
            .unwrap_or(0);
        assert_eq!(rows[body + 1], "");
    }

    #[test]
    fn consecutive_thinking_blocks_are_one_run() {
        let store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th-a", "text": "one"},
                {"type": "thinking", "id": "th-b", "text": "two"},
            ]),
            json!({}),
        );
        let rows = rows(&lay(&cell, &store, 40));
        assert_eq!(rows.iter().filter(|row| row.contains("Thought")).count(), 1);
        assert!(rows.iter().any(|row| row.contains("one")));
        assert!(rows.iter().any(|row| row.contains("two")));
    }

    #[test]
    fn two_thinking_runs_toggle_apart_and_a_blank_run_takes_no_index() {
        use crate::store::transcript::TranscriptAction;
        use crate::store::{Action, reduce};
        use crate::ui::interact::Target;
        let mut store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th-1", "text": "first run"},
                {"type": "thinking", "id": "th-blank", "text": " "},
                text_block("x1", "between"),
                {"type": "thinking", "id": "th-2", "text": "second run"},
            ]),
            json!({}),
        );
        let targets = |layout: &CellLayout| {
            let mut found: Vec<usize> = layout
                .regions
                .iter()
                .filter_map(|region| match &region.target {
                    Target::ThinkingToggle(_, run) => Some(*run),
                    _ => None,
                })
                .collect();
            found.dedup();
            found
        };
        assert_eq!(targets(&lay(&cell, &store, 40)), vec![0, 1]);
        // Clicking the second run hides it alone.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.id.clone(),
                run: 1,
            }),
        );
        let rows = rows(&lay(&cell, &store, 40));
        assert!(rows.iter().any(|row| row.contains("first run")), "{rows:?}");
        assert!(
            !rows.iter().any(|row| row.contains("second run")),
            "{rows:?}"
        );
        assert!(rows.iter().any(|row| row.contains("▸ Thought")), "{rows:?}");
    }

    #[test]
    fn blank_and_redacted_thinking_draw_nothing_but_keep_the_spacer() {
        let store = Store::new();
        for block in [
            json!({"type": "thinking", "id": "th-z", "text": "  \n "}),
            json!({"type": "thinking", "id": "th-r", "text": "", "redacted": true}),
        ] {
            let cell = assistant(json!([block]), json!({}));
            let rows = rows(&lay(&cell, &store, 40));
            // `hasVisibleContent` counts a thinking block, so the spacer stays; the run itself draws nothing.
            assert_eq!(rows, vec![String::new()], "{rows:?}");
        }
    }

    #[test]
    fn interrupted_error_truncated_and_retried_footers() {
        let store = Store::new();
        let content = json!([text_block("x1", "partial")]);
        let aborted = assistant(content.clone(), json!({"stopReason": "aborted"}));
        let rows_aborted = rows(&lay(&aborted, &store, 40));
        assert_eq!(
            rows_aborted,
            vec!["", " partial", "", " Interrupted"],
            "{rows_aborted:?}"
        );

        let abort_wording = assistant(
            content.clone(),
            json!({"stopReason": "error", "errorMessage": "This operation was aborted."}),
        );
        let rows_wording = rows(&lay(&abort_wording, &store, 40));
        assert_eq!(
            rows_wording.last().map(String::as_str),
            Some(" Interrupted")
        );

        let failed = assistant(
            content.clone(),
            json!({"stopReason": "error", "errorMessage": "502 bad gateway"}),
        );
        assert_eq!(
            rows(&lay(&failed, &store, 60)).last().map(String::as_str),
            Some(" Error: 502 bad gateway")
        );
        let unknown = assistant(content.clone(), json!({"stopReason": "error"}));
        assert_eq!(
            rows(&lay(&unknown, &store, 60)).last().map(String::as_str),
            Some(" Error: Unknown error")
        );

        let mut retried_store = Store::new();
        retried_store.transcript.retried.insert("a1".to_string());
        let layout = lay(&failed, &retried_store, 60);
        assert_eq!(
            rows(&layout).last().map(String::as_str),
            Some(" Retried after error: 502 bad gateway")
        );
        let dim = layout
            .lines
            .last()
            .and_then(|line| line.spans.last())
            .map(|span| span.style.fg);
        let error_fg = lay(&failed, &store, 60)
            .lines
            .last()
            .and_then(|line| line.spans.last())
            .map(|span| span.style.fg);
        assert_ne!(dim, error_fg);

        let truncated = assistant(content, json!({"stopReason": "length"}));
        assert_eq!(
            rows(&lay(&truncated, &store, 60))
                .last()
                .map(String::as_str),
            Some(" Response was truncated before completion.")
        );
    }

    #[test]
    fn the_status_alone_draws_no_footer() {
        // `status: interrupted` is the host's name for a `length` stop; without `stopReason` nothing is drawn.
        let store = Store::new();
        let cell = assistant(
            json!([text_block("x1", "partial")]),
            json!({"status": "interrupted"}),
        );
        assert_eq!(rows(&lay(&cell, &store, 40)), vec!["", " partial"]);
    }

    #[test]
    fn an_abort_with_tool_calls_leaves_the_interrupt_to_the_tool_rows() {
        let store = Store::new();
        let cell = assistant(
            json!([
                text_block("x1", "running"),
                {"type": "toolCall", "id": "c1", "toolCallId": "t1", "name": "bash", "arguments": {}}
            ]),
            json!({"stopReason": "aborted"}),
        );
        let rows = rows(&lay(&cell, &store, 40));
        assert!(
            rows.iter().all(|row| !row.contains("Interrupted")),
            "{rows:?}"
        );
    }

    #[test]
    fn a_long_error_folds_below_its_spacer() {
        let store = Store::new();
        let detail = (0..40)
            .map(|i| format!("cause {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let cell = assistant(
            json!([]),
            json!({"stopReason": "error", "errorMessage": detail}),
        );
        let rows = rows(&lay(&cell, &store, 60));
        // No content: no leading blank; the footer's spacer, then 12 head rows of the error.
        assert_eq!(rows[0], "");
        assert_eq!(rows[1], " Error: cause 0");
        assert_eq!(rows[12], " cause 11");
        assert!(rows[13].contains("… 22 lines hidden"), "{rows:?}");
        assert_eq!(rows.len(), 1 + RESPONSE_HEAD_ROWS + 1 + 6);
    }

    #[test]
    fn streaming_text_shows_the_partial_line_plain() {
        let store = Store::new();
        let cell = assistant(
            json!([text_block("x1", "\n\n# Title\n\nsecond **par")]),
            json!({"complete": false, "status": "streaming"}),
        );
        let rows = rows(&lay(&cell, &store, 40));
        // Leading blank lines of the reply are trimmed, as `contentText(..).trim()` does.
        assert_eq!(rows[0], "");
        assert!(rows[1].contains("Title"), "{rows:?}");
        assert!(
            rows.iter().any(|row| row.contains("second **par")),
            "{rows:?}"
        );
    }

    #[test]
    fn streamed_markdown_matches_a_fresh_render_as_the_reply_grows() {
        let store = Store::new();
        let full = "intro paragraph\n\n```rust\nfn main() {}\n```\n\nmore text here\n\n- a\n- b\n";
        let mut grown = String::new();
        // One stream cache across the deltas, as the transcript's layout cache keeps it.
        let mut streams = StreamCaches::default();
        for ch in full.chars() {
            grown.push(ch);
            let streaming = assistant(
                json!([text_block("x-grow", &grown)]),
                json!({"id": "a-grow", "complete": false, "status": "streaming"}),
            );
            let cached = rows(&lay_with(&mut streams, &streaming, &store, 30));
            // A fresh render of the same text (a new id: no cache) draws the same rows.
            let fresh_cell = assistant(
                json!([text_block(&format!("x-fresh-{}", grown.len()), &grown)]),
                json!({"id": format!("a-fresh-{}", grown.len()), "complete": false, "status": "streaming"}),
            );
            assert_eq!(cached, rows(&lay(&fresh_cell, &store, 30)), "at {grown:?}");
        }
    }

    #[test]
    fn long_replies_fold_only_when_final() {
        let store = Store::new();
        let body = paragraphs(60);
        let done = assistant(json!([text_block("x1", &body)]), json!({}));
        let folded = lay(&done, &store, 80);
        assert!(rows(&folded).iter().any(|row| row.contains("lines hidden")));
        assert_eq!(folded.lines.len(), 1 + RESPONSE_HEAD_ROWS + 1 + 6);
        // The spacer is outside the fold: the head is the reply's first 12 rows.
        assert_eq!(rows(&folded)[1], " line 0");
        let streaming = assistant(
            json!([text_block("x1", &body)]),
            json!({"complete": false, "status": "streaming"}),
        );
        let rows_streaming = rows(&lay(&streaming, &store, 80));
        assert!(
            rows_streaming
                .iter()
                .all(|row| !row.contains("lines hidden"))
        );
        let mut open = done.clone();
        open.toggled = true;
        let open_layout = lay(&open, &store, 80);
        assert!(open_layout.lines.len() > folded.lines.len());
        // The open reply collapses again on a click.
        assert!(
            open_layout
                .regions
                .iter()
                .any(|region| region.row == 30 && matches!(region.target, Target::ToggleCell(_)))
        );
    }

    #[test]
    fn a_short_reply_has_no_toggle() {
        let store = Store::new();
        let cell = assistant(json!([text_block("x1", &paragraphs(3))]), json!({}));
        assert!(lay(&cell, &store, 40).regions.is_empty());
    }

    #[test]
    fn citations_follow_the_text() {
        let store = Store::new();
        let cell = assistant(
            json!([{
                "type": "text", "id": "x1", "text": "See docs",
                "annotations": [
                    {"type": "url_citation", "title": "Guide", "url": "https://e.com/g"},
                    {"type": "file_citation", "fileId": "file-9"},
                    {"type": "other"}
                ]
            }]),
            json!({}),
        );
        let rows = rows(&lay(&cell, &store, 60));
        assert!(
            rows.contains(&" Guide · https://e.com/g".to_string()),
            "{rows:?}"
        );
        assert!(rows.contains(&" file-9".to_string()), "{rows:?}");
    }

    #[test]
    fn images_become_blocks_or_a_text_fallback() {
        let mut store = Store::new();
        let content = json!([{
            "type": "image", "id": "i1",
            "asset": {"id": "as1", "mimeType": "image/png", "size": 2048, "name": "shot.png"}
        }]);
        let cell = assistant(content, json!({}));
        let layout = lay(&cell, &store, 60);
        assert_eq!(layout.blocks.len(), 1);
        store.session.meta.settings.show_images = false;
        let fallback = lay(&cell, &store, 60);
        assert!(fallback.blocks.is_empty());
        assert!(
            rows(&fallback)
                .iter()
                .any(|row| row.contains("[Image attachment: shot.png, 2048 bytes]"))
        );
    }

    #[test]
    fn the_fetched_full_text_replaces_a_preview() {
        let mut store = Store::new();
        let cell = assistant(
            json!([{
                "type": "text", "id": "x1", "text": "preview…",
                "full": {"id": "full1", "mimeType": "text/plain", "size": 20}
            }]),
            json!({}),
        );
        store.transcript.assets.insert(
            "full1".to_string(),
            crate::protocol::AssetPayload {
                asset: Asset {
                    id: "full1".to_string(),
                    mime_type: "text/plain".to_string(),
                    size: 20,
                    revision: None,
                    name: None,
                },
                encoding: "utf8".to_string(),
                data: "the whole text".to_string(),
            },
        );
        let rows = rows(&lay(&cell, &store, 40));
        assert!(
            rows.iter().any(|row| row.contains("the whole text")),
            "{rows:?}"
        );
        assert!(rows.iter().all(|row| !row.contains("preview")));
    }

    #[test]
    fn rows_stay_inside_narrow_and_wide_widths() {
        let store = Store::new();
        let cell = assistant(
            json!([text_block(
                "x1",
                "日本語のテキスト 🎉 with plenty of words to wrap around the edge"
            )]),
            json!({"stopReason": "error", "errorMessage": "エラーが発生しました and more detail text"}),
        );
        for width in [8u16, 20, 80] {
            for row in rows(&lay(&cell, &store, width)) {
                assert!(
                    crate::text::str_width(&row) <= usize::from(width),
                    "{row:?} at {width}"
                );
            }
        }
        for width in [0u16, 1, 2] {
            assert!(!lay(&cell, &store, width).lines.is_empty());
        }
    }

    #[test]
    fn abort_wording_table() {
        for text in [
            "This operation was aborted",
            "the operation was aborted.",
            "Request was aborted",
            "operation aborted",
            "Aborted.",
            "AbortError: This operation was aborted",
        ] {
            assert!(is_abort_wording(Some(text)), "{text}");
        }
        assert!(!is_abort_wording(Some("AbortError: the proxy closed")));
        assert!(!is_abort_wording(Some("aborted by the proxy")));
        assert_eq!(interrupted_text(Some("Retrying in 3s")), "Retrying in 3s");
        assert_eq!(interrupted_text(None), "Interrupted");
    }
}
