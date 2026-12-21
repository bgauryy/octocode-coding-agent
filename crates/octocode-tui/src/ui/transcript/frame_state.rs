use super::*;

/// What the visible list, the gaps and the cells' heights depend on besides content: the transcript's shape
/// (`structure`, which a streamed delta leaves alone), which cells regular mode committed, the width, the layout epoch
/// (a theme or setting change) and the expand and thinking toggles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LayoutKey {
    pub(super) structure: (u64, usize),
    pub(super) committed: Option<usize>,
    pub(super) width: u16,
    pub(super) epoch: u64,
    pub(super) expand_all: bool,
    pub(super) thinking_hidden: bool,
}

/// `LayoutKey` and the rows above the first cell (the banner and the history row).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct MemoKey {
    pub(super) layout: LayoutKey,
    pub(super) header: i64,
}

/// The visible cells (indices into the transcript's cells), their measured heights, the blank rows between them and the
/// row prefix, ready to reuse by the next frame. `seq` is the transcript's content sequence they are current to:
/// later content changes patch single cells.
#[derive(Debug)]
pub(super) struct FrameMemo {
    pub(super) key: MemoKey,
    pub(super) order: Vec<usize>,
    pub(super) seq: u64,
    pub(super) heights: measurement::Heights,
    /// The session's `streaming` and background-work flags the heights were measured under. Only active tool cells
    /// depend on them, so a flip re-measures those cells instead of rebuilding the index.
    pub(super) session_flags: (bool, bool),
}

/// Borrow the cached order directly. A warm frame only dereferences cells it visits.
#[derive(Clone, Copy)]
pub(super) struct VisibleCells<'a> {
    pub(super) all: &'a [Cell],
    pub(super) order: &'a [usize],
}

impl<'a> VisibleCells<'a> {
    pub(super) fn at(self, index: usize) -> &'a Cell {
        &self.all[self.order[index]]
    }

    /// A batch of deltas to the same cell needs one lookup of its final revision.
    pub(super) fn changed_positions(self, changes: &[usize]) -> impl Iterator<Item = usize> {
        changes
            .chunk_by(|a, b| a == b)
            .filter_map(move |run| self.order.binary_search(&run[0]).ok())
    }

    pub(super) fn iter(self) -> impl Iterator<Item = &'a Cell> {
        self.order.iter().map(move |&index| &self.all[index])
    }
}

/// Finds visible cell `id` (sorted by `key`), or where it would sit.
pub(super) fn find_cell(
    cells: VisibleCells<'_>,
    id: &CellId,
    key: SortKey,
) -> Result<usize, usize> {
    let start = cells
        .order
        .partition_point(|&index| cells.all[index].key < key);
    let mut at = start;
    while at < cells.order.len() && cells.at(at).key == key {
        if &cells.at(at).id == id {
            return Ok(at);
        }
        at += 1;
    }
    // Keys can change; fall back to a scan before giving up.
    cells.iter().position(|cell| &cell.id == id).ok_or(start)
}

pub(super) fn is_user(cell: &Cell) -> bool {
    cell.message().is_some_and(|message| message.role == "user")
}
