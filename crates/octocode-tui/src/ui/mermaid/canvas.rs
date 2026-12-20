//! A grid of cells. Edges accumulate as direction bits rather than glyphs so crossings and junctions resolve whatever
//! order they are drawn in; `finalize_mask` turns the bits into characters at the end.

use std::cell::Cell;

use super::width::measured;
use crate::theme::glyphs::{self, GlyphSet};

thread_local! {
    /// Maximum canvas width permitted for the current Mermaid render; wider layouts skip `Canvas` allocation.
    static MAX_CANVAS_WIDTH: Cell<Option<usize>> = const { Cell::new(None) };
    /// Bytes allocated by the most recent `Canvas::new` call on this thread (for zero-allocation verification).
    static LAST_ALLOCATED_BYTES: Cell<usize> = const { Cell::new(0) };
}

/// Runs `f` with a pre-allocation width cap for `Canvas::new`; any layout wider than `max_width` allocates `0`
/// canvas bytes and reports its computed width via `Art::width`.
pub(crate) fn with_max_width<R>(max_width: usize, f: impl FnOnce() -> R) -> R {
    struct Guard(Option<usize>);
    impl Drop for Guard {
        fn drop(&mut self) {
            MAX_CANVAS_WIDTH.with(|cell| cell.set(self.0));
        }
    }
    LAST_ALLOCATED_BYTES.with(|cell| cell.set(0));
    let prev = MAX_CANVAS_WIDTH.with(|cell| cell.replace(Some(max_width)));
    let _guard = Guard(prev);
    f()
}

/// Bytes allocated by `Canvas::new` during the last `with_max_width` call on this thread.
#[cfg(test)]
pub(crate) fn last_allocated_bytes() -> usize {
    LAST_ALLOCATED_BYTES.with(Cell::get)
}

/// The ASCII form of a drawn line, corner or arrowhead cell, read from the glyph set: horizontal strokes become
/// `rule`, vertical ones `border_v`, every corner, tee and crossing `grid_mm`, arrowheads the arrows, crosses `times`
/// and diamonds `diamond`. `None` for a cell that is not geometry (text keeps its own characters).
pub(super) fn ascii_cell(c: &str, set: &GlyphSet) -> Option<&'static str> {
    Some(match c {
        "─" | "━" | "╌" => set.rule,
        "│" | "┃" | "╎" => set.border_v,
        "┌" | "┐" | "└" | "┘" | "├" | "┤" | "┬" | "┴" | "┼" | "┏" | "┓" | "┗" | "┛" | "┣" | "┫"
        | "┳" | "┻" | "╋" | "╭" | "╮" | "╰" | "╯" => set.grid_mm,
        "▲" | "△" => set.arrow_up,
        "▼" | "▽" => set.arrow_down,
        "◄" | "◁" => set.arrow_left,
        "▶" | "▷" => set.arrow_right,
        "×" => set.times,
        "◆" | "◇" => set.diamond,
        _ => return None,
    })
}

/// Style class of a cell or span.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cls {
    Border,
    Text,
    Edge,
    EdgeLabel,
    None,
}

/// A run of text of one class.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Span {
    pub text: String,
    pub cls: Cls,
}

/// A drawn diagram: styled rows and the columns the widest row reaches.
#[derive(Debug, Clone)]
pub(crate) struct Art {
    pub styled: Vec<Vec<Span>>,
    pub width: usize,
    pub warnings: Vec<String>,
}

/// The trailing column of a wide glyph; never emitted.
pub(super) const CONT: &str = "\0";

pub(super) const U: u8 = 1;
pub(super) const D: u8 = 2;
pub(super) const L: u8 = 4;
pub(super) const R: u8 = 8;

pub(super) const STY_DOT: u8 = 1;
pub(super) const STY_THICK: u8 = 2;
pub(super) const STY_SOLID: u8 = 4;

pub(super) struct Canvas {
    pub w: usize,
    pub h: usize,
    /// When `w` exceeded `MAX_CANVAS_WIDTH`, holds the unallocated layout width while `w == 0, h == 0`.
    pub(super) skipped_width: Option<usize>,
    pub ch: Vec<String>,
    pub cls: Vec<Cls>,
    pub mask: Vec<u8>,
    pub style: Vec<u8>,
    pub occupied: Vec<bool>,
    pub cur_style: u8,
}

