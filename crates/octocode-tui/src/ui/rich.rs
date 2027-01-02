//! Rich blocks: tables, images, charts, bar charts, sparklines, gauges, canvases and trees, drawn inside virtualized
//! transcript cells and inside modals through one type, `RichBlock`.
//!
//! A block's height is pure in its data and
//! the width; a non-image block renders once into an offscreen buffer kept in `BlockCache` (keyed by the block, the
//! width and the theme revision) and the visible rows are copied (`render_rows`), so a block scrolled half out of the
//! viewport is cheap and exact and a static block costs a copy per frame. The copy is transparent: cells the block
//! leaves empty keep what the cell drew beneath (a tool band's surface), and colours the block leaves unset keep the
//! cell's. Images render through `ratatui-image`'s `SlicedImage` (negative row offsets for partial clipping).
//! Markdown tables stay line-based, not `Table`. New kinds arrive as new ToolDisplay block types defined in
//! `packages/contracts` first; `RichBlock` deserializes them (tag `type`, camelCase). A block with no data draws its
//! `text` on one muted row.

pub mod canvas;
pub mod chart;
pub mod gauge;
pub mod image;
pub mod link;
pub mod table;
pub mod tree;

use std::collections::HashMap;

use ratatui::buffer::{Buffer, Cell};
use ratatui::layout::Rect;
use ratatui::style::Style;
use serde::Deserialize;
use unicode_width::UnicodeWidthStr;

use super::ViewState;
use super::component::Ctx;
use crate::protocol::DisplayBlock;
use crate::text::truncate;
use crate::theme::{Token, glyphs};

/// Rendered blocks kept between frames.
const CACHE_BLOCKS: usize = 32;
/// Cells kept across every cached block (a block larger than this renders offscreen every frame instead).
const CACHE_CELLS: usize = 256 * 1024;

/// Every rich block kind. Each variant's `text` is its plain form (copy, search, screen readers, older surfaces).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RichBlock {
    Table(table::TableBlock),
    Image(image::ImageBlock),
    Chart(chart::ChartBlock),
    BarChart(chart::BarChartBlock),
    Sparkline(chart::SparklineBlock),
    Gauge(gauge::GaugeBlock),
    Canvas(canvas::CanvasBlock),
    Tree(tree::TreeBlock),
}

impl DisplayBlock {
    /// The block as this terminal draws it; `None` for line-based blocks.
    pub fn to_rich_block(&self) -> Option<RichBlock> {
        match self {
            Self::Table(block) => Some(RichBlock::Table(table::TableBlock {
                text: block.text.clone(),
                header: block.header.clone(),
                rows: block.rows.clone(),
                align: block.align.clone(),
                selected: block.selected,
            })),
            Self::Tree(block) => Some(RichBlock::Tree(tree::TreeBlock {
                text: block.text.clone(),
                nodes: block.nodes.clone(),
            })),
            Self::Gauge(block) => Some(RichBlock::Gauge(gauge::GaugeBlock {
                text: block.text.clone(),
                label: block.label.clone(),
                ratio: block.ratio,
                tone: block.tone.clone(),
                line: block.line,
            })),
            Self::Sparkline(block) => Some(RichBlock::Sparkline(chart::SparklineBlock {
                text: block.text.clone(),
                values: block.values.clone(),
                max: block.max,
                tone: block.tone.clone(),
            })),
            Self::BarChart(block) => Some(RichBlock::BarChart(chart::BarChartBlock {
                text: block.text.clone(),
                horizontal: block.horizontal,
                groups: block.groups.clone(),
            })),
            Self::Chart(block) => Some(RichBlock::Chart(chart::ChartBlock {
                text: block.text.clone(),
                kind: block.kind,
                series: block.series.clone(),
                x: block.x.clone(),
                y: block.y.clone(),
                marker: block.marker.clone(),
            })),
            Self::Canvas(block) => Some(RichBlock::Canvas(canvas::CanvasBlock {
                text: block.text.clone(),
                x: block.x,
                y: block.y,
                shapes: block.shapes.clone(),
                marker: block.marker.clone(),
            })),
            _ => None,
        }
    }
}

