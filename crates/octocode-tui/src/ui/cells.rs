//! Cell layout: one transcript item becomes a `CellLayout` — styled lines, rich blocks placed at rows, and
//! interaction regions (toggles, links, paths) in cell coordinates. The transcript caches layouts by
//! `(id, rev, width, flags, animation tick)` and turns regions into screen rects only for visible rows.
//!
//! A cell module exports `layout(..) -> CellLayout` and, when it animates, `animation(..)`.

pub mod assistant;
pub mod bash;
pub mod batch;
pub mod columns;
pub mod diff;
#[cfg(test)]
mod inventory;
pub mod notice;
#[cfg(test)]
mod probes;
pub mod roles;
pub mod summary;
pub mod thinking;
pub mod tool;
pub mod user;

use std::sync::Arc;
use std::time::Duration;

use ratatui::text::Line;

use crate::store::transcript::Report;
use crate::store::{Cell, CellBody};
use crate::text::{RowBreak, WrapOptions, wrap_plain};
use crate::theme::{Token, glyphs};

pub use assistant::StreamCaches;

use super::component::Ctx;
use super::interact::{HoverStyle, Target};
use super::rich::RichBlock;

/// A rich block placed in a cell: rows `row..row + height` are blank in `lines` and drawn by the block,
/// indented by `col` columns from the transcript body's left edge.
#[derive(Debug, Clone, PartialEq)]
pub struct PlacedBlock {
    pub row: usize,
    pub height: u16,
    pub col: u16,
    pub block: Arc<RichBlock>,
}

/// An interaction region in cell coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CellRegion {
    pub row: usize,
    pub col: u16,
    /// Cells wide; 0 means the full row.
    pub width: u16,
    pub target: Target,
    pub hover: HoverStyle,
    pub tooltip: Option<String>,
}

impl CellRegion {
    /// A full-row region.
    pub fn row(row: usize, target: Target) -> Self {
        Self {
            row,
            col: 0,
            width: 0,
            target,
            hover: HoverStyle::None,
            tooltip: None,
        }
    }
}

/// A cell laid out at one width.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CellLayout {
    pub lines: Vec<Line<'static>>,
    pub blocks: Vec<PlacedBlock>,
    pub regions: Vec<CellRegion>,
    /// The rows that change with the animation tick (a running light, a clock, a spinner) and nothing else: the
    /// layout cache redraws just these on a tick instead of laying the cell out again (see [`repaint`]).
    pub animated: Option<std::ops::Range<usize>>,
    /// Per-row break kind (hard newline vs soft wrap); shorter/empty implies `RowBreak::Hard`.
    pub breaks: Vec<RowBreak>,
    /// Per-row leading decorative chrome width in columns (e.g. `▎ `, `⎿ `, `▸ `) excluded from copied text while
    /// keeping visual column alignment for selection painting; shorter/empty implies `0`.
    pub chrome_cols: Vec<u16>,
    /// Rows that are controls, not text (a code fence's header with its `[copy]` button): selection copy and search
    /// skip their text.
    pub opaque_rows: Vec<usize>,
    /// Number of earlier source lines clipped by the streaming head budget (`clip_markdown_budget`) so scroll
    /// anchoring can compensate `Anchor.offset` when `coarse_start` advances.
    pub clipped_head_lines: usize,
    /// Prefix length `split` in `regions` sorted ascending by `row` (with `regions[split..]` holding any trailing
    /// `row == 0` header regions registered last for `by_target`), enabling O(log N) slicing in `draw_cell_inner`.
    pub regions_sorted_len: Option<usize>,
}

impl CellLayout {
    pub fn from_lines(lines: Vec<Line<'static>>) -> Self {
        Self {
            lines,
            ..Self::default()
        }
    }

    pub fn height(&self) -> usize {
        self.lines.len()
    }

    /// Marks `cols` leading columns of `row` as decorative chrome (skipped when copying text).
    pub fn set_chrome(&mut self, row: usize, cols: u16) {
        if cols == 0 {
            return;
        }
        if self.chrome_cols.len() <= row {
            self.chrome_cols.resize(row + 1, 0);
        }
        self.chrome_cols[row] = cols;
    }

