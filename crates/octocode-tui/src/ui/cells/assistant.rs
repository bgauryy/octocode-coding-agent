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
use crate::ui::cells::notice::{RESPONSE_FOLD_ROWS, blank, fold, sanitize, spaces, with_pad};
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

/// The stop reason, read from `stopReason` alone as the host does: `status` is derived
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
pub fn full_text<'a>(ctx: &'a Ctx<'_>, preview: &'a str, full: Option<&Asset>) -> &'a str {
    if let Some(asset) = full
        && let Some(payload) = ctx.store.transcript.assets.get(&asset.id)
        && payload.encoding == "utf8"
    {
        return &payload.data;
    }
    preview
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
    .join(crate::theme::glyphs::set().sep)
}

/// Streaming blocks kept: the reply that streams now (and one or two that just finished).
const STREAM_CACHES: usize = 4;

/// The stable-prefix Markdown rows of the blocks that stream now, by block key, newest last: a delta renders only what
/// follows the last stable paragraph instead of the whole reply (`markdown::stream::render_cached`). The transcript's
/// layout cache owns one and passes it down; a layout built without one (the exit transcript) starts empty.
#[derive(Default)]
pub struct StreamCaches {
    entries: VecDeque<(String, StreamCache)>,
    keep_unfolded: Option<crate::store::CellId>,
}

impl std::fmt::Debug for StreamCaches {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamCaches")
            .field("blocks", &self.entries.len())
            .finish()
    }
}

impl StreamCaches {
    /// Marks a cell that a scrolled-up reader was actively reading while it streamed so `MessageCompleted` does not
    /// suddenly fold it under their eyes.
    pub fn set_keep_unfolded(&mut self, id: Option<crate::store::CellId>) {
        self.keep_unfolded = id;
    }

    pub fn keeps_unfolded(&self, id: &crate::store::CellId) -> bool {
        self.keep_unfolded.as_ref() == Some(id)
    }

