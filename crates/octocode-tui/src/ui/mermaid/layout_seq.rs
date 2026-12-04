//! Sequence diagram layout: one column per participant with lifelines the full height and a box repeated at top and
//! bottom. Column gaps are solved from the widest thing that must fit between two columns, then items stack down the
//! canvas in source order.

use super::canvas::{Canvas, Cls, D, L, R, U, draw_text_over_edges};
use super::graph::Shape;
use super::labels::{WRAP_WIDTH, fit_label};
use super::layout::{CanvasResult, MAX_CANVAS_CELLS, Placed, draw_box, half, sat};
use super::sequence::{NoteAnchor, SeqHead, SeqItem, Sequence};
use super::width::string_width;

const PAD: usize = 1;
/// Minimum columns between adjacent lifelines.
const SEQ_GAP: usize = 5;

/// Where a note box sits, given the lifeline positions: `(x, w)`.
fn note_geometry(xs: &[usize], anchor: NoteAnchor, text_w: usize) -> (usize, usize) {
    match anchor {
        NoteAnchor::Over { from, to } => {
            let center = half(xs[from] + xs[to]);
            let w = (sat(xs[to], xs[from]) + 5).max(text_w + 2 * PAD + 2);
            (sat(center, half(w)), w)
        }
        NoteAnchor::Left { at } => {
            let w = text_w + 2 * PAD + 2;
            (sat(xs[at], 2 + w - 1), w)
        }
        NoteAnchor::Right { at } => (xs[at] + 2, text_w + 2 * PAD + 2),
    }
}

fn item_text_w(text: &Option<String>) -> usize {
    text.as_deref().map_or(0, string_width)
}

pub(super) fn layout_sequence(seq: &Sequence) -> CanvasResult {
    let n = seq.labels.len();
    let labels: Vec<String> = seq
        .labels
        .iter()
        .map(|l| fit_label(l, WRAP_WIDTH))
        .collect();
    let box_w: Vec<usize> = labels
        .iter()
        .map(|l| string_width(l).max(1) + 2 * PAD + 2)
        .collect();
    let box_h = 3;

    let mut gaps: Vec<usize> = (0..sat(n, 1))
        .map(|i| SEQ_GAP.max(box_w[i].div_ceil(2) + box_w[i + 1].div_ceil(2) + 1))
        .collect();

    // Each requirement is "columns l..r together need at least `need` cells".
    let mut reqs: Vec<(usize, usize, usize)> = Vec::new();
    for item in &seq.items {
        match item {
            SeqItem::Message { from, to, text, .. } => {
                let tw = item_text_w(text);
                if from != to {
                    reqs.push((*from.min(to), *from.max(to), (tw + 2).max(4)));
                } else if from + 1 < n {
                    reqs.push((*from, from + 1, 5 + tw + 2));
                }
            }
            SeqItem::Note { anchor, text } => {
                let tw = string_width(text);
                match *anchor {
                    NoteAnchor::Over { from, to } if from < to => reqs.push((from, to, sat(tw, 1))),
                    NoteAnchor::Over { from, .. } => {
                        let need = (tw + 4).div_ceil(2) + 2;
                        if from > 0 {
                            reqs.push((from - 1, from, need));
                        }
                        if from + 1 < n {
                            reqs.push((from, from + 1, need));
                        }
                    }
                    NoteAnchor::Left { at } if at > 0 => reqs.push((at - 1, at, tw + 7)),
                    NoteAnchor::Right { at } if at + 1 < n => reqs.push((at, at + 1, tw + 7)),
                    _ => {}
                }
            }
            SeqItem::Divider { .. } => {}
        }
    }
    // Narrowest spans first, so a wide requirement absorbs what they already gave.
    reqs.sort_by_key(|r| r.1 - r.0);
    for (l, r, need) in reqs {
        let cur: usize = gaps[l..r].iter().sum();
        if cur < need {
            gaps[r - 1] += need - cur;
        }
    }

    let mut xs = vec![0usize; n];
    xs[0] = half(box_w[0]);
    for i in 1..n {
        xs[i] = xs[i - 1] + gaps[i - 1];
    }

    let mut canvas_w = xs[n - 1] + box_w[n - 1].div_ceil(2) + 1;
    for item in &seq.items {
        match item {
            SeqItem::Message { from, to, text, .. } if from == to => {
                canvas_w = canvas_w.max(xs[*from] + 5 + item_text_w(text) + 1);
            }
            SeqItem::Note { anchor, text } => {
                let (x, w) = note_geometry(&xs, *anchor, string_width(text));
                canvas_w = canvas_w.max(x + w + 1);
            }
            SeqItem::Divider { text } => canvas_w = canvas_w.max(string_width(text) + 4),
            SeqItem::Message { .. } => {}
        }
    }

    let mut rows = Vec::with_capacity(seq.items.len());
    let mut y = box_h + 1;
    for item in &seq.items {
        rows.push(y);
        y += row_height(item);
    }
    let bottom_top = y;
    let canvas_h = bottom_top + box_h;

    if canvas_w * canvas_h > MAX_CANVAS_CELLS {
        return None;
    }

    let mut canvas = Canvas::new(canvas_w, canvas_h);

    for i in 0..n {
        for by in [0, bottom_top] {
            let p = placed_box(sat(xs[i], half(box_w[i])), by, box_w[i], box_h);
            draw_box(
                &mut canvas,
                p,
                std::slice::from_ref(&labels[i]),
                Shape::Rect,
            );
        }
    }
    for (k, item) in seq.items.iter().enumerate() {
        if let SeqItem::Note { anchor, text } = item {
            let (x, w) = note_geometry(&xs, *anchor, string_width(text));
            draw_box(
                &mut canvas,
                placed_box(x, rows[k], w, 3),
                std::slice::from_ref(text),
                Shape::Rect,
            );
        }
    }

    for &x in &xs {
        canvas.junction(x, box_h - 1, D);
        canvas.seg_v(x, box_h, sat(bottom_top, 1));
        canvas.junction(x, bottom_top, U);
    }

    for (k, item) in seq.items.iter().enumerate() {
        let r = rows[k];
        match item {
            SeqItem::Message {
                from,
                to,
                text,
                dashed,
                head,
            } => draw_message(
                &mut canvas,
                (*from, *to),
                text.as_deref(),
                *dashed,
                *head,
                &xs,
                r,
            ),
            SeqItem::Divider { text } => draw_divider(&mut canvas, text, r, canvas_w),
            SeqItem::Note { .. } => {}
        }
    }

    canvas.finalize_mask();
    Some(canvas)
}

