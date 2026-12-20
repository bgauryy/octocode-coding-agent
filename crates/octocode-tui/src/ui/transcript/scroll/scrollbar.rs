/// Scrollbar geometry of one frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrollbarGeometry {
    pub column: u16,
    pub track_top: u16,
    pub track_height: u16,
    pub thumb_top: u16,
    pub thumb_height: u16,
    pub max_scroll: usize,
}

/// The scrollbar of a viewport of `track_height` rows over `total` rows scrolled to `top`; `None` when everything
/// fits. Thumb height is proportional with a minimum of two rows.
pub fn scrollbar_geometry(
    column: u16,
    track_top: u16,
    track_height: u16,
    total: usize,
    top: usize,
) -> Option<ScrollbarGeometry> {
    let track = usize::from(track_height);
    if track == 0 || total <= track {
        return None;
    }
    let minimum = track.min(2);
    let proportional = (track * track + total / 2) / total;
    let thumb_height = minimum.max(track.min(proportional));
    let max_scroll = total - track;
    let max_thumb = track - thumb_height;
    let offset = (top.min(max_scroll) * max_thumb + max_scroll / 2)
        .checked_div(max_scroll)
        .unwrap_or(0);
    Some(ScrollbarGeometry {
        column,
        track_top,
        track_height,
        thumb_top: track_top + u16::try_from(offset).unwrap_or(0),
        thumb_height: u16::try_from(thumb_height).unwrap_or(track_height),
        max_scroll,
    })
}

impl ScrollbarGeometry {
    /// Whether row `y` is on the thumb.
    pub fn on_thumb(&self, y: u16) -> bool {
        y >= self.thumb_top && y < self.thumb_top + self.thumb_height
    }

    /// The scroll fraction (0 to 1) for a pointer at row `y` holding the thumb `grab` rows from its top.
    pub fn fraction_at(&self, y: u16, grab: u16) -> f64 {
        let max_thumb = self.track_height.saturating_sub(self.thumb_height);
        if max_thumb == 0 {
            return 0.0;
        }
        let wanted = i32::from(y) - i32::from(self.track_top) - i32::from(grab);
        let clamped = wanted.clamp(0, i32::from(max_thumb));
        f64::from(clamped) / f64::from(max_thumb)
    }
}

/// The percentage the jump label shows: how far down the content the top row is.
pub fn percent(top: usize, total: usize, viewport: usize) -> usize {
    let scrollable = total.saturating_sub(viewport).max(1);
    ((top as f64 / scrollable as f64) * 100.0)
        .round()
        .clamp(0.0, 100.0) as usize
}

/// The jump-to-latest label: `New output · ` only when rows arrived below, the bound key only when there is one.
pub fn pill_label(
    rows_below: usize,
    percent: usize,
    new_output: bool,
    key: Option<&str>,
) -> String {
    let set = crate::theme::glyphs::set();
    let sep = set.sep;
    let arrived = if new_output {
        format!("New output{sep}")
    } else {
        String::new()
    };
    let key = key
        .filter(|key| !key.is_empty())
        .map(|key| format!("{sep}{key}"))
        .unwrap_or_default();
    format!(
        " {} {arrived}{rows_below} rows below{sep}{percent}%{sep}Jump to latest message{key} ",
        set.arrow_down
    )
}

/// What a frame's row count was measured against: the layout inputs every height depends on (width, layout epoch,
/// expand-all, thinking hidden). `None` when some heights were estimates.
pub type ArrivalBasis = Option<(u16, u64, bool, bool)>;

/// Counts the rows that arrived below a reader who stayed put (the "New output" part of the label).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Arrivals {
    last: Option<(usize, usize, ArrivalBasis)>,
    last_cells: Option<usize>,
    last_tail: Option<(crate::store::CellId, u64)>,
    pub arrived: usize,
}

impl Arrivals {
    /// Called every frame: resets at the end, else counts growth while `top` held; never more than rows below.
    /// Growth counts only between two frames measured exactly against the same layout inputs: rows that change
    /// because the width changed or estimated heights got measured are not new output.
    pub fn track(
        &mut self,
        following: bool,
        top: usize,
        total: usize,
        viewport: usize,
        basis: ArrivalBasis,
    ) {
        if following {
            *self = Self::default();
            return;
        }
        if let Some((last_top, last_total, last_basis)) = self.last
            && last_top == top
            && basis.is_some()
            && last_basis == basis
        {
            self.arrived += total.saturating_sub(last_total);
        }
        let below = total.saturating_sub(top + viewport);
        self.arrived = self.arrived.min(below);
        self.last = Some((top, total, basis));
    }

    /// Accumulates arrivals by cell-count and tail-revision delta even while `!heights.complete()` (`basis.is_none()`),
    /// so long sessions with unmeasured off-screen cells still show "New output" while scrolled up.
    pub fn track_cells(
        &mut self,
        following: bool,
        cell_count: usize,
        tail_rev: Option<(crate::store::CellId, u64)>,
        rows_below: usize,
        exact: bool,
    ) {
        if following {
            self.last_cells = None;
            self.last_tail = None;
            return;
        }
        if !exact {
            if let Some(prev_count) = self.last_cells
                && cell_count > prev_count
            {
                self.arrived = self.arrived.saturating_add(cell_count - prev_count);
            } else if let (Some(prev_tail), Some(cur_tail)) = (&self.last_tail, &tail_rev)
                && prev_tail.0 == cur_tail.0
                && cur_tail.1 > prev_tail.1
            {
                self.arrived = self.arrived.max(1);
            }
            self.arrived = self.arrived.min(rows_below);
        }
        self.last_cells = Some(cell_count);
        self.last_tail = tail_rev;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Wheel
// ---------------------------------------------------------------------------------------------------------------