impl Canvas {
    pub fn new(w: usize, h: usize) -> Self {
        let too_wide = MAX_CANVAS_WIDTH.with(|cell| cell.get().is_some_and(|max| w > max));
        if too_wide {
            return Self {
                w: 0,
                h: 0,
                skipped_width: Some(w),
                ch: Vec::new(),
                cls: Vec::new(),
                mask: Vec::new(),
                style: Vec::new(),
                occupied: Vec::new(),
                cur_style: STY_SOLID,
            };
        }
        let n = w * h;
        let bytes = n
            * (std::mem::size_of::<String>()
                + 1
                + std::mem::size_of::<Cls>()
                + std::mem::size_of::<u8>() * 2
                + std::mem::size_of::<bool>());
        LAST_ALLOCATED_BYTES.with(|cell| cell.set(cell.get().saturating_add(bytes)));
        Self {
            w,
            h,
            skipped_width: None,
            ch: vec![" ".to_string(); n],
            cls: vec![Cls::None; n],
            mask: vec![0; n],
            style: vec![0; n],
            occupied: vec![false; n],
            cur_style: STY_SOLID,
        }
    }

    pub fn idx(&self, x: usize, y: usize) -> usize {
        y * self.w + x
    }

    pub fn set(&mut self, x: usize, y: usize, c: &str, cls: Cls) {
        if x >= self.w || y >= self.h {
            return;
        }
        let i = self.idx(x, y);
        self.ch[i] = c.to_string();
        self.cls[i] = cls;
    }

    /// Accumulates direction bits on a free cell; `border` cells are never reclassified.
    pub fn add_bits(&mut self, x: usize, y: usize, bits: u8, cls: Cls) {
        if x >= self.w || y >= self.h {
            return;
        }
        let i = self.idx(x, y);
        if self.occupied[i] {
            return;
        }
        self.mask[i] |= bits;
        self.style[i] |= self.cur_style;
        if self.cls[i] != Cls::Border {
            self.cls[i] = cls;
        }
    }

    /// Stamps a finished sub-canvas at an offset.
    pub fn blit(&mut self, sub: &Self, ox: usize, oy: usize) {
        for sy in 0..sub.h {
            for sx in 0..sub.w {
                let (x, y) = (ox + sx, oy + sy);
                if x >= self.w || y >= self.h {
                    continue;
                }
                let si = sub.idx(sx, sy);
                let di = self.idx(x, y);
                self.ch[di] = sub.ch[si].clone();
                self.cls[di] = sub.cls[si];
                self.style[di] = sub.style[si];
                self.occupied[di] = true;
            }
        }
    }

    /// Adds direction bits even to an occupied cell, so an edge can meet a border.
    pub fn junction(&mut self, x: usize, y: usize, bits: u8) {
        if x >= self.w || y >= self.h {
            return;
        }
        let i = self.idx(x, y);
        self.mask[i] |= bits;
        if self.cls[i] != Cls::Border {
            self.cls[i] = Cls::Edge;
        }
    }

    pub fn seg_v(&mut self, x: usize, y0: usize, y1: usize) {
        let (a, b) = (y0.min(y1), y0.max(y1));
        for y in a..=b {
            let mut bits = 0;
            if y > a {
                bits |= U;
            }
            if y < b {
                bits |= D;
            }
            self.add_bits(x, y, bits, Cls::Edge);
        }
    }

    pub fn seg_h(&mut self, y: usize, x0: usize, x1: usize) {
        let (a, b) = (x0.min(x1), x0.max(x1));
        for x in a..=b {
            let mut bits = 0;
            if x > a {
                bits |= L;
            }
            if x < b {
                bits |= R;
            }
            self.add_bits(x, y, bits, Cls::Edge);
        }
    }

    /// Resolves accumulated direction bits into glyphs, honouring line style.
    pub fn finalize_mask(&mut self) {
        for i in 0..self.ch.len() {
            if self.mask[i] != 0 && self.ch[i] == " " {
                let c = mask_char(self.mask[i]);
                self.ch[i] = match self.style[i] {
                    STY_DOT => dotted_char(c),
                    STY_THICK => thick_char(c),
                    _ => c,
                }
                .to_string();
            }
        }
    }