    /// The committed part of a streaming block as Markdown, through the block's stream cache.
    pub(super) fn markdown(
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
        let position = self.entries.iter().position(|(id, _)| id == key);
        let mut entry = match position.and_then(|index| self.entries.remove(index)) {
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
        self.entries.push_back(entry);
        while self.entries.len() > STREAM_CACHES {
            self.entries.pop_front();
        }
        layout
    }

    /// Drops the stream cache of a block that stopped streaming.
    fn forget(&mut self, key: &str) {
        self.entries.retain(|(id, _)| id != key);
    }
}

/// Per-cell render budgets for assistant markdown so one huge response cannot stall a frame.
/// While streaming, keep a tight 32 KiB / 2,000-line TAIL so the live end stays visible and fast;
/// once settled, allow up to 256 KiB / 8,000 lines so normal long replies render unclipped.
const MAX_STREAMING_MARKDOWN_BYTES: usize = 32 * 1024;
const MAX_STREAMING_MARKDOWN_LINES: usize = 2_000;
const MAX_SETTLED_MARKDOWN_BYTES: usize = 256 * 1024;
const MAX_SETTLED_MARKDOWN_LINES: usize = 8_000;

/// How far a streaming clip's start moves at once: the clipped source keeps its start (so the stream cache keeps its
/// prefix) for this many bytes of growth instead of moving on every new line.
const STREAMING_CLIP_STEP: usize = 8 * 1024;

/// `start`, the earliest start that fits the budget, moved forward to the next multiple of `STREAMING_CLIP_STEP`
/// (then to the next line start when `start` was one). The result depends on `text`'s head alone, so it holds while
/// the text grows at its end.
fn coarse_start(text: &str, start: usize) -> usize {
    if start == 0 {
        return 0;
    }
    let mut stepped = start.div_ceil(STREAMING_CLIP_STEP) * STREAMING_CLIP_STEP;
    if stepped >= text.len() {
        return start;
    }
    if text.as_bytes()[start - 1] == b'\n' {
        match text.as_bytes()[stepped - 1..]
            .iter()
            .position(|&b| b == b'\n')
        {
            Some(offset) if stepped + offset < text.len() => return stepped + offset,
            _ => return start,
        }
    }
    while !text.is_char_boundary(stepped) {
        stepped += 1;
    }
    stepped
}

fn clip_markdown_budget(text: &str, streaming: bool) -> (&str, Option<(usize, usize)>) {
    let (max_bytes, max_lines) = if streaming {
        (MAX_STREAMING_MARKDOWN_BYTES, MAX_STREAMING_MARKDOWN_LINES)
    } else {
        (MAX_SETTLED_MARKDOWN_BYTES, MAX_SETTLED_MARKDOWN_LINES)
    };
    let bytes = text.as_bytes();
    let over_bytes = bytes.len() > max_bytes;
    let mut over_lines = false;
    if !over_bytes {
        let mut lines = 1usize;
        for &byte in bytes {
            if byte == b'\n' {
                lines += 1;
                if lines > max_lines {
                    over_lines = true;
                    break;
                }
            }
        }
        if !over_lines {
            return (text, None);
        }
    }
    // Keep the TAIL (last `max_lines` lines / `max_bytes` bytes), snapped forward to a valid UTF-8 / line boundary.
    let mut start = bytes.len();
    let mut kept_lines = 0usize;
    let mut pos = bytes.len();
    if pos > 0 && bytes[pos - 1] == b'\n' {
        pos -= 1;
    }
    while pos > 0 {
        let line_start = bytes[..pos]
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(0, |idx| idx + 1);
        let span = bytes.len() - line_start;
        if kept_lines >= max_lines || (span > max_bytes && kept_lines > 0) {
            break;
        }
        if kept_lines == 0 && span > max_bytes {
            let mut limit = bytes.len() - max_bytes;
            while limit < bytes.len() && !text.is_char_boundary(limit) {
                limit += 1;
            }
            start = limit;
            break;
        }
        start = line_start;
        kept_lines += 1;
        if line_start == 0 {
            break;
        }
        pos = line_start - 1;
    }
    if streaming {
        start = coarse_start(text, start);
    }
    let kept = &text[start..];
    let skipped = &text[..start];
    let omitted_bytes = skipped.len();
    let omitted_lines = skipped.as_bytes().iter().filter(|&&b| b == b'\n').count();
    (kept, Some((omitted_lines, omitted_bytes)))
}

/// Estimates wrapped visual rows occupied by clipped head bytes at `content_cols` display columns.
fn clipped_visual_rows(skipped: &str, content_cols: u16) -> usize {
    if skipped.is_empty() {
        return 0;
    }
    let cols = usize::from(content_cols.max(1));
    let body = skipped.strip_suffix('\n').unwrap_or(skipped);
    body.split('\n')
        .map(|line| crate::text::str_width(line).max(1).div_ceil(cols))
        .sum()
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
    let pad = crate::ui::design::output_pad(ctx, width);
    let base = ctx.theme.style(Token::Text);
    let inner = width.saturating_sub(pad);
    let whole = text;
    let (clipped, omitted) = clip_markdown_budget(text, streaming);
    // A fence the clipped head opened stays open in what is kept: it opens again there.
    let reopened = omitted.and_then(|(_, bytes)| {
        markdown::stream::open_fence(&whole[..bytes]).map(|open| format!("{open}\n"))
    });
    let text = sanitize(clipped);
    let text = match reopened {
        Some(open) => format!("{open}{text}"),
        None => text,
    };
    let mut layout = if !streaming {
        streams.forget(key);
        markdown::render(text.trim(), ctx, inner, base, pad)
    } else {
        let split = markdown::stream::split(text.trim_start());
        let mut layout = streams.markdown(key, split.committed, ctx, inner, base, pad);
        if let Some(open_line) = markdown::stream::open_fence(split.committed) {
            if !split.tail.is_empty()
                && !markdown::stream::is_fence_closer_prefix(split.tail, open_line)
            {
                let code_pad = pad.saturating_add(crate::ui::design::space::INDENT as u16);
                let code_inner = width.saturating_sub(code_pad).max(1);
                layout.lines.extend(wrap_plain(
                    split.tail,
                    ctx.theme.style(Token::MdCodeBlock),
                    code_inner,
                    &WrapOptions::indent(spaces(code_pad)),
                ));
            }
        } else if markdown::stream::is_fence_opener_line(split.tail) {
            if !layout.lines.is_empty()
                && (split.committed.ends_with("\n\n")
                    || markdown::stream::ends_with_closed_spaced_block(split.committed))
                && layout
                    .lines
                    .last()
                    .is_none_or(|line| !line.spans.iter().all(|s| s.content.trim().is_empty()))
            {
                layout.lines.push(Line::default());
                layout.breaks.push(crate::text::RowBreak::Hard);
            }
            let fence_header =
                markdown::render(&format!("{}\n", split.tail), ctx, inner, base, pad);
            layout.append(fence_header);
        } else if !split.tail.trim().is_empty() {
            if markdown::stream::ends_with_closed_spaced_block(split.committed)
                && layout
                    .lines
                    .last()
                    .is_none_or(|line| !line.spans.iter().all(|s| s.content.trim().is_empty()))
            {
                layout.lines.push(Line::default());
                layout.breaks.push(crate::text::RowBreak::Hard);
            }
            layout.lines.extend(wrap_plain(
                split.tail,
                base,
                inner,
                &WrapOptions::indent(spaces(pad)),
            ));
        }
        layout
    };
    if let Some((omitted_lines, omitted_bytes)) = omitted {
        let kib = omitted_bytes.div_ceil(1024).max(1);
        let reason = if streaming {
            "while streaming"
        } else {
            "for frame budget"
        };
        let notice = if omitted_lines > 0 {
            format!(
                "{ell} +{omitted_lines} earlier {} ({kib} KiB) omitted {reason}",
                if omitted_lines == 1 { "line" } else { "lines" },
                ell = crate::theme::glyphs::set().ellipsis
            )
        } else {
            format!(
                "{ell} +{kib} KiB earlier output omitted {reason}",
                ell = crate::theme::glyphs::set().ellipsis
            )
        };
        let notice_rows = wrap_plain(
            &notice,
            ctx.theme.style(Token::Dim),
            inner,
            &WrapOptions::indent(spaces(pad)),
        );
        let content_cols = inner.saturating_sub(pad).max(1);
        let mut out = CellLayout::from_lines(notice_rows);
        out.clipped_head_lines = clipped_visual_rows(&whole[..omitted_bytes], content_cols);
        out.append(layout);
        layout = out;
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
    let pad = crate::ui::design::output_pad(ctx, width);
    let ContentBlock::Image(image) = block else {
        return CellLayout::from_lines(dim_rows(&block.plain_text(), ctx, width, pad));
    };
    if !ctx.store.session.meta.settings.show_images {
        let name = image
            .asset
            .name
            .as_deref()
            .unwrap_or(&image.asset.mime_type);
        let text = format!("[Image attachment: {name}, {} bytes]", image.asset.size);
        return CellLayout::from_lines(dim_rows(&text, ctx, width, pad));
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
    let pad = crate::ui::design::output_pad(ctx, width);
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

/// A footer that names a failure or a retry: the state mark in the gutter, then the text hanging under its start.
fn marked_footer_rows(
    mark: &str,
    text: &str,
    style: Style,
    ctx: &Ctx<'_>,
    width: u16,
) -> Vec<Line<'static>> {
    let pad = crate::ui::design::output_pad(ctx, width);
    let indent = " ".repeat(crate::text::str_width(mark) + 1);
    let rows = wrap_plain(
        &sanitize(&format!("{mark} {text}")),
        style,
        width.saturating_sub(pad.saturating_mul(2)).max(1),
        &WrapOptions::with(Vec::new(), vec![ratatui::text::Span::raw(indent)]),
    );
    with_pad(rows, pad)
}

/// The blocks to draw: the content, else the text as one block.
enum Piece<'a> {
    Block(&'a ContentBlock),
    Plain(&'a str),
}

/// Whether a piece draws in the reply: a tool call is its own row and blank text is nothing.
fn piece_draws(piece: &Piece<'_>) -> bool {
    match piece {
        Piece::Plain(text) => !text.trim().is_empty(),
        Piece::Block(ContentBlock::ToolCall(_)) => false,
        Piece::Block(ContentBlock::Text(text)) => !text.text.trim().is_empty(),
        // A blank thinking block is the model thinking: the live end, though it shows no text yet.
        Piece::Block(_) => true,
    }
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
    let pad = crate::ui::design::output_pad(ctx, width);
    // A reply split around its tool calls draws the blocks before its first call here and the rest in segment cells
    // (`store::segments`): this cell is not the live end, and its end (stop, error) belongs to the last segment.
    let seg_view = ctx.store.transcript.segment_view(&cell.id);
    let head = if seg_view.is_some() {
        None
    } else {
        crate::store::segments::head_len(message)
    };
    let streaming = match seg_view {
        Some(view) => is_streaming(message) && view.is_last,
        None => is_streaming(message) && head.is_none(),
    };
    let open = expanded(cell, ctx) || streams.keeps_unfolded(&cell.id);
    let stop = match seg_view {
        Some(view) if !view.is_last => None,
        None if head.is_some() => None,
        _ => stop_of(message),
    };
    let mut pieces = match seg_view {
        Some(view) => view.slice().iter().map(Piece::Block).collect(),
        None => pieces(message),
    };
    if let Some(head) = head {
        pieces.truncate(head);
    }
    // The last piece that draws: only its block is still growing, so an earlier text block is final.
    let tail = pieces.iter().rposition(piece_draws);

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
                let streaming = streaming && tail == Some(index);
                if !text.text.trim().is_empty() {
                    let full = full_text(ctx, &text.text, text.full.as_ref());
                    let key = format!("{}\u{0}{}", message.id, text.id);
                    let mut body = text_layout(streams, &key, full, streaming, ctx, width);
                    for annotation in &text.annotations {
                        let source = annotation_source(annotation);
                        if !source.is_empty() {
                            body.lines.extend(dim_rows(&source, ctx, width, pad));
                        }
                    }
                    if !streaming
                        && text.full.as_ref().is_some_and(|asset| {
                            crate::store::history::is_loading_asset(ctx.store, &asset.id)
                        })
                    {
                        body.lines.extend(with_pad(
                            vec![Line::from(crate::ui::cells::notice::output_loader_spans(
                                ctx,
                            ))],
                            pad,
                        ));
                    }
                    layout.append(fold_text(body, cell, ctx, open, streaming, width));
                }
                index += 1;
            }
            Piece::Block(ContentBlock::Thinking(_)) => {
                // One run: consecutive thinking blocks.
                let mut ids: Vec<&str> = Vec::new();
                let mut texts: Vec<&str> = Vec::new();
                while let Some(Piece::Block(ContentBlock::Thinking(thought))) = pieces.get(index) {
                    ids.push(thought.id.as_str());
                    let text = full_text(ctx, &thought.text, thought.full.as_ref());
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        texts.push(trimmed);
                    }
                    index += 1;
                }
                let active = streaming && tail.is_none_or(|tail| tail < index);
                // A run with no text (blank or redacted reasoning) draws nothing, unless it is the one the model is
                // thinking now: its header says so.
                if texts.is_empty() && !active {
                    continue;
                }
                let has_visible_after = pieces[index..].iter().any(|piece| match piece {
                    Piece::Block(ContentBlock::Text(text)) => !text.text.trim().is_empty(),
                    Piece::Block(ContentBlock::Thinking(thought)) => {
                        !thought.text.trim().is_empty()
                    }
                    _ => false,
                });
                let joined;
                let text = if let [only] = texts.as_slice() {
                    *only
                } else {
                    joined = texts.join("\n\n");
                    &joined
                };
                let run = thinking::Run {
                    index: runs,
                    ids: &ids,
                    text,
                    active,
                    interrupted,
                    has_visible_after,
                };
                runs += 1;
                let cached = streaming.then_some(&mut *streams);
                layout.append(thinking::layout_cached(cell, &run, ctx, width, cached));
            }
            // Tool calls draw as their own tool cells.
            Piece::Block(ContentBlock::ToolCall(_)) => index += 1,
            Piece::Block(other) => {
                if !streaming
                    && matches!(
                        other,
                        ContentBlock::Unsupported(u) if u.provider_type == "large-message"
                    )
                    && message.full.as_ref().is_some_and(|asset| {
                        crate::store::history::is_loading_asset(ctx.store, &asset.id)
                    })
                {
                    layout.lines.extend(with_pad(
                        vec![Line::from(crate::ui::cells::notice::output_loader_spans(
                            ctx,
                        ))],
                        pad,
                    ));
                } else {
                    layout.append(attachment_layout(other, ctx, width));
                }
                index += 1;
            }
        }
    }

