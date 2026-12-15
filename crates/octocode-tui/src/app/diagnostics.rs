//! Live renderer self-check diagnostics (`terminal_diagnostics` `ui.request`).
//!
//! Emits sanitized `key=value` lines summarizing screen geometry, render mode, colour and glyph
//! capabilities, frame timing percentiles, transcript cell counts, layout-cache counters, and active
//! overlay kinds — never conversation text, queries, or secrets.

use std::time::Duration;

use crate::store::OverlayKind;
use crate::theme::{ColorMode, glyphs};

use super::Client;

/// Fixed-size ring buffer of recent frame draw durations (in microseconds).
const FRAME_SAMPLE_CAP: usize = 64;

#[derive(Debug, Clone)]
pub struct FrameTiming {
    samples_us: [u64; FRAME_SAMPLE_CAP],
    len: usize,
    next: usize,
    redraws: u64,
    last_us: u64,
}

impl Default for FrameTiming {
    fn default() -> Self {
        Self {
            samples_us: [0; FRAME_SAMPLE_CAP],
            len: 0,
            next: 0,
            redraws: 0,
            last_us: 0,
        }
    }
}

impl FrameTiming {
    /// Records one completed frame draw duration.
    pub fn record(&mut self, elapsed: Duration) {
        let us = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        self.samples_us[self.next] = us;
        self.next = (self.next + 1) % FRAME_SAMPLE_CAP;
        if self.len < FRAME_SAMPLE_CAP {
            self.len += 1;
        }
        self.redraws = self.redraws.saturating_add(1);
        self.last_us = us;
    }

    #[must_use]
    pub fn redraws(&self) -> u64 {
        self.redraws
    }

    #[must_use]
    pub fn last_ms(&self) -> f64 {
        self.last_us as f64 / 1000.0
    }

    /// Nearest-rank percentile (e.g. `50` or `95`) over the retained samples, in milliseconds.
    #[must_use]
    pub fn percentile_ms(&self, percentile: usize) -> f64 {
        if self.len == 0 {
            return 0.0;
        }
        let mut sorted = self.samples_us[..self.len].to_vec();
        sorted.sort_unstable();
        let rank = (self.len * percentile).div_ceil(100).saturating_sub(1);
        let idx = rank.min(self.len - 1);
        sorted[idx] as f64 / 1000.0
    }
}

fn color_mode_label(mode: ColorMode) -> &'static str {
    match mode {
        ColorMode::TrueColor => "truecolor",
        ColorMode::Ansi256 => "256",
        ColorMode::Ansi16 => "16",
        ColorMode::NoColor => "none",
    }
}

fn overlay_kind_label(kind: &OverlayKind) -> &'static str {
    match kind {
        OverlayKind::UiDialog { .. } => "ui_dialog",
        OverlayKind::ModelPicker => "model_picker",
        OverlayKind::ThinkingPicker => "thinking_picker",
        OverlayKind::TreePicker => "tree_picker",
        OverlayKind::ForkPicker => "fork_picker",
        OverlayKind::SettingsPicker => "settings_picker",
        OverlayKind::ThemePicker => "theme_picker",
        OverlayKind::Hotkeys => "hotkeys",
        OverlayKind::QueueList => "queue_list",
        OverlayKind::Commands { .. } => "commands",
        OverlayKind::Links => "links",
        OverlayKind::Panel { .. } => "panel",
    }
}

/// Collects sanitized self-check diagnostic lines from the live `Client`.
#[must_use]
pub fn collect(client: &Client) -> Vec<String> {
    let cols = client.store.app.cols;
    let rows = client.store.app.rows;
    let mode = if client.view.inline.is_some() {
        "inline"
    } else {
        "alt"
    };
    let color = color_mode_label(client.theme.mode);
    let glyph_mode = if glyphs::set().gutter == "|" {
        "ascii"
    } else {
        "unicode"
    };
    let theme_name = if client.theme.name.is_empty() {
        "default"
    } else {
        client.theme.name.as_str()
    };

    let timing = &client.frame_timing;
    let cells_total = client.store.transcript.cells().len();
    let visible = client.view.transcript.visible_ids.len();
    let streaming = client.store.session.streaming;
    let expand_all = client.store.transcript.expand_all;
    let transcript_line = match &client.view.inline {
        Some(inline) => format!(
            "transcript: cells={cells_total} visible={visible} committed={} streaming={streaming} expand_all={expand_all}",
            inline.committed_len()
        ),
        None => format!(
            "transcript: cells={cells_total} visible={visible} streaming={streaming} expand_all={expand_all}"
        ),
    };

    let cache = &client.view.transcript.cache;
    let layout_line = format!(
        "layout_cache: entries={} retained={} retained_bytes={} builds={} repaints={} index_rebuilds={}",
        cache.entry_count(),
        cache.retained(),
        cache.retained_bytes(),
        cache.builds,
        cache.repaints,
        client.view.transcript.rebuilds
    );

    let overlays_label = if client.store.overlay.stack().is_empty() {
        "none".to_string()
    } else {
        client
            .store
            .overlay
            .stack()
            .iter()
            .map(|entry| overlay_kind_label(&entry.kind))
            .collect::<Vec<_>>()
            .join(",")
    };

    vec![
        format!(
            "renderer=octocode-tui screen={cols}x{rows} mode={mode} color={color} glyphs={glyph_mode} theme={theme_name}"
        ),
        format!(
            "timing: redraws={} frame_ms_last={:.2} frame_ms_p50={:.2} frame_ms_p95={:.2}",
            timing.redraws(),
            timing.last_ms(),
            timing.percentile_ms(50),
            timing.percentile_ms(95)
        ),
        transcript_line,
        layout_line,
        format!("overlays: {overlays_label}"),
    ]
}