    /// Marks `cols` leading columns on every row in `rows` as decorative chrome.
    pub fn set_chrome_range(&mut self, rows: std::ops::Range<usize>, cols: u16) {
        if cols == 0 || rows.is_empty() {
            return;
        }
        if self.chrome_cols.len() < rows.end {
            self.chrome_cols.resize(rows.end, 0);
        }
        for slot in &mut self.chrome_cols[rows] {
            *slot = cols;
        }
    }

    /// Appends another layout below this one, shifting its rows.
    pub fn append(&mut self, other: Self) {
        let offset = self.lines.len();
        if self.animated.is_none() {
            self.animated = other
                .animated
                .map(|rows| rows.start + offset..rows.end + offset);
        }
        if !other.breaks.is_empty() {
            self.breaks.resize(offset, RowBreak::Hard);
            self.breaks.extend(other.breaks);
        }
        if !other.chrome_cols.is_empty() {
            self.chrome_cols.resize(offset, 0);
            self.chrome_cols.extend(other.chrome_cols);
        }
        self.opaque_rows
            .extend(other.opaque_rows.into_iter().map(|row| row + offset));
        self.clipped_head_lines = self
            .clipped_head_lines
            .saturating_add(other.clipped_head_lines);
        self.lines.extend(other.lines);
        self.blocks
            .extend(other.blocks.into_iter().map(|block| PlacedBlock {
                row: block.row + offset,
                ..block
            }));
        self.regions
            .extend(other.regions.into_iter().map(|region| CellRegion {
                row: region.row + offset,
                ..region
            }));
    }

    /// Appends a rich block at column 0, reserving its rows.
    pub fn push_block(&mut self, block: RichBlock, height: u16) {
        self.push_block_at(block, height, 0);
    }

    /// Appends a rich block indented by `col` columns, reserving its rows.
    pub fn push_block_at(&mut self, block: RichBlock, height: u16, col: u16) {
        let row = self.lines.len();
        self.lines
            .extend(std::iter::repeat_n(Line::default(), usize::from(height)));
        self.blocks.push(PlacedBlock {
            row,
            height,
            col,
            block: Arc::new(block),
        });
    }

    pub fn push_region(&mut self, region: CellRegion) {
        self.regions.push(region);
    }
}

/// Whether the transcript puts a blank row between `prev` and `next`: always, except between two system rows
/// (notices and the lines the host writes for the user), which stack as one block. The one owner of the rule for scroll math, drawing and the plain-text outputs.
pub fn gap_after(prev: &Cell, next: &Cell) -> bool {
    !(is_notice(prev) && is_notice(next))
}

/// Whether `cell` is a system row, the kind that stacks without blank rows between: a notice, or an activity row that
/// is a line of text (a memory pass, a warning the host raised).
pub fn is_notice(cell: &Cell) -> bool {
    cell.is_system_row()
}

/// [`gap_after`] for every cell of `cells`; the last has no next cell and keeps the default.
pub fn gaps<'a>(cells: impl Iterator<Item = &'a Cell>) -> Vec<bool> {
    let mut cells = cells.peekable();
    let mut gaps = Vec::with_capacity(cells.size_hint().0);
    while let Some(cell) = cells.next() {
        gaps.push(cells.peek().is_none_or(|next| gap_after(cell, next)));
    }
    gaps
}

