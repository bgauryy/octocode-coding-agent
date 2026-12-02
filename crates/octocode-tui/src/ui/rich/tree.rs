//! `RichBlock::Tree`: a static tree (subagent and team rosters, nested lists) and `TreeView`, the interactive form
//! for modals built on `tui-tree-widget` (open/close, selection, click). `/tree` stays custom.
//!
//! Nodes carry an optional state (drawn as the `LIGHT_GLYPH` light in the state's
//! colour) and an optional tone; labels wrap with the guides continued on the following rows, the detail follows
//! the label dim; a `collapsed` node hides its children in the static form. `TreeView::render_in` registers the
//! interactive body (`Target::LayerBody`, click and wheel) and `TreeView::pointer` applies what the layer routes.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use serde::Deserialize;

use crate::protocol::{Tone, UiState};
use crate::text::wrap::wrap_text;
use crate::text::{str_width, truncate_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::Ctx;

use super::gauge::tone_token;

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct TreeNode {
    pub label: String,
    pub detail: Option<String>,
    pub state: Option<UiState>,
    pub tone: Option<Tone>,
    /// Hides the children (static form; the interactive form starts closed).
    pub collapsed: bool,
    pub children: Vec<Self>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct TreeBlock {
    pub text: String,
    pub nodes: Vec<TreeNode>,
}

/// The colour of a state light (the tool card's state colours).
pub fn state_token(state: &UiState) -> Token {
    match state {
        UiState::Running | UiState::Pending => Token::Accent,
        UiState::Waiting => Token::Warning,
        UiState::Done => Token::Success,
        UiState::Failed => Token::Error,
        UiState::Stopped | UiState::Other(_) => Token::Muted,
    }
}

/// One visible node with its guides: `first` before its first row, `rest` before wrapped rows, `child` is the
/// prefix its children continue.
struct Row<'a> {
    first: String,
    rest: String,
    node: &'a TreeNode,
}

fn flatten<'a>(nodes: &'a [TreeNode], prefix: &str, root: bool, out: &mut Vec<Row<'a>>) {
    for (index, node) in nodes.iter().enumerate() {
        let last = index + 1 == nodes.len();
        let (first, rest, child) = if root {
            (String::new(), String::new(), String::new())
        } else {
            (
                format!("{prefix}{}", if last { "└─ " } else { "├─ " }),
                format!("{prefix}{}", if last { "   " } else { "│  " }),
                format!("{prefix}{}", if last { "   " } else { "│  " }),
            )
        };
        out.push(Row { first, rest, node });
        if !node.collapsed {
            flatten(&node.children, &child, false, out);
        }
    }
}