    /// Mirrors top-to-bottom for `BT`: rows reorder, within-row text does not.
    pub fn flip_vertical(&mut self) {
        for y in 0..self.h / 2 {
            let y2 = self.h - 1 - y;
            for x in 0..self.w {
                let (i, j) = (self.idx(x, y), self.idx(x, y2));
                self.ch.swap(i, j);
                self.cls.swap(i, j);
            }
        }
        for c in &mut self.ch {
            if let Some(f) = flip_glyph_v(c) {
                *c = f.to_string();
            }
        }
    }

    /// Mirrors left-to-right for `RL`; each text run is reversed back to reading order.
    pub fn flip_horizontal(&mut self) {
        for y in 0..self.h {
            for x in 0..self.w / 2 {
                let x2 = self.w - 1 - x;
                let (i, j) = (self.idx(x, y), self.idx(x2, y));
                self.ch.swap(i, j);
                self.cls.swap(i, j);
            }
        }
        for c in &mut self.ch {
            if let Some(f) = flip_glyph_h(c) {
                *c = f.to_string();
            }
        }
        for y in 0..self.h {
            let mut x = 0;
            while x < self.w {
                let cls = self.cls[self.idx(x, y)];
                if cls == Cls::Text || cls == Cls::EdgeLabel {
                    let start = self.idx(x, y);
                    while x < self.w && self.cls[self.idx(x, y)] == cls {
                        x += 1;
                    }
                    let end = self.idx(x - 1, y) + 1;
                    self.ch[start..end].reverse();
                } else {
                    x += 1;
                }
            }
        }
    }

    /// Groups each row into runs of one class, dropping wide-glyph continuations.
    /// The drawn rows; in an ASCII locale borders and edges fall back to the glyph set's ASCII marks.
    pub fn to_lines(&self) -> Art {
        if let Some(width) = self.skipped_width {
            return Art {
                styled: Vec::new(),
                width,
                warnings: Vec::new(),
            };
        }
        let set = glyphs::set();
        let ascii = set.is_ascii();
        let mut plain: Vec<String> = Vec::new();
        let mut styled = Vec::new();
        let mut width = 0;
        for y in 0..self.h {
            let mut last = 0;
            for x in (0..self.w).rev() {
                if self.ch[self.idx(x, y)] != " " {
                    last = x + 1;
                    break;
                }
            }
            width = width.max(last);
            let mut spans: Vec<Span> = Vec::new();
            let mut plain_row = String::new();
            let mut run = String::new();
            let mut run_cls = Cls::None;
            for x in 0..last {
                let i = self.idx(x, y);
                let c = &self.ch[i];
                if c == CONT {
                    continue;
                }
                let cls = self.cls[i];
                let c = match cls {
                    Cls::Border | Cls::Edge if ascii => ascii_cell(c, set).unwrap_or(c),
                    _ => c.as_str(),
                };
                plain_row.push_str(c);
                if cls != run_cls && !run.is_empty() {
                    spans.push(Span {
                        text: std::mem::take(&mut run),
                        cls: run_cls,
                    });
                }
                run_cls = cls;
                run.push_str(c);
            }
            if !run.is_empty() {
                spans.push(Span {
                    text: run,
                    cls: run_cls,
                });
            }
            styled.push(spans);
            plain.push(plain_row.trim_end_matches(' ').to_string());
        }
        let mut first = 0;
        while first < plain.len() && plain[first].is_empty() {
            first += 1;
        }
        let mut end = plain.len();
        while end > first && plain[end - 1].is_empty() {
            end -= 1;
        }
        Art {
            styled: styled[first..end].to_vec(),
            width,
            warnings: Vec::new(),
        }
    }
}

/// Paints `text` at `x, y`, one grapheme cluster per cell; a wide cluster claims a second cell marked `CONT`.
pub(super) fn draw_text(canvas: &mut Canvas, text: &str, x: usize, y: usize, cls: Cls) {
    let mut cur = x;
    for (cluster, cw) in measured(text) {
        if cw == 0 {
            continue;
        }
        canvas.set(cur, y, cluster, cls);
        for k in 1..cw {
            canvas.set(cur + k, y, CONT, cls);
        }
        cur += cw;
    }
}