/// A cell as the transcript draws it: [`layout`] without its leading `Spacer(1)` row. The transcript puts one blank row
/// between cells, which is the `Spacer(1)` each Node chat component starts with; a cell that kept its own drew two
/// (a notice, a reply). A cell with a second spacer of its own (a compaction summary) keeps that one.
pub fn transcript_layout(
    cell: &Cell,
    ctx: &Ctx<'_>,
    width: u16,
    streams: &mut StreamCaches,
) -> CellLayout {
    let mut layout = layout(cell, ctx, width, streams);
    if layout.lines.first().is_some_and(is_spacer)
        && !layout.blocks.iter().any(|block| block.row == 0)
    {
        layout.lines.remove(0);
        if !layout.breaks.is_empty() {
            layout.breaks.remove(0);
        }
        if !layout.chrome_cols.is_empty() {
            layout.chrome_cols.remove(0);
        }
        layout.opaque_rows = layout
            .opaque_rows
            .into_iter()
            .filter_map(|row| row.checked_sub(1))
            .collect();
        layout.regions.retain(|region| region.row > 0);
        for block in &mut layout.blocks {
            block.row -= 1;
        }
        layout.animated = layout
            .animated
            .take()
            .filter(|rows| rows.start > 0)
            .map(|rows| rows.start - 1..rows.end - 1);
        for region in &mut layout.regions {
            region.row -= 1;
        }
    }
    if layout.blocks.len() > 1 {
        layout.blocks.sort_by_key(|block| block.row);
    }
    // Preserve trailing `row == 0` header regions (which `tool` and `bash` cards register last so `by_target`
    // resolves the header row) while stably sorting `row > 0` regions for O(log R) `partition_point` slicing.
    let sorted_len = if layout.regions.is_sorted_by_key(|region| region.row) {
        layout.regions.len()
    } else {
        let mut tail_zero = Vec::new();
        let mut body = Vec::with_capacity(layout.regions.len());
        for region in layout.regions.drain(..) {
            if region.row == 0 {
                tail_zero.push(region);
            } else {
                body.push(region);
            }
        }
        body.sort_by_key(|region| region.row);
        let split = body.len();
        body.extend(tail_zero);
        layout.regions = body;
        split
    };
    layout.regions_sorted_len = Some(sorted_len);
    layout
}

/// A row that draws nothing: no text and no style of its own.
fn is_spacer(line: &Line<'_>) -> bool {
    line.style == ratatui::style::Style::default()
        && line.spans.iter().all(|span| {
            span.content.trim().is_empty() && span.style == ratatui::style::Style::default()
        })
}

/// Lays out one cell at `width`.
pub fn layout(cell: &Cell, ctx: &Ctx<'_>, width: u16, streams: &mut StreamCaches) -> CellLayout {
    match &cell.body {
        CellBody::Message(message) => match message.role.as_str() {
            "user" => user::layout(cell, message, ctx, width),
            // Each text block folds on its own once final (`LongResponse`); the message is not folded again.
            "assistant" => assistant::layout(cell, message, ctx, width, streams),
            "compactionSummary" | "branchSummary" | "custom" => {
                summary::layout(cell, message, ctx, width)
            }
            "bashExecution" => bash::message_layout(cell, message, ctx, width),
            _ => notice::message_layout(cell, message, ctx, width),
        },
        CellBody::Tool(tool) => {
            batch::layout(cell, ctx, width).unwrap_or_else(|| tool::layout(cell, tool, ctx, width))
        }
        CellBody::Activity(activity) => notice::activity_layout(cell, activity, ctx, width),
        CellBody::Error(error) => notice::error_layout(cell, error, ctx, width),
        CellBody::Notice(notice) => notice::notice_layout(cell, notice, ctx, width),
        CellBody::Report(report) => report_layout(report, ctx, width),
    }
}

/// A host report (`submit` outcome `report`, a local cell; `appendReport`): a blank spacer, a rule, its title as a
/// heading, a blank row, its Markdown inside the output pad with one blank row above and below it (`Markdown(…, 1, 1)`),
/// and a closing rule. The rules are `DynamicBorder`s in the theme's rule gradient.
fn report_layout(report: &Report, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let pad = crate::ui::design::output_pad(ctx, width);
    let rule = || {
        Line::from(
            ctx.theme
                .rule_spans(&glyphs::set().rule.repeat(usize::from(width))),
        )
    };
    let mut layout = CellLayout::from_lines(vec![notice::blank(), rule()]);
    let title = crate::text::sanitize_terminal_text(report.title.trim());
    layout.lines.extend(notice::with_pad(
        wrap_plain(
            &title,
            ctx.theme.bold(Token::Accent),
            width.saturating_sub(pad.saturating_mul(2)).max(1),
            &WrapOptions::default(),
        ),
        pad,
    ));
    // The `Spacer(1)` under the title, then the Markdown's own top padding row.
    layout.lines.extend([notice::blank(), notice::blank()]);
    layout.append(super::markdown::render(
        &report.markdown,
        ctx,
        width.saturating_sub(pad).max(1),
        ctx.theme.style(Token::Text),
        pad,
    ));
    layout.lines.push(notice::blank());
    layout.lines.push(rule());
    layout
}