fn light(node: &TreeNode, ctx: &Ctx<'_>) -> Option<Span<'static>> {
    node.state.as_ref().map(|state| {
        Span::styled(
            format!("{} ", glyphs::light(state)),
            ctx.theme.style(state_token(state)),
        )
    })
}

fn label_style(node: &TreeNode, ctx: &Ctx<'_>) -> ratatui::style::Style {
    match &node.tone {
        Some(tone) => ctx.theme.style(tone_token(Some(tone))),
        None => ctx.theme.style(Token::Text),
    }
}

/// Cells the state light takes (glyph and a space), 0 without a state.
fn light_width(node: &TreeNode) -> usize {
    node.state
        .as_ref()
        .map_or(0, |state| str_width(glyphs::light(state)) + 1)
}

/// The wrapped label lines of a row at `width` (at least one).
fn label_lines(row: &Row<'_>, width: u16) -> Vec<String> {
    let used = str_width(&row.first) + light_width(row.node);
    let wrapped = wrap_text(
        &row.node.label,
        usize::from(width).saturating_sub(used).max(4),
    );
    if wrapped.is_empty() {
        vec![String::new()]
    } else {
        wrapped
    }
}

impl TreeBlock {
    fn rows(&self) -> Vec<Row<'_>> {
        let mut out = Vec::new();
        flatten(&self.nodes, "", true, &mut out);
        out
    }

    /// The lines of the tree at `width`.
    pub fn lines(&self, ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
        let mut lines = Vec::new();
        for row in self.rows() {
            let node = row.node;
            let light = light(node, ctx);
            let light_width = light_width(node);
            let wrapped = label_lines(&row, width);
            let last_index = wrapped.len() - 1;
            for (index, text) in wrapped.into_iter().enumerate() {
                let mut spans = vec![Span::styled(
                    if index == 0 {
                        row.first.clone()
                    } else {
                        row.rest.clone()
                    },
                    ctx.theme.style(Token::Dim),
                )];
                if index == 0 {
                    spans.extend(light.clone());
                } else if light_width > 0 {
                    spans.push(Span::raw(" ".repeat(light_width)));
                }
                spans.push(Span::styled(text, label_style(node, ctx)));
                if index == last_index
                    && let Some(detail) = &node.detail
                {
                    spans.push(Span::styled(
                        format!(" · {detail}"),
                        ctx.theme.style(Token::Muted),
                    ));
                }
                lines.push(truncate_line(&Line::from(spans), usize::from(width)));
            }
        }
        lines
    }

    pub fn desired_height(&self, width: u16) -> u16 {
        let rows: usize = self
            .rows()
            .iter()
            .map(|row| label_lines(row, width).len())
            .sum();
        u16::try_from(rows).unwrap_or(u16::MAX)
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 {
            return;
        }
        for (row, line) in self
            .lines(ctx, area.width)
            .into_iter()
            .enumerate()
            .take(usize::from(area.height))
        {
            let y = area.y + u16::try_from(row).unwrap_or(0);
            buf.set_line(area.x, y, &line, area.width);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use std::time::Instant;

    fn node(label: &str, children: Vec<TreeNode>) -> TreeNode {
        TreeNode {
            label: label.to_string(),
            children,
            ..TreeNode::default()
        }
    }

    fn text(lines: &[Line<'_>]) -> Vec<String> {
        lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect()
    }

    fn sample() -> TreeBlock {
        TreeBlock {
            text: "team".to_string(),
            nodes: vec![TreeNode {
                label: "lead".to_string(),
                detail: Some("38s".to_string()),
                state: Some(UiState::Running),
                children: vec![
                    TreeNode {
                        state: Some(UiState::Done),
                        ..node("scout", vec![node("leaf", vec![])])
                    },
                    TreeNode {
                        state: Some(UiState::Failed),
                        tone: Some(Tone::Error),
                        ..node("builder", vec![])
                    },
                ],
                ..TreeNode::default()
            }],
        }
    }

    #[test]
    fn draws_guides_lights_and_details() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let lines = sample().lines(&ctx, 40);
        assert_eq!(
            text(&lines),
            vec!["⏺ lead · 38s", "├─ ◉ scout", "│  └─ leaf", "└─ ⊗ builder",]
        );
        // The light carries the state colour.
        assert_eq!(lines[3].spans[1].style.fg, Some(theme.fg(Token::Error)));
    }

    #[test]
    fn wrapped_labels_keep_the_guides() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = TreeBlock {
            text: String::new(),
            nodes: vec![node(
                "root",
                vec![
                    node("a long label that must wrap onto rows", vec![]),
                    node("tail", vec![]),
                ],
            )],
        };
        let lines = text(&block.lines(&ctx, 16));
        assert!(lines.len() > 3, "{lines:?}");
        assert!(lines[2].starts_with("│  "), "{lines:?}");
        assert!(lines.iter().all(|line| str_width(line) <= 16), "{lines:?}");
        assert_eq!(
            block.desired_height(16),
            u16::try_from(lines.len()).unwrap_or(0)
        );
    }

    #[test]
    fn collapsed_nodes_hide_children() {
        let block = TreeBlock {
            text: String::new(),
            nodes: vec![TreeNode {
                collapsed: true,
                ..node("root", vec![node("hidden", vec![])])
            }],
        };
        assert_eq!(block.desired_height(30), 1);
    }

    #[test]
    fn wide_characters_stay_within_the_width() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = TreeBlock {
            text: String::new(),
            nodes: vec![node("根", vec![node("日本語のラベル🙂", vec![])])],
        };
        for line in text(&block.lines(&ctx, 10)) {
            assert!(str_width(&line) <= 10, "{line:?}");
        }
    }
}
