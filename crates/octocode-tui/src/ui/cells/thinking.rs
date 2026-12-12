//! Thinking run: `▸`/`▾` header (`Thinking…`, `Thought for Ns`, `Thinking stopped`), the italic body in
//! `thinkingText`, a click on the run toggles it, Ctrl+T hides every run.
//!
//! Durations come from the spans the store times while the block streams (`store/thinking.rs`; a block first seen
//! complete, as after a resume, has no time and reads plain `Thought`); times under one second are left out. Source:
//! `assistant-message.ts` L297-355, `reasoning-label.ts`.
//!
//! Visibility: the host's `hideThinkingBlock` flipped by Ctrl+T (`transcript.thinking_hidden`), overridden for a run
//! the user clicked (`thinkingVisibilityOverrides`, keyed by message and run index, cleared by Ctrl+T as
//! `setHideThinkingBlock` clears its overrides): a message with two runs toggles one run at a time.

use crate::ui::design::Stress as _;
use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::store::Cell;
use crate::text::{WrapOptions, format_duration, wrap_line, wrap_plain};
use crate::theme::{Token, glyphs};
use crate::ui::cells::notice::{expand_hint, sanitize, spaces};
use crate::ui::cells::{CellLayout, CellRegion, StreamCaches};
use crate::ui::component::Ctx;
use crate::ui::interact::{HoverStyle, Target};
use crate::ui::markdown;

/// The label of a finished run: `Thought`, `Thought for 4s`, or `Thinking stopped`.
pub fn finished_label(interrupted: bool, ms: Option<f64>) -> String {
    if interrupted {
        return "Thinking stopped".to_string();
    }
    match ms {
        Some(ms) => format!(
            "Thought for {}",
            format_duration(Duration::from_secs_f64(ms / 1000.0))
        ),
        None => "Thought".to_string(),
    }
}

/// `app.thinking.toggle` hint of a hidden run.
pub fn reveal_hint(ctx: &Ctx<'_>) -> String {
    expand_hint(ctx, "expand", cmd::THINKING_TOGGLE)
}

/// What a run needs to draw. A run with no text draws nothing, so the caller skips it.
pub struct Run<'a> {
    /// The run's index among the message's shown runs (those with text), from 0: its click target and override key.
    pub index: usize,
    /// Block ids of the run (timing keys).
    pub ids: &'a [&'a str],
    /// The run's non-blank blocks joined by a blank line.
    pub text: &'a str,
    /// The last block of a streaming message.
    pub active: bool,
    /// The turn ended in `aborted`, `error` or `length`.
    pub interrupted: bool,
    /// Another visible text or thinking block follows: a blank row follows the run.
    pub has_visible_after: bool,
}

/// Whether thinking run `run` of this cell is hidden: its own click choice, else the host's `hideThinkingBlock` as
/// Ctrl+T flipped it.
pub fn hidden(cell: &Cell, run: usize, ctx: &Ctx<'_>) -> bool {
    ctx.store.transcript.thinking_run_hidden(
        &cell.id,
        run,
        ctx.store.session.meta.settings.hide_thinking_block,
    )
}

/// The rows of one run: header, body when shown, a trailing blank row when more content follows.
#[cfg(test)]
pub fn layout(cell: &Cell, run: &Run<'_>, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    layout_cached(cell, run, ctx, width, None)
}