/// A cell that changes on its own: `(tick, next change)`. The tick joins the layout cache key.
pub fn animation(cell: &Cell, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    match &cell.body {
        CellBody::Tool(tool) => {
            let members = ctx.store.transcript.tool_batch(&cell.id);
            if members.is_empty() {
                tool::cell_animation(cell, tool, ctx)
            } else {
                batch::animation(&members, ctx)
            }
        }
        CellBody::Message(message) if message.role == "assistant" => {
            assistant::cell_animation(cell, message, ctx)
        }
        CellBody::Message(message) if message.role == "bashExecution" => {
            bash::cell_animation(cell, message, ctx)
        }
        _ => None,
    }
}

/// Redraws the animated rows of `layout` (built for `cell` at `width`) for the frame in `ctx`, in place. `false` when
/// that cannot be done without moving anything (the rows changed width or count, or the cell has none): the caller
/// lays the cell out again.
pub fn repaint(cell: &Cell, ctx: &Ctx<'_>, width: u16, layout: &mut CellLayout) -> bool {
    if matches!(&cell.body, CellBody::Tool(_))
        && !ctx.store.transcript.tool_batch(&cell.id).is_empty()
    {
        return batch::repaint(cell, ctx, width, layout);
    }
    let Some(rows) = layout.animated.clone() else {
        return false;
    };
    let Some(old) = layout.lines.get(rows.clone()) else {
        return false;
    };
    let fresh = match &cell.body {
        CellBody::Tool(tool) => tool::animated_rows(cell, tool, ctx, width, old),
        CellBody::Message(message) if message.role == "bashExecution" => {
            bash::animated_rows(message, ctx, width, old)
        }
        CellBody::Message(message) => assistant::animated_rows(cell, message, ctx, width, old),
        _ => None,
    };
    let Some(fresh) = fresh.filter(|fresh| fresh.len() == rows.len()) else {
        return false;
    };
    for (slot, line) in layout.lines[rows].iter_mut().zip(fresh) {
        *slot = line;
    }
    true
}

/// Whether the cell shows its expanded form: the global Ctrl+O state, flipped by the cell's own toggle.
pub fn expanded(cell: &Cell, ctx: &Ctx<'_>) -> bool {
    ctx.store.transcript.expand_all != cell.toggled
}

/// The plain text of each row of a layout: what selection copies and search reads. Rows a rich block covers carry
/// the block's own plain form and are marked `opaque`, so search skips them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RowText {
    pub text: Vec<String>,
    pub opaque: Vec<bool>,
    /// Per-row break kind (hard newline vs soft wrap) so copying rejoins wrapped lines cleanly.
    pub breaks: Vec<RowBreak>,
    /// Leading decorative chrome columns skipped when copying text.
    pub chrome_cols: Vec<u16>,
}

/// Plain rows of `layout`.
pub fn text_rows(layout: &CellLayout) -> RowText {
    let mut text: Vec<String> = layout
        .lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect();
    let count = text.len();
    let mut opaque = vec![false; count];
    let mut breaks = vec![RowBreak::Hard; count];
    for (slot, brk) in breaks.iter_mut().zip(&layout.breaks) {
        *slot = *brk;
    }
    let mut chrome_cols = vec![0u16; count];
    for (slot, cols) in chrome_cols.iter_mut().zip(&layout.chrome_cols) {
        *slot = *cols;
    }
    for &row in &layout.opaque_rows {
        if let (Some(slot), Some(flag)) = (text.get_mut(row), opaque.get_mut(row)) {
            slot.clear();
            *flag = true;
        }
    }
    for placed in &layout.blocks {
        let mut plain = placed.block.text().lines();
        for row in placed.row..placed.row + usize::from(placed.height) {
            if let (Some(slot), Some(flag)) = (text.get_mut(row), opaque.get_mut(row)) {
                *slot = plain.next().unwrap_or("").to_string();
                *flag = true;
            }
            if let Some(brk) = breaks.get_mut(row) {
                *brk = RowBreak::Hard;
            }
            if let Some(chrome) = chrome_cols.get_mut(row) {
                *chrome = 0;
            }
        }
    }
    RowText {
        text,
        opaque,
        breaks,
        chrome_cols,
    }
}

