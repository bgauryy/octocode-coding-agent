//! `RichBlock::Chart` (line, scatter), `RichBlock::BarChart` and `RichBlock::Sparkline` on ratatui's built-in
//! widgets.
//!
//! Charts use Braille markers (the block's `marker` can ask for `dot`, `block`, `bar` or
//! `halfblock` on terminals without Braille), series tones from theme tokens, axis titles and bounds, and a legend
//! when there is more than one named series. Heights: `clamp(width / 3, 8, 16)` for charts, one row per bar for
//! horizontal bar charts, 1-3 rows for sparklines. Sparklines show the latest samples that fit and draw an absent
//! sample (`None`) as a dim dot.

use ratatui::buffer::Buffer;
use ratatui::layout::{Constraint, Direction, Rect};
use ratatui::style::Style;
use ratatui::symbols::Marker;
use ratatui::text::Span;
use ratatui::widgets::{
    Axis, Bar, BarChart, BarGroup, Chart, Dataset, GraphType, LegendPosition, RenderDirection,
    Sparkline, Widget,
};
use serde::Deserialize;

use crate::protocol::Tone;
use crate::text::{str_width, truncate};
use crate::theme::Token;
use crate::ui::component::Ctx;

use crate::ui::design::tone_token;

/// The series palette (theme tokens only), cycled when a series names no tone.
const PALETTE: [Token; 5] = [
    Token::Accent,
    Token::Success,
    Token::Warning,
    Token::MdLink,
    Token::Error,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    #[default]
    Line,
    Scatter,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct Series {
    pub name: String,
    pub points: Vec<(f64, f64)>,
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct AxisSpec {
    pub title: Option<String>,
    pub bounds: Option<[f64; 2]>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct ChartBlock {
    pub text: String,
    pub kind: ChartKind,
    pub series: Vec<Series>,
    pub x: AxisSpec,
    pub y: AxisSpec,
    /// `braille` (default), `dot`, `block`, `bar` or `halfblock`.
    pub marker: Option<String>,
}

fn marker(name: Option<&str>) -> Marker {
    match name {
        Some("dot") => Marker::Dot,
        Some("block") => Marker::Block,
        Some("bar") => Marker::Bar,
        Some("halfblock") => Marker::HalfBlock,
        _ => Marker::Braille,
    }
}

fn bounds(
    points: &[Vec<(f64, f64)>],
    pick: impl Fn(&(f64, f64)) -> f64,
    spec: &AxisSpec,
) -> [f64; 2] {
    if let Some([low, high]) = spec.bounds
        && low.is_finite()
        && high.is_finite()
        && high > low
    {
        return [low, high];
    }
    let (min, max) = points
        .iter()
        .flatten()
        .map(pick)
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(min, max), value| {
            (min.min(value), max.max(value))
        });
    if !min.is_finite() || !max.is_finite() {
        [0.0, 1.0]
    } else if max > min {
        [min, max]
    } else {
        [min - 1.0, max + 1.0]
    }
}

/// A compact axis label: `0`, `12.5`, `1.2k`, `3M`, `4.0e15` (never wider than a few cells, so the plot keeps
/// its room).
pub fn axis_label(value: f64) -> String {
    let magnitude = value.abs();
    if !value.is_finite() {
        return "?".to_string();
    }
    if magnitude >= 1e12 || (magnitude > 0.0 && magnitude < 0.005) {
        return format!("{value:.1e}");
    }
    let (scaled, suffix) = if magnitude >= 1e9 {
        (value / 1e9, "B")
    } else if magnitude >= 1e6 {
        (value / 1e6, "M")
    } else if magnitude >= 1e4 {
        (value / 1e3, "k")
    } else {
        (value, "")
    };
    let text = if scaled.fract().abs() < 0.005 || scaled.abs() >= 100.0 {
        format!("{scaled:.0}")
    } else if scaled.abs() >= 10.0 {
        format!("{scaled:.1}")
    } else {
        format!("{scaled:.2}")
    };
    let text = if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        text
    };
    format!("{text}{suffix}")
}

/// One dim line standing in for a block too small to draw (the plain `text`).
fn draw_summary(ctx: &Ctx<'_>, text: &str, area: Rect, buf: &mut Buffer) {
    let first = text.lines().next().unwrap_or_default();
    buf.set_stringn(
        area.x,
        area.y,
        truncate(first, usize::from(area.width)).as_ref(),
        usize::from(area.width),
        ctx.theme.style(Token::Muted),
    );
}

impl ChartBlock {
    /// `clamp(width / 3, 8, 16)`.
    pub fn height_for(width: u16) -> u16 {
        (width / 3).clamp(8, 16)
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        if area.width < 12 || area.height < 4 {
            draw_summary(ctx, &self.text, area, buf);
            return;
        }
        let data: Vec<Vec<(f64, f64)>> = self
            .series
            .iter()
            .map(|series| {
                series
                    .points
                    .iter()
                    .copied()
                    .filter(|(x, y)| x.is_finite() && y.is_finite())
                    .collect()
            })
            .collect();
        let graph = match self.kind {
            ChartKind::Scatter => GraphType::Scatter,
            ChartKind::Line => GraphType::Line,
        };
        let marker = marker(self.marker.as_deref());
        let datasets: Vec<Dataset<'_>> = self
            .series
            .iter()
            .zip(&data)
            .enumerate()
            .map(|(index, (series, points))| {
                let token = series
                    .tone
                    .as_ref()
                    .map_or(PALETTE[index % PALETTE.len()], |tone| {
                        tone_token(Some(tone), Token::Accent)
                    });
                let mut dataset = Dataset::default()
                    .marker(marker)
                    .graph_type(graph)
                    .style(ctx.theme.style(token))
                    .data(points);
                if !series.name.is_empty() {
                    dataset = dataset.name(series.name.clone());
                }
                dataset
            })
            .collect();
        let x_bounds = bounds(&data, |point| point.0, &self.x);
        let y_bounds = bounds(&data, |point| point.1, &self.y);
        let labels = |bounds: [f64; 2], count: usize| -> Vec<Span<'static>> {
            (0..count)
                .map(|index| {
                    let value =
                        bounds[0] + (bounds[1] - bounds[0]) * index as f64 / (count - 1) as f64;
                    Span::styled(axis_label(value), ctx.theme.style(Token::Muted))
                })
                .collect()
        };
        let named = self
            .series
            .iter()
            .filter(|series| !series.name.is_empty())
            .count();
        let axis = |title: &Option<String>, bounds: [f64; 2], count: usize| {
            let mut axis = Axis::default()
                .bounds(bounds)
                .labels(labels(bounds, count))
                .style(ctx.theme.style(Token::Dim));
            if let Some(title) = title {
                axis = axis.title(Span::styled(title.clone(), ctx.theme.style(Token::Muted)));
            }
            axis
        };
        let x_labels = if area.width >= 40 { 3 } else { 2 };
        let y_labels = if area.height >= 10 { 3 } else { 2 };
        let chart = Chart::new(datasets)
            .style(ctx.theme.style(Token::Text))
            .x_axis(axis(&self.x.title, x_bounds, x_labels))
            .y_axis(axis(&self.y.title, y_bounds, y_labels))
            .legend_position((named > 1).then_some(LegendPosition::TopRight))
            .hidden_legend_constraints((Constraint::Ratio(1, 2), Constraint::Ratio(1, 2)));
        Widget::render(chart, area, buf);
    }
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct BarData {
    pub label: String,
    pub value: u64,
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct BarGroupData {
    pub label: Option<String>,
    pub bars: Vec<BarData>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct BarChartBlock {
    pub text: String,
    pub horizontal: bool,
    pub groups: Vec<BarGroupData>,
}

/// Eighth-block glyphs for the partial last cell of a horizontal bar.
const EIGHTHS: [&str; 7] = ["▏", "▎", "▍", "▌", "▋", "▊", "▉"];

impl BarChartBlock {
    fn bar_count(&self) -> usize {
        self.groups.iter().map(|group| group.bars.len()).sum()
    }

    fn labelled_groups(&self) -> usize {
        self.groups
            .iter()
            .filter(|group| group.label.is_some())
            .count()
    }

    /// Horizontal: one row per bar plus a row per group label. Vertical: a fixed plot height.
    pub fn desired_height(&self, _width: u16) -> u16 {
        if self.bar_count() == 0 {
            return 0;
        }
        if self.horizontal {
            u16::try_from(self.bar_count() + self.labelled_groups()).unwrap_or(u16::MAX)
        } else {
            8
        }
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 || self.bar_count() == 0 {
            return;
        }
        if self.horizontal {
            self.render_horizontal(ctx, area, buf);
        } else {
            self.render_vertical(ctx, area, buf);
        }
    }

    fn render_horizontal(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        let max = self
            .groups
            .iter()
            .flat_map(|group| group.bars.iter())
            .map(|bar| bar.value)
            .max()
            .unwrap_or(0)
            .max(1);
        let label_width = self
            .groups
            .iter()
            .flat_map(|group| group.bars.iter())
            .map(|bar| str_width(&bar.label))
            .max()
            .unwrap_or(0)
            .min(usize::from(area.width) / 3);
        let value_width = self
            .groups
            .iter()
            .flat_map(|group| group.bars.iter())
            .map(|bar| bar.value.to_string().len())
            .max()
            .unwrap_or(1);
        let bar_cells = usize::from(area.width)
            .saturating_sub(label_width + usize::from(label_width > 0) + value_width + 1);
        let mut y = area.y;
        for group in &self.groups {
            if let Some(label) = &group.label {
                if y >= area.bottom() {
                    return;
                }
                buf.set_stringn(
                    area.x,
                    y,
                    truncate(label, usize::from(area.width)).as_ref(),
                    usize::from(area.width),
                    ctx.theme.bold(Token::Muted),
                );
                y += 1;
            }
            for bar in &group.bars {
                if y >= area.bottom() {
                    return;
                }
                let style = ctx.theme.style(
                    bar.tone
                        .as_ref()
                        .map_or(Token::Accent, |tone| tone_token(Some(tone), Token::Accent)),
                );
                let mut x = area.x;
                if label_width > 0 {
                    let label = truncate(&bar.label, label_width);
                    buf.set_stringn(
                        x,
                        y,
                        label.as_ref(),
                        label_width,
                        ctx.theme.style(Token::Muted),
                    );
                    x += u16::try_from(label_width + 1).unwrap_or(0);
                }
                if bar_cells > 0 {
                    let eighths = if bar.value == 0 {
                        0
                    } else {
                        let scaled = bar.value as f64 / max as f64 * (bar_cells * 8) as f64;
                        (scaled.round() as usize).clamp(1, bar_cells * 8)
                    };
                    let full = eighths / 8;
                    let mut text = "█".repeat(full);
                    if eighths % 8 > 0 {
                        text.push_str(EIGHTHS[eighths % 8 - 1]);
                    }
                    buf.set_stringn(x, y, &text, bar_cells, style);
                    x += u16::try_from(bar_cells + 1).unwrap_or(0);
                }
                if x < area.right() {
                    buf.set_stringn(
                        x,
                        y,
                        bar.value.to_string(),
                        usize::from(area.right() - x),
                        ctx.theme.style(Token::Text),
                    );
                }
                y += 1;
            }
        }
    }

    fn render_vertical(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        let bars = self.bar_count();
        let gaps = bars.saturating_sub(1) + self.groups.len().saturating_sub(1);
        let bar_width = (usize::from(area.width).saturating_sub(gaps) / bars.max(1)).clamp(1, 6);
        let mut chart = BarChart::default()
            .direction(Direction::Vertical)
            .bar_width(u16::try_from(bar_width).unwrap_or(1))
            .bar_gap(1)
            .group_gap(1)
            .bar_style(ctx.theme.style(Token::Accent))
            .label_style(ctx.theme.style(Token::Muted))
            .value_style(Style::default());
        for group in &self.groups {
            let bars: Vec<Bar<'_>> = group
                .bars
                .iter()
                .map(|bar| {
                    let token = bar
                        .tone
                        .as_ref()
                        .map_or(Token::Accent, |tone| tone_token(Some(tone), Token::Accent));
                    Bar::default()
                        .label(truncate(&bar.label, bar_width.max(3)).into_owned())
                        .value(bar.value)
                        .style(ctx.theme.style(token))
                        .value_style(ctx.theme.style(Token::Text))
                })
                .collect();
            let mut data = BarGroup::default().bars(&bars);
            if let Some(label) = &group.label {
                data = data.label(label.clone());
            }
            chart = chart.data(data);
        }
        Widget::render(chart, area, buf);
    }
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct SparklineBlock {
    pub text: String,
    /// `None` is an absent sample (a turn with no stream).
    pub values: Vec<Option<u64>>,
    pub max: Option<u64>,
    pub tone: Option<Tone>,
}

impl SparklineBlock {
    /// 1 row; 2 from 30 columns and 3 from 60 when there are at least three samples.
    pub fn desired_height(&self, width: u16) -> u16 {
        if self.values.len() < 3 {
            1
        } else {
            (width / 30 + 1).clamp(1, 3)
        }
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        // The latest samples that fit.
        let shown = usize::from(area.width);
        let start = self.values.len().saturating_sub(shown);
        let token = self
            .tone
            .as_ref()
            .map_or(Token::Accent, |tone| tone_token(Some(tone), Token::Accent));
        let mut sparkline = Sparkline::default()
            .data(self.values[start..].iter().copied())
            .direction(RenderDirection::LeftToRight)
            .style(ctx.theme.style(token))
            .absent_value_style(ctx.theme.style(Token::Dim))
            .absent_value_symbol("·");
        if let Some(max) = self.max {
            sparkline = sparkline.max(max.max(1));
        }
        Widget::render(sparkline, area, buf);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use std::time::Instant;

    fn rows(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                (0..buf.area.width)
                    .map(|x| buf[(x, y)].symbol().to_string())
                    .collect::<String>()
                    .trim_end()
                    .to_string()
            })
            .collect()
    }

    fn with_ctx<R>(run: impl FnOnce(&Ctx<'_>) -> R) -> R {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        run(&ctx)
    }

    fn series(name: &str, points: &[(f64, f64)]) -> Series {
        Series {
            name: name.to_string(),
            points: points.to_vec(),
            tone: None,
        }
    }

    #[test]
    fn chart_height_rule() {
        assert_eq!(ChartBlock::height_for(10), 8);
        assert_eq!(ChartBlock::height_for(36), 12);
        assert_eq!(ChartBlock::height_for(200), 16);
    }

    #[test]
    fn axis_labels_are_compact() {
        assert_eq!(axis_label(0.0), "0");
        assert_eq!(axis_label(12.5), "12.5");
        assert_eq!(axis_label(0.123), "0.12");
        assert_eq!(axis_label(12_500.0), "12.5k");
        assert_eq!(axis_label(3_000_000.0), "3M");
        assert_eq!(axis_label(-4.0), "-4");
        assert_eq!(axis_label(4e300), "4.0e300");
        assert_eq!(axis_label(0.0001), "1.0e-4");
        assert_eq!(axis_label(f64::NAN), "?");
    }

    #[test]
    fn extreme_ranges_and_wide_names_draw_inside_the_area() {
        with_ctx(|ctx| {
            for (points, bounds) in [
                (vec![(0.0, 0.0), (1.0, 4e300)], None),
                (vec![(-1.7e308, -1.7e308), (1.7e308, 1.7e308)], None),
                (vec![(1e308, 1.0), (1e308, 1.0)], None),
                (vec![(0.0, 0.0), (1.0, 1.0)], Some([f64::NAN, 1.0])),
            ] {
                for width in [12u16, 13, 20, 41, 120] {
                    let block = ChartBlock {
                        series: vec![series("日本語のシリーズ🙂", &points), series("b", &points)],
                        y: AxisSpec {
                            title: Some("トークン".to_string()),
                            bounds,
                        },
                        ..ChartBlock::default()
                    };
                    let height = ChartBlock::height_for(width);
                    let area = Rect::new(0, 0, width, height);
                    let mut buf = Buffer::empty(area);
                    block.render(ctx, area, &mut buf);
                    let text = rows(&buf).join("\n");
                    // The axes are drawn (`│` and `─` from ratatui's chart); nothing spills past the area.
                    assert!(text.contains('│') && text.contains('─'), "{width}: {text}");
                }
            }
        });
    }

    #[test]
    fn line_chart_draws_braille_with_labels_and_legend() {
        let block = ChartBlock {
            series: vec![
                series("metered", &[(0.0, 0.0), (1.0, 5.0), (2.0, 3.0)]),
                series("plan", &[(0.0, 1.0), (2.0, 4.0)]),
            ],
            y: AxisSpec {
                title: Some("usd".to_string()),
                bounds: None,
            },
            ..ChartBlock::default()
        };
        with_ctx(|ctx| {
            let area = Rect::new(0, 0, 60, 12);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            let text = rows(&buf).join("\n");
            assert!(
                text.chars()
                    .any(|ch| ('\u{2801}'..='\u{28ff}').contains(&ch)),
                "{text}"
            );
            assert!(text.contains("metered"), "{text}");
            assert!(text.contains("usd"), "{text}");
            assert!(text.contains('5'), "{text}");
        });
    }

    #[test]
    fn dot_marker_replaces_braille() {
        let block = ChartBlock {
            series: vec![series("a", &[(0.0, 0.0), (1.0, 1.0)])],
            marker: Some("dot".to_string()),
            ..ChartBlock::default()
        };
        with_ctx(|ctx| {
            let area = Rect::new(0, 0, 40, 8);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            let text = rows(&buf).join("\n");
            assert!(
                !text
                    .chars()
                    .any(|ch| ('\u{2801}'..='\u{28ff}').contains(&ch))
            );
            assert!(text.contains('•'), "{text}");
        });
    }

    #[test]
    fn degenerate_and_tiny_charts_do_not_panic() {
        with_ctx(|ctx| {
            for (series_list, width, height) in [
                (vec![], 40u16, 8u16),
                (vec![series("a", &[(1.0, 1.0)])], 40, 8),
                (
                    vec![series("a", &[(f64::NAN, 1.0), (1.0, f64::INFINITY)])],
                    40,
                    8,
                ),
                (vec![series("a", &[(0.0, 0.0), (1.0, 1.0)])], 5, 3),
            ] {
                let block = ChartBlock {
                    text: "chart summary".to_string(),
                    series: series_list,
                    ..ChartBlock::default()
                };
                let area = Rect::new(0, 0, width, height);
                let mut buf = Buffer::empty(area);
                block.render(ctx, area, &mut buf);
            }
        });
    }

    #[test]
    fn horizontal_bars_take_one_row_each_and_scale() {
        let block = BarChartBlock {
            horizontal: true,
            groups: vec![BarGroupData {
                label: Some("tokens".to_string()),
                bars: vec![
                    BarData {
                        label: "sys".to_string(),
                        value: 100,
                        tone: None,
                    },
                    BarData {
                        label: "msgs".to_string(),
                        value: 50,
                        tone: None,
                    },
                    BarData {
                        label: "none".to_string(),
                        value: 0,
                        tone: None,
                    },
                ],
            }],
            ..BarChartBlock::default()
        };
        assert_eq!(block.desired_height(30), 4);
        with_ctx(|ctx| {
            let area = Rect::new(0, 0, 30, 4);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            let lines = rows(&buf);
            assert_eq!(lines[0], "tokens");
            let count = |line: &str| line.chars().filter(|ch| *ch == '█').count();
            assert!(count(&lines[1]) > count(&lines[2]), "{lines:?}");
            assert_eq!(count(&lines[3]), 0);
            assert!(lines[1].ends_with("100"), "{lines:?}");
            assert!(lines[3].ends_with('0'), "{lines:?}");
        });
    }

    #[test]
    fn vertical_bars_render_values() {
        let block = BarChartBlock {
            groups: vec![BarGroupData {
                label: None,
                bars: vec![
                    BarData {
                        label: "a".to_string(),
                        value: 3,
                        tone: None,
                    },
                    BarData {
                        label: "b".to_string(),
                        value: 7,
                        tone: Some(Tone::Error),
                    },
                ],
            }],
            ..BarChartBlock::default()
        };
        with_ctx(|ctx| {
            let area = Rect::new(0, 0, 20, 8);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            let text = rows(&buf).join("\n");
            assert!(text.contains('7') && text.contains('3'), "{text}");
        });
    }

    #[test]
    fn sparkline_marks_absent_samples_and_keeps_the_latest() {
        let block = SparklineBlock {
            values: vec![Some(1), None, Some(8), Some(4)],
            ..SparklineBlock::default()
        };
        assert_eq!(block.desired_height(20), 1);
        with_ctx(|ctx| {
            let area = Rect::new(0, 0, 4, 1);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            let line = rows(&buf).remove(0);
            assert_eq!(line.chars().nth(1), Some('·'), "{line:?}");
            assert_eq!(line.chars().nth(2), Some('█'), "{line:?}");
            // Narrower than the data: the latest samples win.
            let area = Rect::new(0, 0, 2, 1);
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, &mut buf);
            assert_eq!(rows(&buf).remove(0).chars().next(), Some('█'));
        });
    }

    #[test]
    fn sparkline_height_grows_with_width() {
        let block = SparklineBlock {
            values: vec![Some(1), Some(2), Some(3)],
            ..SparklineBlock::default()
        };
        assert_eq!(block.desired_height(20), 1);
        assert_eq!(block.desired_height(40), 2);
        assert_eq!(block.desired_height(90), 3);
    }
}