    // The row that says the reply is still being written: its own motion, gone when the reply settles.
    if cell_is_writing(cell, message, ctx) {
        let row = layout.lines.len();
        layout.lines.push(thinking::writing_row(ctx, width));
        if thinking::shimmer_animation(ctx).is_some() {
            layout.animated = Some(row..row + 1);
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
            let retried = ctx
                .store
                .transcript
                .retried
                .contains(crate::store::segments::base_id(&message.id));
            let set = crate::theme::glyphs::set();
            let (text, style, mark) = if retried {
                (
                    format!("Retried after error: {detail}"),
                    theme.style(Token::Dim),
                    set.warning,
                )
            } else {
                (
                    format!("Error: {detail}"),
                    theme.style(crate::theme::effects::state_token(
                        &crate::protocol::UiState::Failed,
                    )),
                    set.state(&crate::protocol::UiState::Failed),
                )
            };
            let rows = CellLayout::from_lines(marked_footer_rows(mark, &text, style, ctx, width));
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

fn cell_blocks_and_streaming<'a>(
    cell: &Cell,
    message: &'a Message,
    ctx: &'a Ctx<'_>,
) -> (bool, Option<&'a [ContentBlock]>) {
    if let Some(view) = ctx.store.transcript.segment_view(&cell.id) {
        let streaming = is_streaming(message) && view.is_last;
        (streaming, view.blocks.get(view.range.clone()))
    } else {
        let streaming =
            is_streaming(message) && crate::store::segments::head_len(message).is_none();
        (streaming, message.content.as_deref())
    }
}

fn cell_active_run(cell: &Cell, message: &Message, ctx: &Ctx<'_>) -> Option<usize> {
    let (streaming, blocks) = cell_blocks_and_streaming(cell, message, ctx);
    crate::store::thinking::active_run_in(streaming, blocks?)
}

fn cell_is_writing(cell: &Cell, message: &Message, ctx: &Ctx<'_>) -> bool {
    let (streaming, Some(blocks)) = cell_blocks_and_streaming(cell, message, ctx) else {
        return false;
    };
    crate::store::thinking::writing_in(streaming, blocks)
}

#[cfg(test)]
pub fn animation(message: &Message, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    (crate::store::thinking::active_run(message).is_some()
        || crate::store::thinking::writing(message))
    .then(|| thinking::shimmer_animation(ctx))
    .flatten()
}

/// Whether `message` (or its segment slice) is waiting on an `asset.read` payload for its full body or blocks.
pub fn is_loading_output(message: &Message, ctx: &Ctx<'_>) -> bool {
    if is_streaming(message) {
        return false;
    }
    if message
        .full
        .as_ref()
        .is_some_and(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
    {
        return true;
    }
    message
        .content
        .iter()
        .flatten()
        .filter_map(|block| match block {
            ContentBlock::Text(block) => block.full.as_ref(),
            ContentBlock::Thinking(block) => block.full.as_ref(),
            ContentBlock::Unsupported(block) => block.full.as_ref(),
            _ => None,
        })
        .any(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
}

fn cell_is_loading_output(cell: &Cell, message: &Message, ctx: &Ctx<'_>) -> bool {
    if is_loading_output(message, ctx) {
        return true;
    }
    if is_streaming(message) {
        return false;
    }
    let Some(view) = ctx.store.transcript.segment_view(&cell.id) else {
        return false;
    };
    view.blocks
        .get(view.range.clone())
        .into_iter()
        .flatten()
        .filter_map(|block| match block {
            ContentBlock::Text(block) => block.full.as_ref(),
            ContentBlock::Thinking(block) => block.full.as_ref(),
            ContentBlock::Unsupported(block) => block.full.as_ref(),
            _ => None,
        })
        .any(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
}

/// Redraws the streaming thinking run's shimmering header in place: the one row `layout` marks `animated`.
pub fn animated_rows(
    cell: &Cell,
    message: &Message,
    ctx: &Ctx<'_>,
    width: u16,
    old: &[Line<'static>],
) -> Option<Vec<Line<'static>>> {
    if old.len() != 1 {
        return None;
    }
    if cell_is_writing(cell, message, ctx) {
        return Some(vec![thinking::writing_row(ctx, width)]);
    }
    let run = cell_active_run(cell, message, ctx)?;
    Some(vec![thinking::animated_header(cell, run, ctx, width)?])
}

pub fn cell_animation(cell: &Cell, message: &Message, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    let shimmering = (cell_active_run(cell, message, ctx).is_some()
        || cell_is_writing(cell, message, ctx))
    .then(|| thinking::shimmer_animation(ctx))
    .flatten();
    shimmering.or_else(|| {
        cell_is_loading_output(cell, message, ctx)
            .then(|| crate::ui::cells::notice::output_loader_animation(ctx))
            .flatten()
    })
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
        use crate::store::transcript::TranscriptAction;
        use crate::store::{Action, reduce};
        let mut store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th1", "text": "ponder"},
                text_block("x1", "answer"),
            ]),
            json!({}),
        );
        // A finished run folds by itself; a click opens it.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.id.clone(),
                run: 0,
            }),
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
        use crate::store::transcript::TranscriptAction;
        use crate::store::{Action, reduce};
        let mut store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th-a", "text": "one"},
                {"type": "thinking", "id": "th-b", "text": "two"},
            ]),
            json!({}),
        );
        // A finished run folds; a click opens it.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.id.clone(),
                run: 0,
            }),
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
        // Clicking the second run opens it alone; finished runs fold by default.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.id.clone(),
                run: 1,
            }),
        );
        let rows = rows(&lay(&cell, &store, 40));
        assert!(
            rows.iter().any(|row| row.contains("second run")),
            "{rows:?}"
        );
        assert!(
            !rows.iter().any(|row| row.contains("first run")),
            "{rows:?}"
        );
        assert!(
            rows.iter().any(|row| row.contains("▸ ∴ Thought")),
            "{rows:?}"
        );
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
            Some(" ✗ Error: 502 bad gateway")
        );
        let unknown = assistant(content.clone(), json!({"stopReason": "error"}));
        assert_eq!(
            rows(&lay(&unknown, &store, 60)).last().map(String::as_str),
            Some(" ✗ Error: Unknown error")
        );

        let mut retried_store = Store::new();
        retried_store.transcript.retried.insert("a1".to_string());
        let layout = lay(&failed, &retried_store, 60);
        assert_eq!(
            rows(&layout).last().map(String::as_str),
            Some(" ▲ Retried after error: 502 bad gateway")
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
        assert_eq!(rows[1], " ✗ Error: cause 0");
        assert_eq!(rows[12], "   cause 11");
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

    #[test]
    fn streaming_budget_keeps_live_tail_and_settled_allows_64kib_unclipped() {
        let store = Store::new();
        let mut body = String::with_capacity(68 * 1024);
        body.push_str("HEAD_MARKER_FIRST_LINE\n");
        for i in 0..1_200 {
            body.push_str(&format!(
                "line {i:04}: filler text to push past thirty-two kibibytes\n"
            ));
        }
        body.push_str("TAIL_MARKER_LIVE_END");
        assert!(body.len() > 64 * 1024);

        // Streaming: keeps the live tail and prepends a dim streaming notice.
        let streaming_cell = assistant(
            json!([text_block("s1", &body)]),
            json!({ "complete": false, "status": "streaming" }),
        );
        let streaming_rows = rows(&lay(&streaming_cell, &store, 80));
        assert!(
            streaming_rows
                .iter()
                .any(|r| r.contains("omitted while streaming")),
            "expected leading streaming omission notice: {:?}",
            streaming_rows.first()
        );
        assert!(
            streaming_rows
                .iter()
                .any(|r| r.contains("TAIL_MARKER_LIVE_END")),
            "streaming cell must keep its live tail"
        );
        assert!(
            !streaming_rows
                .iter()
                .any(|r| r.contains("HEAD_MARKER_FIRST_LINE")),
            "streaming cell should omit earlier lines past 32 KiB"
        );

        // Settled 64 KiB reply: renders unclipped (both head and tail present, no budget notice).
        let settled_cell = assistant(
            json!([text_block("f1", &body)]),
            json!({ "complete": true }),
        );
        let settled_rows = rows(&lay(&settled_cell, &store, 80));
        assert!(
            !settled_rows.iter().any(|r| r.contains("omitted")),
            "64 KiB settled reply should not be clipped"
        );
        assert!(
            settled_rows
                .iter()
                .any(|r| r.contains("HEAD_MARKER_FIRST_LINE")),
            "64 KiB settled reply must keep its head"
        );
        assert!(
            settled_rows
                .iter()
                .any(|r| r.contains("TAIL_MARKER_LIVE_END")),
            "64 KiB settled reply must keep its tail"
        );
    }

    /// A streamed text of `lines` lines of 60 bytes, the opening fence on the first.
    fn fenced(lines: usize) -> String {
        let mut body = String::from("```rust\n");
        for i in 0..lines {
            body.push_str(&format!(
                "let value_{i:04} = {i}; // filler padding to sixty b\n"
            ));
        }
        body
    }

    #[test]
    fn a_streaming_clip_keeps_its_start_while_the_text_grows_by_lines() {
        let mut text = fenced(700);
        assert!(text.len() > MAX_STREAMING_MARKDOWN_BYTES);
        let first = text.len() - clip_markdown_budget(&text, true).0.len();
        assert!(first > 0);
        for i in 0..100 {
            text.push_str(&format!(
                "let more_{i:04} = {i}; // filler padding to sixty by\n"
            ));
            let clipped = clip_markdown_budget(&text, true).0;
            assert_eq!(text.len() - clipped.len(), first, "line {i}");
            assert!(clipped.len() <= MAX_STREAMING_MARKDOWN_BYTES);
        }
        let mut long = text.clone();
        while long.len() < 3 * MAX_STREAMING_MARKDOWN_BYTES {
            long.push_str("let again = 0; // filler padding to sixty bytes of text\n");
        }
        let clipped = clip_markdown_budget(&long, true).0;
        assert!(clipped.len() <= MAX_STREAMING_MARKDOWN_BYTES);
        assert!(clipped.len() + STREAMING_CLIP_STEP > MAX_STREAMING_MARKDOWN_BYTES);
        assert!(
            long.len() - clipped.len() > first,
            "the start moves on once the budget needs it"
        );
    }

    #[test]
    fn a_fence_opened_before_the_clip_still_draws_as_code_in_what_is_kept() {
        let store = Store::new();
        let body = fenced(900);
        assert!(body.len() > MAX_STREAMING_MARKDOWN_BYTES);
        let streaming = assistant(
            json!([text_block("f1", &body)]),
            json!({ "complete": false, "status": "streaming" }),
        );
        let layout = lay(&streaming, &store, 100);
        let shown = rows(&layout);
        // The kept rows are code: the pad of a code row, not prose, and no fence marker leaks as text.
        let code = shown
            .iter()
            .find(|row| row.contains("let value_0899"))
            .expect("tail row");
        let prose = rows(&lay(
            &assistant(
                json!([text_block("p1", "let value_0899 = 899;")]),
                json!({ "complete": false, "status": "streaming" }),
            ),
            &store,
            100,
        ));
        assert_ne!(
            code,
            &prose[prose.len() - 1],
            "code rows draw with the code indent"
        );
        assert!(!shown.iter().any(|row| row.contains("```")), "{shown:?}");
    }

    #[test]
    fn only_a_reply_streaming_its_thinking_is_on_the_clock() {
        let store = Store::new();
        let streaming = json!({"complete": false});
        let thinking = json!([{"type": "thinking", "id": "th1", "text": "ponder"}]);
        let tick = |content: serde_json::Value, extra: serde_json::Value| {
            let cell = assistant(content, extra);
            let message = cell.message().expect("message").clone();
            with_ctx(&store, |ctx| animation(&message, ctx))
        };
        assert!(tick(thinking.clone(), streaming.clone()).is_some());
        // Finished: nothing moves. Answering after the thought: the `Writing…` row moves.
        assert_eq!(tick(thinking, json!({})), None);
        assert!(
            tick(
                json!([
                    {"type": "thinking", "id": "th1", "text": "ponder"},
                    text_block("t1", "answer")
                ]),
                streaming.clone()
            )
            .is_some()
        );
        // The model thinking before its first words, or with a call after the thought, is still the live end.
        assert!(
            tick(
                json!([{"type": "thinking", "id": "th1", "text": "  "}]),
                streaming.clone()
            )
            .is_some()
        );
        assert!(
            tick(
                json!([
                    {"type": "thinking", "id": "th1", "text": "ponder"},
                    {"type": "toolCall", "id": "c", "toolCallId": "t1", "name": "read", "arguments": {}},
                    text_block("t1", "  ")
                ]),
                streaming
            )
            .is_some()
        );
    }

    #[test]
    fn an_earlier_text_block_is_final_while_a_later_block_streams() {
        let store = Store::new();
        let cell = assistant(
            json!([
                text_block("t1", "**done**"),
                {"type": "thinking", "id": "th1", "text": "ponder"}
            ]),
            json!({"complete": false, "status": "streaming"}),
        );
        let shown = rows(&lay(&cell, &store, 60));
        assert!(shown.iter().any(|row| row.contains("done")), "{shown:?}");
        assert!(!shown.iter().any(|row| row.contains("**")), "{shown:?}");
    }

    #[test]
    fn a_split_reply_draws_only_the_blocks_before_its_first_call() {
        let store = Store::new();
        let cell = assistant(
            json!([
                text_block("t1", "before"),
                {"type": "toolCall", "id": "c", "toolCallId": "t1", "name": "read", "arguments": {}},
                text_block("t2", "after")
            ]),
            json!({}),
        );
        let shown = rows(&lay(&cell, &store, 60));
        assert!(shown.iter().any(|row| row.contains("before")), "{shown:?}");
        assert!(!shown.iter().any(|row| row.contains("after")), "{shown:?}");
    }

    #[test]
    fn a_live_thought_stays_active_while_a_call_and_blank_text_follow() {
        let store = Store::new();
        let cell = assistant(
            json!([
                {"type": "thinking", "id": "th1", "text": "ponder"},
                {"type": "toolCall", "id": "c", "toolCallId": "t1", "name": "read", "arguments": {}},
                text_block("t1", " ")
            ]),
            json!({"complete": false, "status": "streaming"}),
        );
        let shown = rows(&lay(&cell, &store, 60));
        assert!(
            shown.iter().any(|row| row.contains("Thinking…")),
            "{shown:?}"
        );
    }

    #[test]
    fn a_segment_reads_retried_by_its_base_reply() {
        let mut store = Store::new();
        store.transcript.retried.insert("a1".to_string());
        let cell = assistant(
            json!([text_block("t2", "after")]),
            json!({"id": "a1#after:t1", "stopReason": "error", "errorMessage": "boom"}),
        );
        let shown = rows(&lay(&cell, &store, 60));
        assert!(
            shown
                .iter()
                .any(|row| row.contains("Retried after error: boom")),
            "{shown:?}"
        );
    }

    #[test]
    fn a_reply_that_streams_text_shows_an_animated_writing_row() {
        let store = Store::new();
        let streaming = assistant(
            json!([text_block("t1", "partial answer")]),
            json!({"complete": false, "status": "streaming"}),
        );
        let layout = lay(&streaming, &store, 60);
        let shown = rows(&layout);
        let last = shown.last().expect("rows");
        assert!(last.contains("Writing…"), "{shown:?}");
        let animated = layout.animated.clone().expect("the row animates");
        assert_eq!(animated.end, layout.lines.len());
        // Settled, the row is gone.
        let done = assistant(json!([text_block("t1", "partial answer")]), json!({}));
        let shown = rows(&lay(&done, &store, 60));
        assert!(
            !shown.iter().any(|row| row.contains("Writing")),
            "{shown:?}"
        );
        // While the model thinks, the thinking header is the only live row.
        let thinking = assistant(
            json!([{"type": "thinking", "id": "th1", "text": "ponder"}]),
            json!({"complete": false, "status": "streaming"}),
        );
        let shown = rows(&lay(&thinking, &store, 60));
        assert!(
            !shown.iter().any(|row| row.contains("Writing")),
            "{shown:?}"
        );
    }

    #[test]
    fn the_writing_row_spins_on_a_16_colour_terminal_and_is_on_the_clock() {
        use crate::theme::{ColorMode, Theme};
        let store = Store::new();
        let cell = assistant(
            json!([text_block("t1", "partial answer")]),
            json!({"complete": false, "status": "streaming"}),
        );
        let message = cell.message().expect("message").clone();
        let plain = Theme::octocode_dark(ColorMode::Ansi16);
        let row_at = |wall_ms: f64| {
            let ctx = Ctx::new(&store, &plain, std::time::Instant::now(), wall_ms);
            assert!(animation(&message, &ctx).is_some());
            let layout = layout(&cell, &message, &ctx, 60, &mut StreamCaches::default());
            rows(&layout).last().cloned().expect("rows")
        };
        assert_ne!(row_at(0.0), row_at(250.0));
    }
}
