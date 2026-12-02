//! `RichBlock::Gauge` and the footer's context gauge.
//!
//! The ratio is always clamped to 0..=1 (ratatui's `ratio()` panics otherwise). A line
//! gauge draws `label ▰▰▱▱` (filled and unfilled cells, any use fills at least one cell); a block gauge uses
//! ratatui's `Gauge`. Without a tone the colour follows the footer's thresholds (green under half, yellow from 50%,
//! red above the alarm). `context_gauge` builds the footer forms of `octocode/ui/footer/parts.ts:healthParts` and
//! `core/agent-session/usage-gauge.ts`.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::widgets::{Gauge, Widget};
use serde::Deserialize;

use crate::protocol::Tone;
use crate::text::{js_round, str_width, usage_cells};
use crate::theme::Token;
use crate::ui::component::Ctx;

/// The alarm without a known auto-compact point (`DEFAULT_ALARM_PERCENT`).
pub const DEFAULT_ALARM_PERCENT: f64 = 81.0;
pub const FILLED: char = '▰';
pub const UNFILLED: char = '▱';

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default)]
pub struct GaugeBlock {
    pub text: String,
    pub label: String,
    pub ratio: f64,
    pub tone: Option<Tone>,
    /// A one-line gauge (`▰▱` cells) rather than a filled bar.
    pub line: bool,
}

impl Default for GaugeBlock {
    fn default() -> Self {
        Self {
            text: String::new(),
            label: String::new(),
            ratio: 0.0,
            tone: None,
            line: true,
        }
    }
}

/// `ratio` made safe for ratatui (NaN becomes 0).
pub fn clamp_ratio(ratio: f64) -> f64 {
    if ratio.is_nan() {
        0.0
    } else {
        ratio.clamp(0.0, 1.0)
    }
}

pub fn tone_token(tone: Option<&Tone>) -> Token {
    match tone {
        Some(Tone::Success) => Token::Success,
        Some(Tone::Warning) => Token::Warning,
        Some(Tone::Error) => Token::Error,
        Some(Tone::Muted) => Token::Muted,
        _ => Token::Accent,
    }
}

impl GaugeBlock {
    /// The tone: the host's, else the footer thresholds on the ratio.
    fn token(&self, ratio: f64) -> Token {
        match &self.tone {
            Some(tone) => tone_token(Some(tone)),
            None => {
                let shown = js_round(ratio * 100.0);
                if shown > DEFAULT_ALARM_PERCENT {
                    Token::Error
                } else if shown >= 50.0 {
                    Token::Warning
                } else {
                    Token::Success
                }
            }
        }
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let ratio = clamp_ratio(self.ratio);
        let style = ctx.theme.style(self.token(ratio));
        if !self.line {
            let gauge = Gauge::default()
                .ratio(ratio)
                .label(self.label.clone())
                .gauge_style(style);
            Widget::render(gauge, Rect { height: 1, ..area }, buf);
            return;
        }
        let label = crate::text::truncate(&self.label, usize::from(area.width) / 2);
        let label_width = str_width(&label);
        let mut x = area.x;
        if !label.is_empty() {
            buf.set_stringn(
                x,
                area.y,
                label.as_ref(),
                usize::from(area.width),
                ctx.theme.style(Token::Muted),
            );
            x = x.saturating_add(u16::try_from(label_width + 1).unwrap_or(0));
        }
        let cells = usize::from(area.right().saturating_sub(x));
        if cells == 0 {
            return;
        }
        let filled = usage_cells(ratio * 100.0, cells);
        let mut bar = String::new();
        bar.extend(std::iter::repeat_n(FILLED, filled));
        buf.set_string(x, area.y, &bar, style);
        let unfilled: String = std::iter::repeat_n(UNFILLED, cells - filled).collect();
        let offset = u16::try_from(filled).unwrap_or(0);
        buf.set_string(
            x.saturating_add(offset),
            area.y,
            &unfilled,
            ctx.theme.style(Token::Dim),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use std::time::Instant;

    #[test]
    fn clamps_out_of_range_ratios() {
        assert_eq!(clamp_ratio(1.7), 1.0);
        assert_eq!(clamp_ratio(-0.2), 0.0);
        assert_eq!(clamp_ratio(f64::NAN), 0.0);
        assert_eq!(clamp_ratio(0.25), 0.25);
    }

    #[test]
    fn line_gauge_draws_filled_and_unfilled_cells() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = GaugeBlock {
            label: "5h".to_string(),
            ratio: 0.5,
            ..GaugeBlock::default()
        };
        let mut buf = Buffer::empty(Rect::new(0, 0, 11, 1));
        block.render(&ctx, Rect::new(0, 0, 11, 1), &mut buf);
        let row: String = (0..11).map(|x| buf[(x, 0)].symbol().to_string()).collect();
        assert_eq!(row, "5h ▰▰▰▰▱▱▱▱");
    }

    #[test]
    fn a_wide_label_shares_narrow_rows_with_the_bar() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = GaugeBlock {
            label: "日本語🙂".to_string(),
            ratio: 0.25,
            ..GaugeBlock::default()
        };
        let draw = |width: u16| -> Vec<String> {
            let mut buf = Buffer::empty(Rect::new(0, 0, width, 1));
            block.render(&ctx, Rect::new(0, 0, width, 1), &mut buf);
            (0..width)
                .map(|x| buf[(x, 0)].symbol().to_string())
                .collect()
        };
        // At 20 columns the label fits in half the row and the bar fills the rest: 11 cells, a quarter filled.
        let wide = draw(20);
        assert_eq!(wide[..2].concat(), "日 ");
        let bar: String = wide[9..].concat();
        assert_eq!(bar, "▰▰▰▱▱▱▱▱▱▱▱");
        // Narrow rows keep a bar beside the cut label; one column is all bar (any use fills a cell).
        assert_eq!(draw(6).concat(), "日 … ▰▱");
        assert_eq!(draw(1).concat(), "▰");
    }

    #[test]
    fn out_of_range_ratio_does_not_panic_in_either_form() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        for line in [true, false] {
            let block = GaugeBlock {
                ratio: 9.0,
                line,
                ..GaugeBlock::default()
            };
            let mut buf = Buffer::empty(Rect::new(0, 0, 3, 1));
            block.render(&ctx, Rect::new(0, 0, 3, 1), &mut buf);
        }
    }
}