/// The text every expand hint ends in. `expandHint()` is only shown where content is hidden, so search reads it as
/// the fold mark (a zero-width mark): `No matches · collapsed blocks not searched`.
pub const FOLD_MARK: &str = "to expand)";

/// Whether a row carries an expand hint (`… N lines hidden ▸`, a collapsed card's or summary's `(ctrl+o to expand)`) or
/// is a hidden thinking run. A hint wrapped over two rows is found in the joined search corpus instead.
pub fn is_fold_row(text: &str) -> bool {
    text.contains(FOLD_MARK)
        || text.contains(BUDGET_MARK)
        || ends_in_fold_mark(text)
        || is_hidden_thought(text)
}

/// Whether a row ends in the mark of a folded card.
pub fn ends_in_fold_mark(text: &str) -> bool {
    text.trim_end()
        .strip_suffix(notice::fold_mark())
        .is_some_and(|before| before.ends_with(' '))
}

/// Whether a row is the header of a hidden thinking run (`▸ ∴ Thought for 3s`).
pub fn is_hidden_thought(text: &str) -> bool {
    let mut words = text.split_whitespace();
    words.next() == Some(crate::theme::glyphs::set().collapsed)
        && words.next().is_some()
        && words
            .next()
            .is_some_and(|word| word.starts_with("Thought") || word.starts_with("Thinking"))
}

/// The text a body clipped to the per-frame budget ends its notice in: the clipped part is not laid out, so search
/// treats the cell as folded too.
pub const BUDGET_MARK: &str = "omitted for frame budget";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_expand_hint_marks_a_fold() {
        assert!(is_fold_row(" … 5 lines hidden (ctrl+o to expand)"));
        assert!(is_fold_row(
            " [compaction] summary (ctrl+o or click to expand)"
        ));
        assert!(is_fold_row("   ⎿ 42 passed ▸   "));
        assert!(is_fold_row(" ▸ ∴ Thought for 3s · 4 lines"));
        assert!(!is_fold_row(" ▾ ∴ Thought for 3s"));
        assert!(!is_fold_row("File ▸ Open"));
        assert!(!is_fold_row("plain text about expanding"));
        assert!(is_fold_row(
            "… +12 later lines (3 KiB) omitted for frame budget"
        ));
    }

    #[test]
    fn block_rows_carry_the_blocks_plain_text() {
        let block: Result<RichBlock, _> = serde_json::from_value(serde_json::json!({
            "type": "tree", "text": "root\n a", "nodes": [{ "label": "root" }]
        }));
        let Ok(block) = block else {
            panic!("tree block decodes");
        };
        let mut layout = CellLayout::from_lines(vec![Line::from("before")]);
        layout.push_block(block, 2);
        let rows = text_rows(&layout);
        assert_eq!(rows.text, vec!["before", "root", " a"]);
        assert_eq!(rows.opaque, vec![false, true, true]);
    }

    #[test]
    fn a_report_is_framed_by_rules_above_its_title_and_below_its_text() {
        use crate::store::transcript::Report;
        use crate::ui::cells::notice::testing::{rows, with_ctx};
        let store = crate::store::Store::new();
        let report = Report {
            title: "Context".to_string(),
            markdown: "used 12k of 200k".to_string(),
        };
        let layout = with_ctx(&store, |ctx| report_layout(&report, ctx, 20));
        let drawn: Vec<String> = rows(&layout)
            .iter()
            .map(|row| row.trim_end().to_string())
            .collect();
        let rule = "\u{2500}".repeat(20);
        // `appendReport`: Spacer, rule, title, Spacer, then the Markdown padded by a blank row above and below, rule.
        assert_eq!(
            drawn,
            vec![
                String::new(),
                rule.clone(),
                " Context".to_string(),
                String::new(),
                String::new(),
                " used 12k of 200k".to_string(),
                String::new(),
                rule,
            ]
        );
        // The rules are painted in the theme's rule gradient, not as plain text.
        let theme = crate::theme::Theme::default();
        assert_eq!(
            layout.lines[1].spans,
            theme.rule_spans(&"\u{2500}".repeat(20))
        );
    }
}