fn row_height(item: &SeqItem) -> usize {
    match item {
        SeqItem::Note { .. } => 4,
        SeqItem::Divider { .. } => 2,
        SeqItem::Message { from, to, text, .. } => {
            if from == to {
                4
            } else if text.is_some() {
                3
            } else {
                2
            }
        }
    }
}

/// Geometry for a box drawn by position and size; ranks are irrelevant here.
fn placed_box(x: usize, y: usize, w: usize, h: usize) -> Placed {
    Placed {
        x,
        y,
        w,
        h,
        cx: x + half(w),
        cy: y + 1,
        rank: 0,
    }
}

fn draw_message(
    canvas: &mut Canvas,
    (from, to): (usize, usize),
    text: Option<&str>,
    dashed: bool,
    head: SeqHead,
    xs: &[usize],
    r: usize,
) {
    let line_ch = if dashed { "╌" } else { "─" };

    if from == to {
        // A stub that leaves the lifeline and returns two rows down.
        let x = xs[from];
        canvas.junction(x, r, R);
        canvas.set(x + 1, r, line_ch, Cls::Edge);
        canvas.set(x + 2, r, line_ch, Cls::Edge);
        canvas.set(x + 3, r, "╮", Cls::Edge);
        canvas.set(x + 3, r + 1, "│", Cls::Edge);
        canvas.set(
            x + 1,
            r + 2,
            if head == SeqHead::Cross { "×" } else { "◄" },
            Cls::Edge,
        );
        canvas.set(x + 2, r + 2, line_ch, Cls::Edge);
        canvas.set(x + 3, r + 2, "╯", Cls::Edge);
        if let Some(t) = text {
            draw_text_over_edges(canvas, t, x + 5, r + 1, Cls::Text);
        }
        return;
    }

    let (x0, x1) = (xs[from], xs[to]);
    let rightward = x1 > x0;
    // A labelled message writes its text on `r` and draws the arrow below it.
    let arrow_row = if text.is_some() { r + 1 } else { r };
    let (lo, hi) = (x0.min(x1), x0.max(x1));

    canvas.junction(x0, arrow_row, if rightward { R } else { L });
    for x in lo + 1..hi {
        canvas.set(x, arrow_row, line_ch, Cls::Edge);
    }
    let head_ch = if head == SeqHead::Cross {
        "×"
    } else if rightward {
        "▶"
    } else {
        "◄"
    };
    canvas.set(
        if rightward { x1 - 1 } else { x1 + 1 },
        arrow_row,
        head_ch,
        Cls::Edge,
    );

    if let Some(text) = text {
        let span = sat(hi - lo, 1);
        let t = fit_label(text, span.max(1));
        draw_text_over_edges(
            canvas,
            &t,
            lo + 1 + half(sat(span, string_width(&t))),
            r,
            Cls::Text,
        );
    }
}

/// A full-width rule labelling a `loop` / `alt` / `opt` block boundary.
fn draw_divider(canvas: &mut Canvas, text: &str, r: usize, canvas_w: usize) {
    for x in 0..canvas_w {
        canvas.set(x, r, "─", Cls::Edge);
    }
    draw_text_over_edges(
        canvas,
        &format!(" {} ", fit_label(text, sat(canvas_w, 4))),
        2,
        r,
        Cls::EdgeLabel,
    );
}