/// `layout`, a shown finished run's Markdown going through a stream cache when `streams` is given: the run sits in a
/// message still streaming, which lays it out again on every frame.
pub fn layout_cached(
    cell: &Cell,
    run: &Run<'_>,
    ctx: &Ctx<'_>,
    width: u16,
    streams: Option<&mut StreamCaches>,
) -> CellLayout {
    let theme = ctx.theme;
    let pad = crate::ui::design::output_pad(ctx, width);
    let hidden = hidden(cell, run.index, ctx);
    let label = if run.active {
        format!("Thinking{}", glyphs::set().ellipsis)
    } else {
        finished_label(
            run.interrupted,
            ctx.store.transcript.thinking_spans.total_ms(run.ids),
        )
    };
    let glyph = if hidden {
        glyphs::set().collapsed
    } else {
        glyphs::set().expanded
    };
    let header_style = if run.interrupted {
        theme.style(Token::Error)
    } else {
        theme.style(Token::ThinkingText)
    };
    let mut spans = vec![Span::styled(
        format!("{glyph} {} {label}", glyphs::set().thinking),
        header_style,
    )];
    if hidden {
        let hint = reveal_hint(ctx);
        if !hint.is_empty() {
            spans.push(Span::styled(format!(" {hint}"), theme.style(Token::Dim)));
        }
    }
    // `Text(header, outputPad, 0)`: wrapped inside the pad on both sides.
    let mut layout = CellLayout::from_lines(wrap_line(
        &Line::from(spans),
        width.saturating_sub(pad).max(1),
        &WrapOptions::indent(spaces(pad)),
    ));
    let glyph_chrome =
        pad.saturating_add(u16::try_from(crate::text::str_width(glyph) + 1).unwrap_or(2));
    layout.set_chrome(0, glyph_chrome);
    if !hidden {
        let italic = theme
            .style(Token::ThinkingText)
            .emphasize(crate::ui::design::Emphasis::Italic);
        let inner = width.saturating_sub(pad);
        if run.active {
            layout.lines.extend(wrap_plain(
                &sanitize(run.text),
                italic,
                inner,
                &WrapOptions::indent(spaces(pad)),
            ));
        } else if let Some(streams) = streams {
            // Thinking text never draws Mermaid diagrams, as the stream cache's Markdown does not.
            let key = format!("{:?}\u{0}thinking{}", cell.id, run.index);
            layout.append(streams.markdown(&key, &sanitize(run.text), ctx, inner, italic, pad));
        } else {
            // Thinking text never draws Mermaid diagrams.
            let options = markdown::Options {
                plain_diagrams: true,
                ..markdown::Options::default()
            };
            layout.append(markdown::render_with(
                &sanitize(run.text),
                ctx,
                inner,
                italic,
                pad,
                &options,
            ));
        }
    }
    // The whole run toggles on a click.
    let rows = layout.lines.len();
    let mut regions = Vec::with_capacity(rows);
    for row in 0..rows {
        regions.push(CellRegion {
            hover: HoverStyle::None,
            ..CellRegion::row(row, Target::ThinkingToggle(cell.id.clone(), run.index))
        });
    }
    // Links in the body come after the toggles so they win.
    regions.extend(std::mem::take(&mut layout.regions));
    layout.regions = regions;
    if run.has_visible_after {
        layout.lines.push(Line::default());
    }
    layout
}

#[cfg(test)]
mod tests {
    use super::super::notice::testing::*;
    use super::*;
    use crate::store::Store;
    use crate::ui::design::Emphasis;

