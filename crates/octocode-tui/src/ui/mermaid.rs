//! Mermaid diagrams as Unicode box-drawing art: flowchart (`graph`/`flowchart`, with `subgraph`), `stateDiagram`,
//! `sequenceDiagram`, `classDiagram` and `erDiagram`. Ported from the `grok-mermaid` renderer so both draw the same rows.
//!
//! `render` lays a diagram out at the size it needs and reports `Art::width`; the caller decides what to do when that
//! exceeds the space (the transcript draws the source as a code fence). `None` means there is nothing to draw: blank
//! input, a syntax error, a diagram type not drawn, or one too large to lay out.

mod canvas;
mod graph;
mod labels;
mod layout;
mod layout_seq;
#[cfg(test)]
mod markdown_tests;
mod parse;
mod sequence;
#[cfg(test)]
mod tests;
mod width;

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use canvas::last_allocated_bytes;
pub(crate) use canvas::{Art, Cls, with_max_width};

use self::canvas::Canvas;
use self::labels::strip_controls;
use self::parse::DiagramKind;

/// Renders a Mermaid source block, or `None` when there is no art to show. What the flowchart grammar had to drop is
/// listed in `Art::warnings`.
pub(crate) fn render(src: &str) -> Option<Art> {
    let src = strip_controls(src);
    if src.trim().is_empty() {
        return None;
    }
    let (canvas, warnings) = attempt(&src)?;
    let mut art = canvas.to_lines();
    art.warnings = warnings;
    Some(art)
}

/// Draws `src`, retrying once without its last line if the grammar rejects it: the strict grammars fail a whole
/// diagram on one unreadable statement. The drop is always reported in the warnings.
fn attempt(src: &str) -> Option<(Canvas, Vec<String>)> {
    if let Some(drawn) = draw(src) {
        return Some(drawn);
    }
    let body = src.trim_end();
    let cut = body.rfind('\n')?;
    let (canvas, mut warnings) = draw(&body[..cut])?;
    let dropped = body[cut + 1..].trim();
    warnings.push(format!("dropped, unreadable final line: \"{dropped}\""));
    Some((canvas, warnings))
}

/// Dispatches on the declared diagram type.
fn draw(src: &str) -> Option<(Canvas, Vec<String>)> {
    let plain = |canvas: Option<Canvas>| canvas.map(|c| (c, Vec::new()));
    match parse::diagram_kind(src)? {
        DiagramKind::Flowchart => {
            let graph = parse::parse_graph(src)?;
            let canvas = if graph.groups.is_empty() {
                layout::layout_flowchart(&graph)
            } else {
                layout::layout_grouped(&graph)
            }?;
            Some((canvas, graph.warnings))
        }
        DiagramKind::State => plain(layout::layout_flowchart(&parse::parse_state(src)?)),
        DiagramKind::Class => {
            let cls = parse::parse_class(src)?;
            plain(layout::layout_class(&cls.graph, &cls.infos))
        }
        DiagramKind::Er => {
            let er = parse::parse_er(src)?;
            plain(layout::layout_class(&er.graph, &er.infos))
        }
        DiagramKind::Sequence => plain(layout_seq::layout_sequence(&parse::parse_sequence(src)?)),
    }
}