/// Paints `text` at `x, y`, clearing any edge bits underneath first.
pub(super) fn draw_text_over_edges(canvas: &mut Canvas, text: &str, x: usize, y: usize, cls: Cls) {
    let mut cur = x;
    for (cluster, cw) in measured(text) {
        if cw == 0 {
            continue;
        }
        for k in 0..cw {
            if cur + k < canvas.w && y < canvas.h {
                let i = canvas.idx(cur + k, y);
                canvas.mask[i] = 0;
            }
            canvas.set(cur + k, y, if k == 0 { cluster } else { CONT }, cls);
        }
        cur += cw;
    }
}

pub(super) fn mask_char(mask: u8) -> char {
    match mask {
        0 => ' ',
        m if m == U || m == D || m == U | D => '│',
        m if m == L || m == R || m == L | R => '─',
        m if m == D | R => '┌',
        m if m == D | L => '┐',
        m if m == U | R => '└',
        m if m == U | L => '┘',
        m if m == U | D | R => '├',
        m if m == U | D | L => '┤',
        m if m == D | L | R => '┬',
        m if m == U | L | R => '┴',
        _ => '┼',
    }
}

fn dotted_char(c: char) -> char {
    match c {
        '─' => '╌',
        '│' => '╎',
        c => c,
    }
}

fn thick_char(c: char) -> char {
    match c {
        '─' => '━',
        '│' => '┃',
        '┌' => '┏',
        '┐' => '┓',
        '└' => '┗',
        '┘' => '┛',
        '├' => '┣',
        '┤' => '┫',
        '┬' => '┳',
        '┴' => '┻',
        '┼' => '╋',
        c => c,
    }
}

fn single(c: &str) -> Option<char> {
    let mut it = c.chars();
    let first = it.next()?;
    it.next().is_none().then_some(first)
}

pub(super) fn flip_glyph_v(c: &str) -> Option<char> {
    Some(match single(c)? {
        '┌' => '└',
        '└' => '┌',
        '┐' => '┘',
        '┘' => '┐',
        '┏' => '┗',
        '┗' => '┏',
        '┓' => '┛',
        '┛' => '┓',
        '╭' => '╰',
        '╰' => '╭',
        '╮' => '╯',
        '╯' => '╮',
        '┬' => '┴',
        '┴' => '┬',
        '┳' => '┻',
        '┻' => '┳',
        '▼' => '▲',
        '▲' => '▼',
        '▽' => '△',
        '△' => '▽',
        _ => return None,
    })
}

pub(super) fn flip_glyph_h(c: &str) -> Option<char> {
    Some(match single(c)? {
        '┌' => '┐',
        '┐' => '┌',
        '└' => '┘',
        '┘' => '└',
        '┏' => '┓',
        '┓' => '┏',
        '┗' => '┛',
        '┛' => '┗',
        '╭' => '╮',
        '╮' => '╭',
        '╰' => '╯',
        '╯' => '╰',
        '├' => '┤',
        '┤' => '├',
        '┣' => '┫',
        '┫' => '┣',
        '▶' => '◄',
        '◄' => '▶',
        '▷' => '◁',
        '◁' => '▷',
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    /// An ASCII locale draws diagrams in 7-bit ASCII: borders, edges and heads all fall back; labels stay.
    #[test]
    fn an_ascii_locale_draws_diagrams_in_ascii() {
        let src =
            "graph TD\n A[Start] --> B{Ok?}\n B -->|yes| C(Done)\n B -.->|no| D[Retry]\n D ==> A";
        let unicode = super::super::render(src).expect("renders");
        let ascii =
            crate::theme::glyphs::with_ascii(|| super::super::render(src)).expect("renders");
        let text = |art: &super::Art| {
            art.styled
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|span| span.text.as_str())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let drawn = text(&ascii);
        assert!(drawn.is_ascii(), "{drawn}");
        assert!(
            drawn.contains("Start") && drawn.contains("Retry"),
            "{drawn}"
        );
        assert!(!text(&unicode).is_ascii());
        assert_eq!(ascii.width, unicode.width);
    }
}
