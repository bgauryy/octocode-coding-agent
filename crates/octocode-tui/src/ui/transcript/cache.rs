//! The per-cell layout cache, keyed by `(id, rev, width, layout epoch, expand-all, thinking-hidden)`. An animation tick
//! does not rebuild a layout: the rows that animate are redrawn in place (`cells::repaint`).
//!
//! A cell's height outlives its layout: heights are tiny and stay for every cell the
//! transcript has measured, while the layouts (`Arc<CellLayout>`) are bounded by entry count and bytes and the ones
//! unused longest go first, so a long session costs memory in proportion to what was read recently, not to its
//! length. While a selection drags, layouts are frozen: a cached entry at the same width is reused whatever its
//! revision, so the text under the pointer does not move (codex `selection.rs`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::store::{Cell, CellId};
use crate::ui::cells::{self, CellLayout, RowText, StreamCaches};
use crate::ui::component::Ctx;

/// Most layouts kept.
pub const MAX_ENTRIES: usize = 512;

/// Most bytes of layouts kept (an estimate: text plus a fixed cost per span, line and block).
pub const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LayoutKey {
    pub rev: u64,
    pub width: u16,
    pub epoch: u64,
    pub expand_all: bool,
    pub thinking_hidden: bool,
    pub streaming: bool,
    pub lists_background_work: bool,
    pub batch_state: u64,
    pub keep_unfolded: bool,
}

#[derive(Debug)]
struct Entry {
    key: LayoutKey,
    /// The animation tick the retained layout was drawn at.
    tick: u64,
    height: usize,
    layout: Option<Arc<CellLayout>>,
    text: Option<Arc<RowText>>,
    text_bytes: usize,
    bytes: usize,
    used: u64,
}

#[derive(Debug, Default)]
pub struct LayoutCache {
    entries: HashMap<CellId, Entry>,
    /// Only entries that still own a layout participate in eviction; historical height records are not candidates.
    retained_ids: HashSet<CellId>,
    /// Layouts built since the counter was last reset (tests assert only the changed cell rebuilds).
    pub builds: u64,
    /// Animated rows redrawn in place since the counter was last reset.
    pub repaints: u64,
    frame: u64,
    frozen: bool,
    retained: usize,
    retained_bytes: usize,
    /// The streaming replies' Markdown rows, kept across deltas (one cache per layout cache, no process-wide state).
    streams: StreamCaches,
}

fn estimate_bytes(layout: &CellLayout) -> usize {
    let lines: usize = layout
        .lines
        .iter()
        .map(|line| {
            24 + line
                .spans
                .iter()
                .map(|span| 40 + span.content.len())
                .sum::<usize>()
        })
        .sum();
    let regions: usize = layout
        .regions
        .iter()
        .map(|region| {
            let target_bytes = match &region.target {
                crate::ui::interact::Target::CopyCode(code) => code.len() + 16,
                crate::ui::interact::Target::Link { url } => url.capacity(),
                crate::ui::interact::Target::Path { path, .. } => path.capacity(),
                crate::ui::interact::Target::WidgetLine { key, .. } => key.capacity(),
                _ => 0,
            };
            let tooltip_bytes = region.tooltip.as_ref().map_or(0, String::capacity);
            96 + target_bytes + tooltip_bytes
        })
        .sum();
    lines + layout.blocks.len() * 256 + regions
}

impl LayoutCache {
    /// Cells with a known height.
    #[must_use]
    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Layouts currently retained.
    #[must_use]
    pub fn retained(&self) -> usize {
        self.retained
    }

    /// Estimated heap bytes held by retained `CellLayout`s and `RowText`s.
    #[must_use]
    pub fn retained_bytes(&self) -> usize {
        self.retained_bytes
    }

    /// Starts a frame. `frozen` keeps stale layouts while a selection drags.
    pub fn begin_frame(&mut self, frozen: bool) {
        self.frame += 1;
        self.frozen = frozen;
    }

    /// Keeps `id` unfolded across `MessageCompleted` while the scrolled-up user is still reading it.
    pub fn set_keep_unfolded(&mut self, id: Option<CellId>) {
        self.streams.set_keep_unfolded(id);
    }