impl RichBlock {
    /// Rows the kind itself takes at `width` (0 when it has no data, or is a plot and the terminal has only ASCII).
    fn kind_height(&self, width: u16) -> u16 {
        match self {
            Self::Chart(_) | Self::Canvas(_) if glyphs::set().is_ascii() => 0,
            Self::Table(block) => block.desired_height(width),
            Self::Image(_) => 1,
            Self::Chart(_) => chart::ChartBlock::height_for(width),
            Self::BarChart(block) => block.desired_height(width),
            Self::Sparkline(block) => block.desired_height(width),
            Self::Gauge(_) => 1,
            Self::Canvas(_) => canvas::CanvasBlock::height_for(width),
            Self::Tree(block) => block.desired_height(width),
        }
    }

    /// Rows the block takes at `width` (pure in data and width). A block with no data but a `text` takes one row.
    pub fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        if let Self::Image(block) = self {
            return block.height(ctx, width);
        }
        match self.kind_height(width) {
            0 => u16::from(!self.text().trim().is_empty()),
            height => height,
        }
    }

    /// Draws a non-image block into `area` (no interaction regions).
    fn render_static(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if self.kind_height(area.width) == 0 {
            draw_summary(ctx, self.text(), area, buf);
            return;
        }
        match self {
            Self::Table(block) => block.render(ctx, area, buf),
            Self::Image(_) => {}
            Self::Chart(block) => block.render(ctx, area, buf),
            Self::BarChart(block) => block.render(ctx, area, buf),
            Self::Sparkline(block) => block.render(ctx, area, buf),
            Self::Gauge(block) => block.render(ctx, area, buf),
            Self::Canvas(block) => block.render(ctx, area, buf),
            Self::Tree(block) => block.render(ctx, area, buf),
        }
    }

    /// Draws the whole block into `area`.
    #[cfg(test)]
    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        match self {
            Self::Image(block) => block.render(ctx, area, 0, buf, view),
            _ => self.render_static(ctx, area, buf),
        }
    }

    /// Draws rows `first_row..first_row + area.height` of the block into `area` (the block may be partially
    /// scrolled). Non-image blocks come from the offscreen cache in `view.images.blocks`.
    pub fn render_rows(
        &self,
        ctx: &Ctx<'_>,
        area: Rect,
        first_row: u16,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        if let Self::Image(block) = self {
            block.render(ctx, area, first_row, buf, view);
            return;
        }
        if area.width == 0 || area.height == 0 {
            return;
        }
        let theme_rev = ctx.store.app.theme_rev;
        let cache = &mut view.images.blocks;
        if let Some(rendered) = cache.get(self, area.width, theme_rev) {
            blit_rows(rendered, first_row, area, buf);
            return;
        }
        let height = self.desired_height(ctx, area.width);
        if height == 0 {
            return;
        }
        let full = Rect::new(0, 0, area.width, height);
        let mut scratch = Buffer::empty(full);
        self.render_static(ctx, full, &mut scratch);
        blit_rows(&scratch, first_row, area, buf);
        cache.insert(self, area.width, theme_rev, scratch);
    }

    /// The plain form.
    pub fn text(&self) -> &str {
        match self {
            Self::Table(block) => &block.text,
            Self::Image(block) => &block.text,
            Self::Chart(block) => &block.text,
            Self::BarChart(block) => &block.text,
            Self::Sparkline(block) => &block.text,
            Self::Gauge(block) => &block.text,
            Self::Canvas(block) => &block.text,
            Self::Tree(block) => &block.text,
        }
    }
}

/// One muted line standing in for a block that has no data or too little room (the first line of its `text`).
pub fn draw_summary(ctx: &Ctx<'_>, text: &str, area: Rect, buf: &mut Buffer) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let first = text.lines().next().unwrap_or_default();
    buf.set_stringn(
        area.x,
        area.y,
        truncate(first, usize::from(area.width)).as_ref(),
        usize::from(area.width),
        ctx.theme.style(Token::Muted),
    );
}

/// A rendered block and what it was rendered for.
struct CachedBlock {
    block: RichBlock,
    width: u16,
    theme_rev: u64,
    buffer: Buffer,
    used: u64,
}

/// Cache key for rendered Mermaid diagram lines: `(source_hash, width, theme_rev, ascii)`.
pub type MermaidCacheKey = (u64, u16, u64, bool);

struct CachedMermaid {
    lines: Vec<ratatui::text::Line<'static>>,
    used: u64,
}

