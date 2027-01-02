//! `RichBlock::Canvas`: points, lines, rectangles, circles and text labels on ratatui's `Canvas`.
//!
//! Shapes take an optional tone (theme token, default accent); each shape paints on its
//! own layer so later shapes overdraw earlier ones; labels print through the canvas context. Braille is the
//! default marker; `marker` may ask for `dot`, `block` or `halfblock`.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::symbols::Marker;
use ratatui::text::Span;
use ratatui::widgets::Widget;
use ratatui::widgets::canvas::{Canvas, Circle, Line as CanvasLine, Points, Rectangle};
use serde::Deserialize;

use crate::protocol::Tone;
use crate::protocol::display::rich::Shape;
use crate::text::truncate;
use crate::theme::Token;
use crate::ui::component::Ctx;

use super::draw_summary;
use crate::ui::design::tone_token;

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default)]
pub struct CanvasBlock {
    pub text: String,
    pub x: [f64; 2],
    pub y: [f64; 2],
    pub shapes: Vec<Shape>,
    /// `braille` (default), `dot`, `block` or `halfblock`.
    pub marker: Option<String>,
}

impl Default for CanvasBlock {
    fn default() -> Self {
        Self {
            text: String::new(),
            x: [0.0, 1.0],
            y: [0.0, 1.0],
            shapes: Vec::new(),
            marker: None,
        }
    }
}

/// Bounds ratatui can draw: finite and increasing.
fn sane(bounds: [f64; 2]) -> [f64; 2] {
    if bounds[0].is_finite() && bounds[1].is_finite() && bounds[1] > bounds[0] {
        bounds
    } else {
        [0.0, 1.0]
    }
}

impl CanvasBlock {
    pub fn height_for(width: u16) -> u16 {
        (width / 3).clamp(6, 16)
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        // Too small to read as a picture: the block's text says more than a few cramped cells (as a chart does).
        if (area.width < 12 || area.height < 4) && !self.text.trim().is_empty() {
            draw_summary(ctx, &self.text, area, buf);
            return;
        }
        let color = |tone: &Option<Tone>| {
            ctx.theme.fg(tone
                .as_ref()
                .map_or(Token::Accent, |tone| tone_token(Some(tone), Token::Accent)))
        };
        let marker = match self.marker.as_deref() {
            Some("dot") => Marker::Dot,
            Some("block") => Marker::Block,
            Some("halfblock") => Marker::HalfBlock,
            _ => Marker::Braille,
        };
        let canvas = Canvas::default()
            .marker(marker)
            .x_bounds(sane(self.x))
            .y_bounds(sane(self.y))
            .paint(|painter| {
                for shape in &self.shapes {
                    match shape {
                        Shape::Points { points, tone } => painter.draw(&Points {
                            coords: points,
                            color: color(tone),
                        }),
                        Shape::Line {
                            x1,
                            y1,
                            x2,
                            y2,
                            tone,
                        } => painter.draw(&CanvasLine {
                            x1: *x1,
                            y1: *y1,
                            x2: *x2,
                            y2: *y2,
                            color: color(tone),
                        }),
                        Shape::Rectangle {
                            x,
                            y,
                            width,
                            height,
                            tone,
                        } => painter.draw(&Rectangle {
                            x: *x,
                            y: *y,
                            width: *width,
                            height: *height,
                            color: color(tone),
                        }),
                        Shape::Circle { x, y, radius, tone } => painter.draw(&Circle {
                            x: *x,
                            y: *y,
                            radius: *radius,
                            color: color(tone),
                        }),
                        Shape::Text { x, y, text, tone } => {
                            let label = truncate(text, usize::from(area.width));
                            painter.print(
                                *x,
                                *y,
                                Span::styled(
                                    label.into_owned(),
                                    ctx.theme.style(tone.as_ref().map_or(Token::Text, |tone| {
                                        tone_token(Some(tone), Token::Accent)
                                    })),
                                ),
                            );
                        }
                    }
                    painter.layer();
                }
            });
        Widget::render(canvas, area, buf);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use std::time::Instant;

    fn draw(block: &CanvasBlock, width: u16, height: u16) -> String {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        block.render(&ctx, area, &mut buf);
        (0..height)
            .map(|y| {
                (0..width)
                    .map(|x| buf[(x, y)].symbol().to_string())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn decodes_shapes_with_optional_tones() {
        let block: Result<CanvasBlock, _> = serde_json::from_value(serde_json::json!({
            "x": [0, 10], "y": [0, 10],
            "shapes": [
                { "shape": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 10, "tone": "error" },
                { "shape": "text", "x": 1, "y": 9, "text": "label" },
            ]
        }));
        assert!(matches!(block.as_ref().map(|b| b.shapes.len()), Ok(2)));
    }

    #[test]
    fn a_canvas_too_small_to_read_shows_its_text() {
        let block = CanvasBlock {
            text: "hub and spokes".to_string(),
            shapes: vec![Shape::Line {
                x1: 0.0,
                y1: 0.0,
                x2: 1.0,
                y2: 1.0,
                tone: None,
            }],
            ..CanvasBlock::default()
        };
        assert_eq!(draw(&block, 11, 6).lines().next(), Some("hub and sp…"));
        assert!(draw(&block, 20, 3).starts_with("hub and spokes"));
        assert!(!draw(&block, 12, 6).contains("hub"));
    }

    #[test]
    fn draws_braille_shapes_and_text_labels() {
        let block = CanvasBlock {
            x: [0.0, 10.0],
            y: [0.0, 10.0],
            shapes: vec![
                Shape::Rectangle {
                    x: 1.0,
                    y: 1.0,
                    width: 8.0,
                    height: 8.0,
                    tone: None,
                },
                Shape::Text {
                    x: 2.0,
                    y: 5.0,
                    text: "hub".to_string(),
                    tone: Some(Tone::Success),
                },
            ],
            ..CanvasBlock::default()
        };
        let text = draw(&block, 24, 8);
        assert!(
            text.chars()
                .any(|ch| ('\u{2801}'..='\u{28ff}').contains(&ch)),
            "{text}"
        );
        assert!(text.contains("hub"), "{text}");
    }

    #[test]
    fn wide_labels_are_cut_to_the_width() {
        let block = CanvasBlock {
            shapes: vec![
                Shape::Text {
                    x: 0.0,
                    y: 0.5,
                    text: "日本語のラベル🙂".to_string(),
                    tone: None,
                },
                Shape::Points {
                    points: vec![(0.9, 0.9)],
                    tone: Some(Tone::Warning),
                },
            ],
            ..CanvasBlock::default()
        };
        for width in [4u16, 12, 40] {
            let text = draw(&block, width, 6);
            assert!(text.contains('日'), "{width}: {text}");
            // A Braille dot for the point, except where the area is too small to hold it apart from the label.
            if width >= 12 {
                assert!(
                    text.chars()
                        .any(|ch| ('\u{2801}'..='\u{28ff}').contains(&ch)),
                    "{width}: {text}"
                );
            }
        }
    }

    #[test]
    fn bad_bounds_and_tiny_areas_are_safe() {
        let block = CanvasBlock {
            x: [5.0, 5.0],
            y: [f64::NAN, 1.0],
            shapes: vec![Shape::Circle {
                x: 0.5,
                y: 0.5,
                radius: 0.3,
                tone: None,
            }],
            ..CanvasBlock::default()
        };
        let _ = draw(&block, 10, 4);
        let _ = draw(&block, 1, 1);
        assert_eq!(CanvasBlock::height_for(9), 6);
        assert_eq!(CanvasBlock::height_for(300), 16);
    }
}