    fn key_for(&self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> LayoutKey {
        let transcript = &ctx.store.transcript;
        let (streaming, lists_background_work, batch_state) = match &cell.body {
            crate::store::CellBody::Tool(tool) => {
                let members = transcript.tool_batch(&cell.id);
                let any_active = if members.is_empty() {
                    matches!(
                        crate::ui::cells::tool::state(tool),
                        crate::protocol::UiState::Running | crate::protocol::UiState::Waiting
                    )
                } else {
                    members.iter().any(|member| {
                        member.tool().is_some_and(|t| {
                            matches!(
                                crate::ui::cells::tool::state(t),
                                crate::protocol::UiState::Running
                                    | crate::protocol::UiState::Waiting
                            )
                        })
                    })
                };
                let batch_state = if members.is_empty() {
                    0
                } else {
                    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                    for member in &members {
                        for byte in member.rev.to_le_bytes() {
                            h ^= u64::from(byte);
                            h = h.wrapping_mul(0x0100_0000_01b3);
                        }
                        h ^= u64::from(member.toggled);
                        h = h.wrapping_mul(0x0100_0000_01b3);
                    }
                    h
                };
                (
                    any_active && ctx.store.session.streaming,
                    any_active && ctx.store.session.lists_background_work(),
                    batch_state,
                )
            }
            _ => (false, false, 0),
        };
        LayoutKey {
            rev: cell.rev,
            width,
            epoch: transcript.layout_epoch,
            expand_all: transcript.expand_all,
            thinking_hidden: transcript.thinking_hidden,
            streaming,
            lists_background_work,
            batch_state,
            keep_unfolded: self.streams.keeps_unfolded(&cell.id),
        }
    }

    /// The height of `cell` at `width` when it is known and current (or frozen), without building anything.
    pub fn cached_height(&self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> Option<usize> {
        let entry = self.entries.get(&cell.id)?;
        let wanted = self.key_for(cell, ctx, width);
        if entry.key == wanted || (self.frozen && entry.key.width == width) {
            Some(entry.height)
        } else {
            None
        }
    }

    /// The last known height of a cell at any width or revision: an estimate for a cell that must lay out again.
    pub fn estimate(&self, id: &CellId) -> Option<usize> {
        self.entries.get(id).map(|entry| entry.height)
    }

    /// The retained layout of `id`, whatever its revision (selection copy reads the rows it drew).
    pub fn peek_layout(&self, id: &CellId) -> Option<Arc<CellLayout>> {
        self.entries.get(id).and_then(|entry| entry.layout.clone())
    }

    /// The height of `cell` at `width`, laying it out when unknown.
    pub fn height(&mut self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> usize {
        if let Some(height) = self.cached_height(cell, ctx, width) {
            if let Some(entry) = self.entries.get_mut(&cell.id) {
                entry.used = self.frame;
            }
            return height;
        }
        self.get(cell, ctx, width).height()
    }

    /// The layout of `cell` at `width`, built when its key changed (or its layout was evicted).
    pub fn get(&mut self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> Arc<CellLayout> {
        let tick = cells::animation(cell, ctx).map_or(0, |(tick, _)| tick);
        let key = self.key_for(cell, ctx, width);
        if let Some(entry) = self.entries.get_mut(&cell.id) {
            let current = entry.key == key || (self.frozen && entry.key.width == width);
            if current && let Some(layout) = entry.layout.as_mut() {
                entry.used = self.frame;
                if entry.tick == tick || self.frozen {
                    return layout.clone();
                }
                if cells::repaint(cell, ctx, width, Arc::make_mut(layout)) {
                    entry.tick = tick;
                    entry.text = None;
                    self.retained_bytes -= entry.text_bytes;
                    entry.bytes -= entry.text_bytes;
                    entry.text_bytes = 0;
                    self.repaints += 1;
                    return layout.clone();
                }
            }
        }
        self.builds += 1;
        let layout = Arc::new(cells::transcript_layout(
            cell,
            ctx,
            width,
            &mut self.streams,
        ));
        let bytes = estimate_bytes(&layout);
        if let Some(old) = self.entries.get(&cell.id)
            && old.layout.is_some()
        {
            self.retained -= 1;
            self.retained_bytes = self.retained_bytes.saturating_sub(old.bytes);
        }
        self.retained += 1;
        self.retained_bytes += bytes;
        self.retained_ids.insert(cell.id.clone());
        self.entries.insert(
            cell.id.clone(),
            Entry {
                key,
                tick,
                height: layout.height(),
                layout: Some(layout.clone()),
                text: None,
                text_bytes: 0,
                bytes,
                used: self.frame,
            },
        );
        layout
    }

    /// The plain rows of `id`'s retained layout (built once per layout).
    pub fn text_rows(&mut self, id: &CellId) -> Option<Arc<RowText>> {
        let entry = self.entries.get_mut(id)?;
        let layout = entry.layout.as_ref()?;
        if let Some(text) = &entry.text {
            return Some(text.clone());
        }
        let text = Arc::new(cells::text_rows(layout));
        fn storage<T>(items: &Vec<T>) -> usize {
            items.capacity() * size_of::<T>()
        }
        let bytes = storage(&text.text)
            + text.text.iter().map(String::capacity).sum::<usize>()
            + storage(&text.opaque)
            + storage(&text.breaks)
            + storage(&text.chrome_cols);
        entry.text_bytes = bytes;
        entry.bytes += bytes;
        self.retained_bytes += bytes;
        entry.text = Some(text.clone());
        Some(text)
    }

    /// Drops dead layouts eagerly when not frozen, drops layouts past the bounds least recently used first
    /// (never one used this frame or one `keep` names), then forgets cells the transcript no longer holds once
    /// they outnumber it.
    pub fn trim(
        &mut self,
        live_cells: usize,
        keep: impl Fn(&CellId) -> bool,
        alive: impl Fn(&CellId) -> bool,
    ) {
        if !self.frozen {
            if live_cells == 0 {
                self.entries.clear();
                self.retained_ids.clear();
                self.retained = 0;
                self.retained_bytes = 0;
                return;
            }
            let entries = &mut self.entries;
            let retained = &mut self.retained;
            let retained_bytes = &mut self.retained_bytes;
            self.retained_ids.retain(|id| {
                if alive(id) {
                    return true;
                }
                if let Some(entry) = entries.get_mut(id)
                    && entry.layout.take().is_some()
                {
                    entry.text = None;
                    entry.text_bytes = 0;
                    *retained = retained.saturating_sub(1);
                    *retained_bytes = retained_bytes.saturating_sub(entry.bytes);
                    entry.bytes = 0;
                }
                false
            });
        }
        if self.retained > MAX_ENTRIES || self.retained_bytes > MAX_BYTES {
            let mut order: Vec<(u64, CellId)> = self
                .retained_ids
                .iter()
                .filter_map(|id| {
                    let entry = self.entries.get(id)?;
                    (entry.used != self.frame && !keep(id)).then(|| (entry.used, id.clone()))
                })
                .collect();
            order.sort_by_key(|(used, _)| *used);
            for (_, id) in order {
                if self.retained <= MAX_ENTRIES && self.retained_bytes <= MAX_BYTES {
                    break;
                }
                if let Some(entry) = self.entries.get_mut(&id)
                    && entry.layout.take().is_some()
                {
                    entry.text = None;
                    entry.text_bytes = 0;
                    self.retained -= 1;
                    self.retained_bytes = self.retained_bytes.saturating_sub(entry.bytes);
                    entry.bytes = 0;
                    self.retained_ids.remove(&id);
                }
            }
        }
        if !self.frozen && self.entries.len() > live_cells + 64 {
            self.entries.retain(|id, _| alive(id));
            self.retained_ids.retain(|id| self.entries.contains_key(id));
            self.retained = self
                .entries
                .values()
                .filter(|entry| entry.layout.is_some())
                .count();
            self.retained_bytes = self.entries.values().map(|entry| entry.bytes).sum();
        }
    }
}

#[cfg(test)]
mod tests;