/// Offscreen renders of non-image blocks, least recently used out (`CACHE_BLOCKS` blocks, `CACHE_CELLS` cells).
/// Entries are found by the block's address (layouts hold blocks in an `Arc`) and checked against a copy of the
/// block, so a new block that reuses a freed address never shows an old render. Also caches rendered Mermaid
/// `Vec<Line<'static>>` keyed by `(source_hash, width, theme_rev, ascii)`.
#[derive(Default)]
pub struct BlockCache {
    entries: HashMap<usize, CachedBlock>,
    mermaid: HashMap<MermaidCacheKey, CachedMermaid>,
    clock: u64,
    cells: usize,
}

fn address(block: &RichBlock) -> usize {
    std::ptr::from_ref(block) as usize
}

fn area_cells(buffer: &Buffer) -> usize {
    usize::from(buffer.area.width) * usize::from(buffer.area.height)
}

impl BlockCache {
    /// Blocks held.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn get(&mut self, block: &RichBlock, width: u16, theme_rev: u64) -> Option<&Buffer> {
        self.clock += 1;
        let clock = self.clock;
        let entry = self.entries.get_mut(&address(block))?;
        if entry.width != width || entry.theme_rev != theme_rev || entry.block != *block {
            return None;
        }
        entry.used = clock;
        Some(&entry.buffer)
    }

    fn insert(&mut self, block: &RichBlock, width: u16, theme_rev: u64, buffer: Buffer) {
        let key = address(block);
        if let Some(old) = self.entries.remove(&key) {
            self.cells -= area_cells(&old.buffer);
        }
        let cells = area_cells(&buffer);
        if cells > CACHE_CELLS {
            return;
        }
        self.clock += 1;
        self.cells += cells;
        self.entries.insert(
            key,
            CachedBlock {
                block: block.clone(),
                width,
                theme_rev,
                buffer,
                used: self.clock,
            },
        );
        while self.entries.len() > CACHE_BLOCKS || self.cells > CACHE_CELLS {
            let oldest = self
                .entries
                .iter()
                .filter(|(candidate, _)| **candidate != key)
                .min_by_key(|(_, entry)| entry.used)
                .map(|(candidate, _)| *candidate);
            let Some(oldest) = oldest else {
                break;
            };
            if let Some(old) = self.entries.remove(&oldest) {
                self.cells -= area_cells(&old.buffer);
            }
        }
    }

    /// Looks up cached rendered Mermaid lines by `(source_hash, width, theme_rev, ascii)`.
    pub fn get_mermaid(&mut self, key: MermaidCacheKey) -> Option<&[ratatui::text::Line<'static>]> {
        self.clock += 1;
        let clock = self.clock;
        let entry = self.mermaid.get_mut(&key)?;
        entry.used = clock;
        Some(&entry.lines)
    }

    /// Stores rendered Mermaid lines in the bounded LRU cache (`CACHE_BLOCKS` entries).
    pub fn insert_mermaid(
        &mut self,
        key: MermaidCacheKey,
        lines: Vec<ratatui::text::Line<'static>>,
    ) {
        self.clock += 1;
        let clock = self.clock;
        self.mermaid
            .insert(key, CachedMermaid { lines, used: clock });
        while self.mermaid.len() > CACHE_BLOCKS {
            let oldest = self
                .mermaid
                .iter()
                .filter(|(candidate, _)| **candidate != key)
                .min_by_key(|(_, entry)| entry.used)
                .map(|(candidate, _)| *candidate);
            let Some(oldest) = oldest else {
                break;
            };
            self.mermaid.remove(&oldest);
        }
    }

    /// Number of cached Mermaid entries.
    #[cfg(test)]
    pub fn mermaid_len(&self) -> usize {
        self.mermaid.len()
    }
}