    fn run<'a>(ids: &'a [&'a str], text: &'a str) -> Run<'a> {
        Run {
            index: 0,
            ids,
            text,
            active: false,
            interrupted: false,
            has_visible_after: false,
        }
    }

    #[test]
    fn finished_labels() {
        assert_eq!(finished_label(false, Some(4_500.0)), "Thought for 5s");
        assert_eq!(finished_label(false, None), "Thought");
        assert_eq!(finished_label(true, Some(9_000.0)), "Thinking stopped");
    }

    #[test]
    fn shown_by_default_with_header_and_body() {
        let store = Store::new();
        let cell = cell(message("m", "assistant", ""));
        let layout = with_ctx(&store, |ctx| {
            layout(&cell, &run(&["t-body"], "first thought\n\nsecond"), ctx, 40)
        });
        let rows = rows(&layout);
        assert_eq!(rows[0], " ▾ ∴ Thought");
        assert!(rows.iter().any(|row| row.contains("first thought")));
        // Every row of the run (header and body) toggles it.
        let toggles = layout
            .regions
            .iter()
            .filter(|region| matches!(region.target, Target::ThinkingToggle(..)))
            .count();
        assert_eq!(toggles, layout.lines.len());
        // The body is italic thinking text.
        let body = layout
            .lines
            .iter()
            .find(|line| text_of(line).contains("first thought"))
            .and_then(|line| {
                line.spans
                    .iter()
                    .find(|span| span.content.contains("first"))
            });
        assert!(body.is_some_and(|span| {
            span.style
                .add_modifier
                .contains(Emphasis::Italic.modifier())
        }));
    }

    #[test]
    fn hidden_runs_show_a_hint_and_no_body() {
        use crate::store::transcript::TranscriptAction;
        use crate::store::{Action, reduce};
        let mut store = Store::new();
        store.transcript.thinking_hidden = true;
        let cell = cell(message("m", "assistant", ""));
        let hidden_layout = with_ctx(&store, |ctx| {
            super::layout(&cell, &run(&["t-hide"], "secret"), ctx, 60)
        });
        assert_eq!(hidden_layout.lines.len(), 1);
        assert_eq!(
            rows(&hidden_layout)[0],
            " ▸ ∴ Thought (ctrl+t or click to expand)"
        );
        // A click on this message's run shows it again.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: cell.id.clone(),
                run: 0,
            }),
        );
        let shown = with_ctx(&store, |ctx| {
            super::layout(&cell, &run(&["t-hide"], "secret"), ctx, 60)
        });
        assert!(shown.lines.len() > 1);
    }

    #[test]
    fn the_host_setting_hides_and_ctrl_t_flips_it() {
        let mut store = Store::new();
        store.session.meta.settings.hide_thinking_block = true;
        let cell = cell(message("m", "assistant", ""));
        assert!(with_ctx(&store, |ctx| hidden(&cell, 0, ctx)));
        // Ctrl+T shows thinking even when the saved setting hides it.
        store.transcript.thinking_hidden = true;
        assert!(!with_ctx(&store, |ctx| hidden(&cell, 0, ctx)));
    }

    #[test]
    fn a_click_flips_only_that_run_and_ctrl_t_resets_every_run() {
        use crate::store::transcript::{CellBody, TranscriptAction};
        use crate::store::{Action, CellId, reduce};
        use crate::ui::interact::Target;
        use crate::ui::pointer::PointerEvent;

        let mut store = Store::new();
        for (index, id) in ["m-a", "m-b"].into_iter().enumerate() {
            let key = store.transcript.key_for_order(Some(index as u64));
            store.transcript.upsert(
                CellId::Message(id.to_string()),
                key,
                CellBody::Message(Box::new(message(id, "assistant", ""))),
            );
        }
        let a = CellId::Message("m-a".to_string());
        let b = CellId::Message("m-b".to_string());
        let rev_before = store.transcript.get(&a).map(|cell| cell.rev);
        // The pointer route sends the thinking click to its own action.
        let mut view = crate::ui::ViewState::new();
        let actions = crate::ui::layers::route_pointer(
            &mut view,
            &PointerEvent::Click {
                target: Target::ThinkingToggle(a.clone(), 1),
                pos: ratatui::layout::Position { x: 0, y: 0 },
            },
            &store,
        );
        assert_eq!(
            actions,
            vec![Action::Transcript(TranscriptAction::ToggleThinkingRun {
                id: a.clone(),
                run: 1,
            })]
        );
        for action in actions {
            reduce(&mut store, action);
        }
        let cell_a = store.transcript.get(&a).cloned().expect("cell a");
        let cell_b = store.transcript.get(&b).cloned().expect("cell b");
        // The second run of message a hides; its first run and message b keep showing.
        assert!(with_ctx(&store, |ctx| hidden(&cell_a, 1, ctx)));
        assert!(!with_ctx(&store, |ctx| hidden(&cell_a, 0, ctx)));
        assert!(!with_ctx(&store, |ctx| hidden(&cell_b, 1, ctx)));
        // The fold state is untouched and the cell lays out again.
        assert!(!cell_a.toggled);
        assert_ne!(Some(cell_a.rev), rev_before);
        // Ctrl+T hides every run, drops the click and says so.
        reduce(
            &mut store,
            Action::Transcript(TranscriptAction::ToggleThinking),
        );
        let cell_a = store.transcript.get(&a).cloned().expect("cell a");
        assert!(with_ctx(&store, |ctx| hidden(&cell_a, 0, ctx)));
        assert!(with_ctx(&store, |ctx| hidden(&cell_a, 1, ctx)));
        assert!(store.transcript.cells().iter().any(|cell| matches!(
            &cell.body,
            CellBody::Notice(notice) if notice.text == "Thinking blocks: hidden"
        )));
    }

    #[test]
    fn the_expand_toggle_does_not_hide_thinking() {
        // `cell.toggled` is the long-response fold's state; thinking has its own.
        let store = Store::new();
        let mut cell = cell(message("m", "assistant", ""));
        cell.toggled = true;
        assert!(!with_ctx(&store, |ctx| hidden(&cell, 0, ctx)));
    }

    #[test]
    fn streaming_label_has_no_spinner_and_interrupted_reads_stopped() {
        let store = Store::new();
        let cell = cell(message("m", "assistant", ""));
        let mut active = run(&["t-act"], "pondering");
        active.active = true;
        let layout_active = with_ctx(&store, |ctx| layout(&cell, &active, ctx, 40));
        assert_eq!(rows(&layout_active)[0], " ▾ ∴ Thinking…");
        let mut stopped = run(&["t-stop"], "pondering");
        stopped.interrupted = true;
        let layout_stopped = with_ctx(&store, |ctx| layout(&cell, &stopped, ctx, 40));
        assert_eq!(rows(&layout_stopped)[0], " ▾ ∴ Thinking stopped");
        let thinking_fg = layout_active.lines[0].spans[1].style.fg;
        let stopped_fg = layout_stopped.lines[0].spans[1].style.fg;
        assert_ne!(thinking_fg, stopped_fg);
    }

    #[test]
    fn a_trailing_spacer_follows_only_when_more_content_follows() {
        let store = Store::new();
        let cell = cell(message("m", "assistant", ""));
        let mut followed = run(&["t-sp"], "idea");
        followed.has_visible_after = true;
        let layout = with_ctx(&store, |ctx| layout(&cell, &followed, ctx, 40));
        assert_eq!(rows(&layout).last().map(String::as_str), Some(""));
        // The spacer does not toggle.
        let last = layout.lines.len() - 1;
        assert!(layout.regions.iter().all(|region| region.row != last));
    }

    #[test]
    fn a_hidden_header_wraps_inside_a_narrow_row() {
        let mut store = Store::new();
        store.transcript.thinking_hidden = true;
        let cell = cell(message("m", "assistant", ""));
        let layout = with_ctx(&store, |ctx| layout(&cell, &run(&["t-nar"], "x"), ctx, 16));
        let rows = rows(&layout);
        assert!(rows.len() > 1, "{rows:?}");
        for row in &rows {
            assert!(crate::text::str_width(row) <= 16, "{row:?}");
        }
    }

    #[test]
    fn narrow_and_wide_text_stay_inside_the_width() {
        let store = Store::new();
        let cell = cell(message("m", "assistant", ""));
        for width in [10u16, 24, 60] {
            let layout = with_ctx(&store, |ctx| {
                layout(
                    &cell,
                    &run(&["t-w"], "日本語の考え 🤔 with some english words"),
                    ctx,
                    width,
                )
            });
            for row in rows(&layout) {
                assert!(
                    crate::text::str_width(&row) <= usize::from(width),
                    "{row:?} at {width}"
                );
            }
        }
    }

    #[test]
    fn a_finished_run_through_a_stream_cache_lays_out_as_uncached() {
        let store = Store::new();
        let cell = cell(message("m", "assistant", ""));
        let text = "first **thought**\n\n- a\n- b\n\n```rust\nlet x = 1;\n```\n\ntail";
        let (plain, cached, again) = with_ctx(&store, |ctx| {
            let mut streams = StreamCaches::default();
            let run = run(&["t-c"], text);
            (
                layout(&cell, &run, ctx, 40),
                layout_cached(&cell, &run, ctx, 40, Some(&mut streams)),
                layout_cached(&cell, &run, ctx, 40, Some(&mut streams)),
            )
        });
        assert_eq!(rows(&cached), rows(&plain));
        assert_eq!(rows(&again), rows(&plain));
        assert_eq!(cached.lines, plain.lines);
    }
}