/// Copies rows `first_row..` of `source` into `area` of `target` the way drawing them there would: a cell the
/// source left empty keeps the target's, and a colour the source left unset keeps the target's.
pub fn blit_rows(source: &Buffer, first_row: u16, area: Rect, target: &mut Buffer) {
    let start = u32::from(source.area.y) + u32::from(first_row);
    for row in 0..area.height {
        let Ok(source_y) = u16::try_from(start + u32::from(row)) else {
            break;
        };
        if source_y >= source.area.bottom() {
            break;
        }
        let y = area.y.saturating_add(row);
        let mut covered_until = 0u16;
        for column in 0..area.width.min(source.area.width) {
            let x = area.x.saturating_add(column);
            let Some(cell) = source.cell((source.area.x + column, source_y)) else {
                continue;
            };
            let Some(into) = target.cell_mut((x, y)) else {
                continue;
            };
            if column < covered_until {
                // The trailing half of a wide glyph copied just before.
                into.reset();
                continue;
            }
            if *cell == Cell::EMPTY {
                continue;
            }
            let mut style = Style::default().add_modifier(cell.modifier);
            if crate::theme::is_set_color(cell.fg) {
                style = style.fg(cell.fg);
            }
            if crate::theme::is_set_color(cell.bg) {
                style = style.bg(cell.bg);
            }
            into.set_symbol(cell.symbol());
            into.set_style(style);
            into.set_diff_option(cell.diff_option);
            let width = u16::try_from(cell.symbol().width()).unwrap_or(1);
            covered_until = column.saturating_add(width.max(1));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use ratatui::style::Color;
    use std::sync::Arc;
    use std::time::Instant;

    fn decode(value: serde_json::Value) -> RichBlock {
        match serde_json::from_value(value) {
            Ok(block) => block,
            Err(error) => panic!("block decodes: {error}"),
        }
    }

    fn row(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    fn table(rows: &[[&str; 2]]) -> RichBlock {
        decode(serde_json::json!({
            "type": "table", "text": "t", "header": ["name", "note"],
            "rows": rows.iter().map(|row| vec![row[0], row[1]]).collect::<Vec<_>>(),
        }))
    }

    #[test]
    fn every_rich_display_block_converts_and_line_blocks_do_not() {
        for value in [
            serde_json::json!({"type": "table", "text": "t", "header": ["Name"], "rows": [["alpha"]]}),
            serde_json::json!({"type": "tree", "text": "r", "nodes": [{"label": "root"}]}),
            serde_json::json!({"type": "gauge", "text": "g", "label": "cpu", "ratio": 0.5}),
            serde_json::json!({"type": "sparkline", "text": "s", "values": [1, null, 3]}),
            serde_json::json!({"type": "barChart", "text": "b", "groups": [{"bars": [{"label": "a", "value": 2}]}]}),
            serde_json::json!({"type": "chart", "text": "c", "series": [{"name": "s", "points": [[0, 1]]}]}),
            serde_json::json!({"type": "canvas", "text": "v", "shapes": [{"shape": "line", "x1": 0, "y1": 0, "x2": 1, "y2": 1}]}),
        ] {
            let block: DisplayBlock = serde_json::from_value(value).unwrap();
            let rich = block.to_rich_block().unwrap_or_else(|| panic!("{block:?}"));
            assert_eq!(rich.text(), block.text());
        }
        let line: DisplayBlock =
            serde_json::from_value(serde_json::json!({"type": "text", "text": "x"})).unwrap();
        assert!(line.to_rich_block().is_none());
    }

    #[test]
    fn renders_a_partially_visible_block_by_rows() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let block = decode(serde_json::json!({
            "type": "tree", "text": "root", "nodes": [{ "label": "root", "children": [{ "label": "a" }, { "label": "b" }] }]
        }));
        assert_eq!(block.desired_height(&ctx, 20), 3);
        let mut buf = Buffer::empty(Rect::new(0, 0, 20, 2));
        block.render_rows(&ctx, Rect::new(0, 0, 20, 2), 1, &mut buf, &mut view);
        assert_eq!(row(&buf, 0), "├─ a");
        assert_eq!(row(&buf, 1), "└─ b");
    }

    #[test]
    fn every_kind_decodes_has_a_height_and_a_text_projection() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let blocks = [
            serde_json::json!({ "type": "table", "text": "t", "header": ["a", "b"], "rows": [["1", "2"]] }),
            serde_json::json!({ "type": "image", "text": "i", "asset": { "id": "x", "mimeType": "image/png", "size": 3 } }),
            serde_json::json!({ "type": "chart", "text": "c", "series": [{ "name": "s", "points": [[0, 1], [1, 2]] }] }),
            serde_json::json!({ "type": "barChart", "text": "b", "horizontal": true, "groups": [{ "bars": [{ "label": "a", "value": 2 }] }] }),
            serde_json::json!({ "type": "sparkline", "text": "s", "values": [1, null, 3] }),
            serde_json::json!({ "type": "gauge", "text": "g", "label": "5h", "ratio": 4.2 }),
            serde_json::json!({ "type": "canvas", "text": "v", "shapes": [{ "shape": "line", "x1": 0, "y1": 0, "x2": 1, "y2": 1 }] }),
            serde_json::json!({ "type": "tree", "text": "r", "nodes": [{ "label": "n" }] }),
        ];
        for value in blocks {
            let block = decode(value);
            assert!(!block.text().is_empty());
            for width in [1u16, 8, 30, 120] {
                let height = block.desired_height(&ctx, width);
                assert!(height >= 1, "{block:?} at {width}");
                let mut view = ViewState::new();
                let mut buf = Buffer::empty(Rect::new(0, 0, width, height));
                block.render(&ctx, Rect::new(0, 0, width, height), &mut buf, &mut view);
                // Every row offset is safe, including past the end and near `u16::MAX`.
                for first_row in (0..=height).chain([u16::MAX - 1, u16::MAX]) {
                    let rows = height.saturating_sub(first_row).max(1);
                    let mut part = Buffer::empty(Rect::new(0, 0, width, rows));
                    block.render_rows(
                        &ctx,
                        Rect::new(0, 0, width, rows),
                        first_row,
                        &mut part,
                        &mut view,
                    );
                }
            }
        }
    }

    #[test]
    fn a_clipped_table_matches_the_same_rows_of_the_full_render() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = table(&[["a", "one two three four five six"], ["b", "x"], ["c", "y"]]);
        let width = 14;
        let height = block.desired_height(&ctx, width);
        let mut view = ViewState::new();
        let mut full = Buffer::empty(Rect::new(0, 0, width, height));
        block.render(&ctx, Rect::new(0, 0, width, height), &mut full, &mut view);
        let mut part = Buffer::empty(Rect::new(0, 0, width, 2));
        block.render_rows(&ctx, Rect::new(0, 0, width, 2), 2, &mut part, &mut view);
        for y in 0..2 {
            for x in 0..width {
                assert_eq!(part[(x, y)], full[(x, y + 2)], "cell ({x},{y})");
            }
        }
    }

    #[test]
    fn a_static_block_renders_once_and_is_copied_afterwards() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let block = Arc::new(table(&[["a", "1"], ["b", "2"]]));
        let area = Rect::new(0, 0, 20, 3);
        let mut first = Buffer::empty(area);
        block.render_rows(&ctx, area, 0, &mut first, &mut view);
        assert_eq!(view.images.blocks.len(), 1);
        let mut second = Buffer::empty(area);
        block.render_rows(&ctx, area, 0, &mut second, &mut view);
        assert_eq!(first, second);
        assert_eq!(view.images.blocks.len(), 1);
        // Numeric columns right-align on their own (`rich/table.rs`).
        assert_eq!(row(&second, 1), "a        1");
        // Another width is another render (and replaces the entry for that block).
        let narrow = Rect::new(0, 0, 12, 3);
        let mut buf = Buffer::empty(narrow);
        block.render_rows(&ctx, narrow, 0, &mut buf, &mut view);
        assert_eq!(view.images.blocks.len(), 1);
        assert_eq!(row(&buf, 2), "b        2");
    }

    #[test]
    fn a_new_block_or_a_new_theme_is_never_served_an_old_render() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let area = Rect::new(0, 0, 20, 2);
        // Drop each block before the next is made, so allocations may reuse the address.
        for (name, value) in [("alpha", "1"), ("beta", "2"), ("gamma", "3")] {
            let block = Arc::new(table(&[[name, value]]));
            let mut buf = Buffer::empty(area);
            block.render_rows(&ctx, area, 0, &mut buf, &mut view);
            assert!(row(&buf, 1).starts_with(name), "{:?}", row(&buf, 1));
        }
        let block = table(&[["x", "1"]]);
        let mut buf = Buffer::empty(area);
        block.render_rows(&ctx, area, 0, &mut buf, &mut view);
        assert_eq!(buf[(0, 0)].fg, theme.fg(Token::MdHeading));
        let mut store = Store::new();
        store.app.theme_rev = 1;
        let other = Theme::octocode_dark(crate::theme::ColorMode::Ansi256);
        assert_ne!(other.fg(Token::MdHeading), theme.fg(Token::MdHeading));
        let ctx = Ctx::new(&store, &other, Instant::now(), 0.0);
        let mut recolored = Buffer::empty(area);
        block.render_rows(&ctx, area, 0, &mut recolored, &mut view);
        assert_eq!(recolored[(0, 0)].fg, other.fg(Token::MdHeading));
    }

    #[test]
    fn the_cache_is_bounded() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let blocks: Vec<RichBlock> = (0..CACHE_BLOCKS + 8)
            .map(|index| table(&[["row", &index.to_string()]]))
            .collect();
        let area = Rect::new(0, 0, 12, 2);
        for block in &blocks {
            let mut buf = Buffer::empty(area);
            block.render_rows(&ctx, area, 0, &mut buf, &mut view);
        }
        assert_eq!(view.images.blocks.len(), CACHE_BLOCKS);
        // A render too large to keep is drawn without being kept.
        let mut cache = BlockCache::default();
        cache.insert(&blocks[0], 80, 0, Buffer::empty(Rect::new(0, 0, 80, 4000)));
        assert!(cache.is_empty());
    }

    #[test]
    fn copied_rows_keep_the_surface_beneath() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let block = table(&[["日本", "1"]]);
        let area = Rect::new(2, 1, 16, 2);
        let surface = Color::Rgb(1, 2, 3);
        let mut buf = Buffer::empty(Rect::new(0, 0, 20, 4));
        buf.set_style(buf.area, Style::default().bg(surface));
        block.render_rows(&ctx, area, 0, &mut buf, &mut view);
        // Text keeps the band, and empty cells of the block keep it too.
        assert_eq!(buf[(2, 2)].symbol(), "日");
        assert_eq!(buf[(2, 2)].bg, surface);
        assert_eq!(buf[(3, 2)].symbol(), " ");
        assert_eq!(buf[(17, 2)].bg, surface);
        assert_eq!(buf[(2, 1)].fg, theme.fg(Token::MdHeading));
        // Outside the area nothing changed.
        assert_eq!(buf[(1, 1)].symbol(), " ");
        assert_eq!(buf[(0, 3)].bg, surface);
    }

    #[test]
    fn a_block_without_data_shows_its_text() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        for value in [
            serde_json::json!({ "type": "table", "text": "no rows yet" }),
            serde_json::json!({ "type": "barChart", "text": "no rows yet", "groups": [] }),
            serde_json::json!({ "type": "tree", "text": "no rows yet\nsecond line", "nodes": [] }),
        ] {
            let block = decode(value);
            assert_eq!(block.desired_height(&ctx, 30), 1);
            let mut buf = Buffer::empty(Rect::new(0, 0, 30, 1));
            block.render_rows(&ctx, Rect::new(0, 0, 30, 1), 0, &mut buf, &mut view);
            assert_eq!(row(&buf, 0), "no rows yet");
            let mut narrow = Buffer::empty(Rect::new(0, 0, 5, 1));
            block.render_rows(&ctx, Rect::new(0, 0, 5, 1), 0, &mut narrow, &mut view);
            assert_eq!(row(&narrow, 0), "no r…");
        }
        let silent = decode(serde_json::json!({ "type": "table", "text": "" }));
        assert_eq!(silent.desired_height(&ctx, 30), 0);
    }

    #[test]
    fn v14_block_cache_caches_mermaid_lines_by_source_width_theme_ascii() {
        use ratatui::text::Line;
        let mut cache = BlockCache::default();
        let key = (42u64, 80u16, 1u64, false);
        assert!(cache.get_mermaid(key).is_none());
        cache.insert_mermaid(key, vec![Line::from("┌───┐")]);
        assert_eq!(cache.mermaid_len(), 1);
        assert_eq!(cache.get_mermaid(key).map(<[Line<'static>]>::len), Some(1));
        // Different theme_rev or ascii flag misses.
        assert!(cache.get_mermaid((42, 80, 2, false)).is_none());
        assert!(cache.get_mermaid((42, 80, 1, true)).is_none());
    }
}
