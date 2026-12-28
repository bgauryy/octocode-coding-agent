use std::time::Instant;

use super::*;
use crate::protocol::{PhaseNames, PhaseWaiting, PhaseWorking, SessionRetry};
use crate::store::Store;
use crate::store::status::Working;
use crate::theme::{ColorMode, Theme};

fn theme() -> Theme {
    Theme::octocode_dark(ColorMode::TrueColor)
}

/// A store streaming since `started`, drawn at `started + elapsed`.
fn working_store(elapsed_secs: u64) -> (Store, Instant) {
    let mut store = Store::new();
    let started = Instant::now();
    store.session.streaming = true;
    store.status.working = Some(Working {
        run_id: None,
        started,
        started_wall: None,
    });
    (store, started + Duration::from_secs(elapsed_secs))
}

/// The status line `compose` makes at `width`, with the row's trailing blanks cut.
fn status_text(ctx: &Ctx<'_>, width: u16) -> String {
    let Some(model) = shown(ctx) else {
        return String::new();
    };
    let line = compose(ctx, &model, usize::from(width));
    line.spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// `[row 0, the status]` at `width` (row 0 is the blank gap the embedded status no longer has), and the rows the
/// component takes. The text is `compose`'s, so the phase line reads without its row's leading space.
fn draw(store: &Store, now: Instant, width: u16, wall_ms: f64, reduce: bool) -> (Vec<String>, u16) {
    let theme = theme();
    let mut ctx = Ctx::new(store, &theme, now, wall_ms);
    ctx.reduced_motion = reduce;
    (
        vec![String::new(), status_text(&ctx, width)],
        WorkingRow.desired_height(&ctx, width),
    )
}

#[test]
fn the_status_has_spinner_detail_and_clock_without_a_row_of_its_own() {
    let (mut store, now) = working_store(12);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: Some("Reading src/app.ts".to_string()),
        words: Some("Reading src/app.ts".to_string()),
    }));
    let (rows, height) = draw(&store, now, 80, 280.0, false);
    assert_eq!(height, 0, "the border holds the status");
    // Before the first token the model thinks: the smooth braille spinner, its third frame at 280 ms.
    let frame = glyphs::set().spinner[2];
    assert_eq!(rows[1], format!("{frame} Reading src/app.ts (12s)"));
}

/// Node paints the detail in the border `muted` (`StatusIndicator.renderInBorder`), never with the shimmer band its
/// own-row form had: one muted run, also at the moment a band would light the text's middle.
#[test]
fn the_detail_in_the_border_is_muted_while_the_spinner_turns() {
    let (mut store, now) = working_store(12);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: Some("Reading src/app.ts".to_string()),
        words: Some("Reading src/app.ts".to_string()),
    }));
    let theme = theme();
    for wall_ms in [0.0, 400.0, 1000.0, 1600.0] {
        let ctx = Ctx::new(&store, &theme, now, wall_ms);
        let spans = top_border(&ctx, 80, 0, Style::default()).unwrap_or_default();
        let detail: Vec<_> = spans
            .iter()
            .filter(|span| span.content.contains("Reading"))
            .collect();
        assert_eq!(detail.len(), 1, "one run at {wall_ms} ms: {spans:?}");
        assert!(detail[0].content.contains("Reading src/app.ts"));
        assert_eq!(detail[0].style.fg, theme.style(Token::Muted).fg);
    }
}

#[test]
fn the_spinner_is_hidden_for_the_first_200ms_but_keeps_its_cell() {
    let (store, _) = working_store(0);
    let started = store
        .status
        .working
        .as_ref()
        .map(|w| w.started)
        .unwrap_or_else(Instant::now);
    let (rows, _) = draw(&store, started + Duration::from_millis(100), 60, 0.0, false);
    // A clock under a second is not shown.
    assert_eq!(rows[1], "  Working");
}

#[test]
fn reduced_motion_and_no_focus_show_the_still_mark() {
    let (store, now) = working_store(3);
    let (rows, _) = draw(&store, now, 60, 280.0, true);
    assert_eq!(rows[1], "◐ Working (3s)");
    let theme = theme();
    let mut ctx = Ctx::new(&store, &theme, now, 280.0);
    ctx.focused = false;
    let view = ViewState::new();
    // Unfocused, decoration holds still: only the clock asks for a frame, at its next turn.
    assert_eq!(
        WorkingRow.next_frame_in(&ctx, &view),
        Some(Duration::from_millis(500))
    );
    assert!(
        status_text(&ctx, 60).starts_with("◐ "),
        "{:?}",
        status_text(&ctx, 60)
    );
    // Unfocused and reduced: the same, the clock alone.
    let mut still = ctx;
    still.reduced_motion = true;
    assert_eq!(
        WorkingRow.next_frame_in(&still, &view),
        Some(Duration::from_millis(500))
    );
}

#[test]
fn frames_follow_the_decoration_clock_and_the_clock_turns_each_second() {
    let (store, now) = working_store(3);
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, now, 1_050.0);
    let delay = WorkingRow.next_frame_in(&ctx, &ViewState::new());
    // 30 ms to the next pulse frame (120 ms steps).
    assert_eq!(delay, Some(Duration::from_millis(30)));
    let mut reduced = ctx;
    reduced.reduced_motion = true;
    // `3s` turns to `4s` at 3.5 s: the clock rounds to the second.
    let delay = WorkingRow.next_frame_in(&reduced, &ViewState::new());
    assert_eq!(delay, Some(Duration::from_millis(500)));
    let (rows, _) = draw(&store, now + Duration::from_millis(499), 60, 0.0, true);
    assert!(rows[1].contains("(3s"), "{:?}", rows[1]);
    let (rows, _) = draw(&store, now + Duration::from_millis(500), 60, 0.0, true);
    assert!(rows[1].contains("(4s"), "{:?}", rows[1]);
}

#[test]
fn countdowns_wake_when_their_label_turns() {
    let mut store = Store::new();
    store.session.status = SessionStatus::Retrying;
    store.session.status_detail = Some("Retry 2 of 5".to_string());
    store.session.status_retry = Some(SessionRetry {
        kind: "attempt".to_string(),
        attempt: Some(9),
        max: Some(9),
        label: Some("Retrying (2/5)".to_string()),
    });
    store.session.status_until = Some(7_000.0);
    let theme = theme();
    let mut ctx = Ctx::new(&store, &theme, Instant::now(), 800.0);
    ctx.reduced_motion = true;
    // 6.2 s left reads `7s` until 6 s are left, 200 ms from now.
    assert_eq!(
        WorkingRow.next_frame_in(&ctx, &ViewState::new()),
        Some(Duration::from_millis(200))
    );
    let (rows, _) = draw(&store, Instant::now(), 80, 800.0, true);
    assert!(rows[1].contains("in 7s"), "{:?}", rows[1]);
    let (rows, _) = draw(&store, Instant::now(), 80, 1_000.0, true);
    assert!(rows[1].contains("in 6s"), "{:?}", rows[1]);
    // Passed: nothing more to count.
    ctx.wall_ms = 9_000.0;
    assert_eq!(WorkingRow.next_frame_in(&ctx, &ViewState::new()), None);
}

#[test]
fn a_quiet_host_during_a_run_reads_as_busy_not_as_a_frozen_client() {
    let (mut store, now) = working_store(12);
    let started = now - Duration::from_secs(12);
    // Heard from a moment ago: the plain row.
    store.session.host_heard = Some(now - Duration::from_secs(1));
    let (rows, _) = draw(&store, now, 80, 0.0, false);
    assert!(!rows[1].contains("host busy"), "{rows:?}");
    // Nothing for 12 s while working.
    store.session.host_heard = Some(started);
    let (rows, _) = draw(&store, now, 80, 0.0, false);
    assert!(rows[1].contains("host busy 12s"), "{rows:?}");
    // Never heard (no host yet): nothing to claim.
    store.session.host_heard = None;
    let (rows, _) = draw(&store, now, 80, 0.0, false);
    assert!(!rows[1].contains("host busy"), "{rows:?}");
    // Idle sessions show no row, so no label.
    store.session.streaming = false;
    store.session.host_heard = Some(started);
    let (rows, _) = draw(&store, now, 80, 0.0, false);
    assert!(!rows[1].contains("host busy"), "{rows:?}");
}

#[test]
fn feature_frames_follow_the_loader_rules() {
    let (mut store, now) = working_store(3);
    store.status.working_frames = Some(vec!["\u{1b}[31m◐\u{1b}[0m".to_string(), "◓".to_string()]);
    let (rows, _) = draw(&store, now, 60, 0.0, false);
    assert_eq!(rows[1], "◐ Working (3s)");
    let (rows, _) = draw(&store, now, 60, 200.0, false);
    assert_eq!(rows[1], "◓ Working (3s)");
    // Reduced motion: the first frame, held.
    let (rows, _) = draw(&store, now, 60, 200.0, true);
    assert_eq!(rows[1], "◐ Working (3s)");
    // No frames hide the indicator, and nothing but the clock asks for frames.
    store.status.working_frames = Some(Vec::new());
    let (rows, _) = draw(&store, now, 60, 0.0, false);
    assert_eq!(rows[1], "  Working (3s)");
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, now, 50.0);
    assert_eq!(
        WorkingRow.next_frame_in(&ctx, &ViewState::new()),
        Some(Duration::from_millis(500))
    );
    // One frame is still too.
    store.status.working_frames = Some(vec!["*".to_string()]);
    let ctx = Ctx::new(&store, &theme, now, 50.0);
    assert_eq!(
        WorkingRow.next_frame_in(&ctx, &ViewState::new()),
        Some(Duration::from_millis(500))
    );
}

#[test]
fn host_text_is_put_on_one_row_without_controls() {
    let (mut store, now) = working_store(3);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: None,
        words: Some("Reading \u{1b}[31ma.ts\u{1b}[0m\nthen b.ts".to_string()),
    }));
    let (rows, _) = draw(&store, now, 80, 0.0, true);
    assert_eq!(rows[1], "◐ Reading a.ts then b.ts (3s)");
}

#[test]
fn an_unbound_interrupt_key_drops_the_hint() {
    let (mut store, now) = working_store(3);
    let overrides = std::iter::once((cmd::INTERRUPT.to_string(), Vec::new())).collect();
    store.keymap = std::sync::Arc::new(crate::keymap::Keymap::with_overrides(&overrides));
    let (rows, _) = draw(&store, now, 60, 0.0, true);
    assert_eq!(rows[1], "◐ Working (3s)");
    store.session.status = SessionStatus::Compacting;
    let (rows, _) = draw(&store, now, 60, 0.0, true);
    assert_eq!(rows[1], "◐ Compacting context…");
}

#[test]
fn screen_reader_rows_other_than_working_carry_no_mark() {
    let mut store = Store::new();
    store.session.status = SessionStatus::Retrying;
    store.session.status_detail = Some("Retry 2 of 5".to_string());
    store.session.status_retry = Some(SessionRetry {
        kind: "attempt".to_string(),
        attempt: Some(9),
        max: Some(9),
        label: Some("Retrying (2/5)".to_string()),
    });
    store.session.status_until = Some(7_000.0);
    let theme = theme();
    let mut ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    ctx.screen_reader = true;
    assert_eq!(status_text(&ctx, 60), "Retrying (2/5) in 7s… · esc cancel");
    // The spinner is hidden from a screen reader: only the countdown asks for frames.
    assert_eq!(
        WorkingRow.next_frame_in(&ctx, &ViewState::new()),
        Some(Duration::from_secs(1))
    );
}

#[test]
fn narrow_rows_drop_the_hint_then_cut_the_detail_never_the_clock() {
    let (mut store, now) = working_store(75);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: None,
        words: Some("Running 3 tools: file ×2 · bash +1".to_string()),
    }));
    let wide = draw(&store, now, 80, 400.0, true).0[1].clone();
    assert!(wide.ends_with("(1m15s)"), "{wide:?}");
    let medium = draw(&store, now, 36, 400.0, true).0[1].clone();
    assert!(medium.ends_with("(1m15s)"), "{medium:?}");
    assert!(medium.contains('…'), "{medium:?}");
    for width in [1u16, 4, 8, 12, 20] {
        let row = &draw(&store, now, width, 400.0, true).0[1];
        assert!(str_width(row) <= usize::from(width), "{width}: {row:?}");
    }
}

#[test]
fn silence_and_wait_lines() {
    let (mut store, now) = working_store(60);
    // The host words the model's silence itself and sends it as the working message.
    let request: crate::protocol::HostFrame = serde_json::from_value(serde_json::json!({
        "type": "ui.request",
        "request": { "type": "extension_ui_request", "id": "w1", "method": "setWorkingMessage",
            "message": "Working · no model event for 41s" }
    }))
    .expect("ui.request");
    crate::store::reduce(&mut store, crate::store::Action::Host(request));
    // The host spoke at the time the row is drawn: it is not quiet.
    store.session.host_heard = Some(now);
    let (rows, _) = draw(&store, now, 100, 400.0, true);
    assert!(
        rows[1].contains("Working · no model event for 41s"),
        "{:?}",
        rows[1]
    );
    assert_eq!(
        rows[1].matches("no model event").count(),
        1,
        "{:?}",
        rows[1]
    );
    store.session.status = SessionStatus::Stalled;
    store.session.status_detail = Some("Model not answering for 23s".to_string());
    let (rows, _) = draw(&store, now, 100, 400.0, true);
    assert!(
        rows[1].contains("Model not answering for 23s (1m)"),
        "{:?}",
        rows[1]
    );
}

#[test]
fn the_spinner_keeps_moving_while_the_model_is_not_answering() {
    let (mut store, now) = working_store(30);
    store.session.status = SessionStatus::Stalled;
    store.session.status_detail = Some("Model not answering for 23s".to_string());
    let (first, _) = draw(&store, now, 100, 400.0, false);
    let (later, _) = draw(&store, now, 100, 540.0, false);
    assert!(first[1].contains("Model not answering"), "{:?}", first[1]);
    assert_ne!(first[1], later[1], "the mark did not advance");
}

#[test]
fn screen_reader_mode_uses_words_not_a_spinner() {
    let (store, now) = working_store(4);
    let theme = theme();
    let mut ctx = Ctx::new(&store, &theme, now, 400.0);
    ctx.screen_reader = true;
    assert_eq!(status_text(&ctx, 60), "working: Working (4s)");
}

#[test]
fn retry_rows_count_down() {
    let mut store = Store::new();
    store.session.status = SessionStatus::Retrying;
    store.session.status_detail = Some("Retry 2 of 5".to_string());
    store.session.status_retry = Some(SessionRetry {
        kind: "attempt".to_string(),
        attempt: Some(9),
        max: Some(9),
        label: Some("Retrying (2/5)".to_string()),
    });
    store.session.status_until = Some(7_000.0);
    let (rows, _) = draw(&store, Instant::now(), 80, 0.0, true);
    assert_eq!(rows[1], "◐ Retrying (2/5) in 7s… · esc cancel");
    let (rows, _) = draw(&store, Instant::now(), 80, 6_500.0, true);
    assert_eq!(rows[1], "◐ Retrying (2/5) in 1s… · esc cancel");
    let (rows, _) = draw(&store, Instant::now(), 80, 8_000.0, true);
    assert_eq!(rows[1], "◐ Retrying (2/5)… · esc cancel");
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 6_500.0);
    // 500 ms to the next whole second of the countdown.
    let mut still = ctx;
    still.reduced_motion = true;
    assert_eq!(
        WorkingRow.next_frame_in(&still, &ViewState::new()),
        Some(Duration::from_millis(500))
    );
}

#[test]
fn offline_retry_is_a_static_failed_row() {
    let mut store = Store::new();
    store.session.status = SessionStatus::Retrying;
    store.session.status_detail =
        Some("Retry failed after 3 attempts: fetch failed (ENOTFOUND)".to_string());
    store.session.status_retry = Some(SessionRetry {
        kind: "offline".to_string(),
        attempt: Some(3),
        max: None,
        label: Some("Retry failed after 3 attempts: fetch failed (ENOTFOUND)".to_string()),
    });
    store.session.status_until = Some(42_000.0);
    let (rows, _) = draw(&store, Instant::now(), 120, 0.0, false);
    assert_eq!(
        rows[1],
        "✗ ◆ Retry failed after 3 attempts: fetch failed (ENOTFOUND) - trying again in 42s · esc cancel"
    );
}

#[test]
fn rate_limit_cooldown_is_a_cancellable_retry_with_one_clock() {
    let (mut store, now) = working_store(5);
    store.session.status = SessionStatus::Retrying;
    store.session.status_detail = Some("Waiting out openai rate limit".to_string());
    store.session.status_retry = Some(SessionRetry {
        kind: "cooldown".to_string(),
        attempt: None,
        max: None,
        label: Some("Waiting out openai rate limit".to_string()),
    });
    store.session.status_until = Some(30_000.0);
    let (rows, _) = draw(&store, now, 100, 0.0, true);
    assert_eq!(
        rows[1],
        "◐ Waiting out openai rate limit (30s) · esc cancel"
    );
    let (rows, _) = draw(&store, now, 100, 29_500.0, true);
    assert_eq!(rows[1], "◐ Waiting out openai rate limit (1s) · esc cancel");
}

#[test]
fn compaction_line_and_progress() {
    let mut store = Store::new();
    store.session.status = SessionStatus::Compacting;
    let (rows, _) = draw(&store, Instant::now(), 80, 0.0, true);
    assert_eq!(rows[1], "◐ Compacting context… · esc cancel");
    store.status.compaction = Some(CompactionInfo {
        reason: CompactionReason::Overflow,
        elapsed_ms: 65_000.0,
        received_chars: 8_000,
    });
    let (rows, _) = draw(&store, Instant::now(), 120, 0.0, true);
    assert_eq!(
        rows[1],
        "◐ Context overflow detected, Auto-compacting… 1m05s · ~3.2k tokens received · esc cancel"
    );
}

#[test]
fn the_phase_line_names_waiting_work_and_the_job_clock() {
    let mut store = Store::new();
    store.session.phase = Some(Phase::Waiting(PhaseWaiting {
        agents: 4,
        queued: 0,
        bash: 1,
        external: 0,
        names: Some(PhaseNames {
            agents: vec!["fix report".to_string(), "lock status".to_string()],
            bash: Vec::new(),
        }),
        words: Some("Waiting on 4 agents (fix report, lock status) · 1 bash".to_string()),
    }));
    store.session.job_started_at = Some(1_000.0);
    let (rows, height) = phase_rows(&store, 100, 243_000.0, true);
    assert_eq!(height, 2, "a row of its own, after a blank one");
    assert_eq!(
        rows,
        [
            "",
            " ◐ Waiting on 4 agents (fix report, lock status) · 1 bash (4m02s)"
        ]
    );
    store.session.phase = Some(Phase::Scheduled(PhaseScheduled {
        timers: 1,
        id: "t1".to_string(),
        due_at: Some(300_000.0),
        label: Some("deploy".to_string()),
        words: Some("Waiting for deploy · timer t1".to_string()),
    }));
    let (rows, _) = phase_rows(&store, 100, 0.0, false);
    assert!(
        rows[1].starts_with(" ◇ Waiting for deploy · timer t1 · in 5m"),
        "{:?}",
        rows[1]
    );
    // Narrow: cut with an ellipsis, never wider than the row.
    let (rows, _) = phase_rows(&store, 20, 0.0, true);
    assert!(
        rows[1].ends_with('…') && str_width(&rows[1]) <= 20,
        "{:?}",
        rows[1]
    );
}

/// The rows `WorkingRow` draws at `width` (trailing blanks cut), and the rows it takes.
fn phase_rows(store: &Store, width: u16, wall_ms: f64, reduce: bool) -> (Vec<String>, u16) {
    let theme = theme();
    let mut ctx = Ctx::new(store, &theme, Instant::now(), wall_ms);
    ctx.reduced_motion = reduce;
    let height = WorkingRow.desired_height(&ctx, width);
    let area = Rect::new(0, 0, width, height);
    let mut buf = Buffer::empty(area);
    WorkingRow.render(&ctx, area, &mut buf, &mut ViewState::new());
    let rows = (0..height)
        .map(|y| {
            let mut row = String::new();
            let mut x = 0;
            while x < width {
                let symbol = buf[(x, y)].symbol();
                row.push_str(symbol);
                x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
            }
            row.trim_end().to_string()
        })
        .collect();
    (rows, height)
}

#[test]
fn the_phase_line_leaves_the_editor_border_to_its_label() {
    let mut store = Store::new();
    store.session.phase = Some(Phase::Waiting(PhaseWaiting {
        agents: 2,
        queued: 0,
        bash: 0,
        external: 0,
        names: None,
        words: Some("Waiting on 2 agents".to_string()),
    }));
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    assert!(!is_active(&ctx));
    assert!(border(&ctx, 60, 0).is_none());
    // A run of the session's own takes the border, and the phase line's row goes away.
    let (mut store, now) = working_store(3);
    store.session.phase = Some(Phase::Waiting(PhaseWaiting {
        agents: 2,
        queued: 0,
        bash: 0,
        external: 0,
        names: None,
        words: Some("Waiting on 2 agents".to_string()),
    }));
    let ctx = Ctx::new(&store, &theme, now, 0.0);
    assert!(is_active(&ctx));
    assert_eq!(WorkingRow.desired_height(&ctx, 60), 0);
}

/// The border line `top_border` makes, as text.
fn border(ctx: &Ctx<'_>, width: usize, hidden: usize) -> Option<String> {
    top_border(ctx, width, hidden, Style::default()).map(|spans| {
        let text: String = spans.iter().map(|span| span.content.as_ref()).collect();
        assert_eq!(str_width(&text), width, "{text:?}");
        text
    })
}

#[test]
fn the_status_sits_in_the_rule_and_shrinks_to_the_spinner_alone() {
    let (mut store, now) = working_store(12);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: Some("Reading src/app.ts".to_string()),
        words: Some("Reading src/app.ts".to_string()),
    }));
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, now, 280.0);
    let frame = glyphs::set().spinner[2];
    let wide = border(&ctx, 50, 0).unwrap_or_default();
    assert!(
        wide.starts_with(&format!("── {frame} Reading src/app.ts (12s) ─")),
        "{wide:?}"
    );
    // Too narrow for the label: the status is cut, the clock kept; then the spinner alone in the rule.
    let medium = border(&ctx, 20, 0).unwrap_or_default();
    assert!(
        medium.starts_with(&format!("── {frame} ")) && medium.contains("(12s)"),
        "{medium:?}"
    );
    // Three columns: a short lead, then the spinner (`renderTopBorder`'s last branch).
    assert_eq!(border(&ctx, 3, 0), Some(format!("──{frame}")));
    assert!(border(&ctx, 0, 0).is_none());
    // Idle: the plain rule draws.
    let idle = Store::new();
    assert!(border(&Ctx::new(&idle, &theme, now, 0.0), 50, 0).is_none());
}

#[test]
fn hidden_rows_show_as_an_overflow_label_that_keeps_the_spinner() {
    let (mut store, now) = working_store(12);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: Some("Reading src/app.ts".to_string()),
        words: Some("Reading src/app.ts".to_string()),
    }));
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, now, 280.0);
    let roomy = border(&ctx, 80, 3).unwrap_or_default();
    assert!(
        roomy.contains("(12s)") && roomy.contains(" ↑ 3 more "),
        "{roomy:?}"
    );
    // The label is centred in the rule.
    let at = roomy
        .find(" ↑ 3 more ")
        .map(|byte| str_width(&roomy[..byte]));
    assert_eq!(at, Some((80 - 10) / 2));
    // No room for both: the status shrinks to the spinner so the label still shows.
    let tight = border(&ctx, 32, 3).unwrap_or_default();
    assert!(
        tight.contains(" ↑ 3 more ") && !tight.contains("Reading"),
        "{tight:?}"
    );
    let frame = glyphs::set().spinner[2];
    assert!(tight.starts_with(&format!("── {frame} ─")), "{tight:?}");
}

#[test]
fn an_idle_row_takes_no_space_and_asks_for_no_frame() {
    let store = Store::new();
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    assert_eq!(WorkingRow.desired_height(&ctx, 80), 0);
    assert_eq!(WorkingRow.next_frame_in(&ctx, &ViewState::new()), None);
}

#[test]
fn wide_characters_in_the_detail_are_cut_by_cells() {
    let (mut store, now) = working_store(1);
    store.session.phase = Some(Phase::Working(PhaseWorking {
        activity: Some("日本語のファイルを読み込んでいます 🦀🦀🦀".to_string()),
        words: Some("日本語のファイルを読み込んでいます 🦀🦀🦀".to_string()),
    }));
    for width in [10u16, 17, 33, 60] {
        let row = &draw(&store, now, width, 400.0, true).0[1];
        assert!(str_width(row) <= usize::from(width), "{width}: {row:?}");
    }
}

#[test]
fn the_turn_line_prints_the_hosts_text_and_warns_while_items_stay_open() {
    let store = Store::new();
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let text = "✻ Worked 4m02s · 7 tools · 1 item still open";
    let plain = |line: &Line<'_>| {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>()
    };
    let dim = turn_line(&ctx, text, false, 80);
    assert_eq!(plain(&dim), format!(" {text}"));
    assert_eq!(dim.spans[1].style, theme.style(Token::Dim));
    let open = turn_line(&ctx, text, true, 80);
    assert_eq!(open.spans[1].style, theme.style(Token::Warning));
}

#[test]
fn live_wait_started_at_overrides_stale_job_started_at_for_phase_clock() {
    let mut store = Store::new();
    let started = store.now;
    store.session.phase = Some(Phase::Waiting(PhaseWaiting {
        agents: 1,
        queued: 0,
        bash: 0,
        external: 0,
        names: None,
        words: Some("Waiting on 1 agent".to_string()),
    }));
    // 14h32m stale job_started_at on the wire, but live wait started at `started`.
    let now_ms = 1_700_000_000_000.0;
    store.session.job_started_at = Some(now_ms - 14.0 * 3600.0 * 1_000.0 - 32.0 * 60.0 * 1_000.0);
    store.session.wait_started_at = Some(started);
    let (rows_0, _) = draw(&store, started, 80, now_ms, true);
    assert_eq!(rows_0[1], "◐ Waiting on 1 agent (0s)");
    let (rows_5, _) = draw(
        &store,
        started + Duration::from_secs(5),
        80,
        now_ms + 5_000.0,
        true,
    );
    assert_eq!(rows_5[1], "◐ Waiting on 1 agent (5s)");
}

fn checklist_step(id: &str, label: &str, state: UiState) -> crate::protocol::ChecklistItem {
    crate::protocol::ChecklistItem {
        id: id.to_string(),
        label: label.to_string(),
        state,
        kind: crate::protocol::ChecklistKind::Step,
        detail: None,
        started_at: None,
    }
}

/// The checklist has a title and its rows; the run's action and clock are in the editor border only.
#[test]
fn a_live_checklist_has_a_title_and_leaves_the_status_to_the_border() {
    let (mut store, now) = working_store(7);
    store.session.footer.state.checklist = vec![
        checklist_step("T1", "Inspect modules", UiState::Done),
        checklist_step("T2", "Run release gates", UiState::Running),
        checklist_step("T3", "Dropped idea", UiState::Stopped),
    ];
    let theme = theme();
    let mut ctx = Ctx::new(&store, &theme, now, 0.0);
    ctx.reduced_motion = true;
    let width = 60;
    let height = WorkingRow.desired_height(&ctx, width);
    assert_eq!(height, 4, "one header row and three item rows");
    let area = Rect::new(0, 0, width, height);
    let mut buf = Buffer::empty(area);
    WorkingRow.render(&ctx, area, &mut buf, &mut ViewState::new());
    let rows: Vec<String> = (0..height)
        .map(|y| {
            (0..width)
                .map(|x| buf[(x, y)].symbol().to_string())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect();
    // The stopped row counts in no denominator.
    assert_eq!(rows[0], " Plan 1/2 ▰▰▰▰▰▱▱▱");
    assert_eq!(rows[1], " ✓ Inspect modules");
    assert_eq!(rows[2], " ◐ Run release gates");
    assert_eq!(rows[3], " ⊘ Dropped idea");
    // The action and the clock show once, in the border.
    let all = rows.join("\n");
    assert!(!all.contains("7s"), "{all}");
    assert!(is_active(&ctx));
    let status = border(&ctx, 60, 0).expect("the run's status");
    assert!(
        status.contains("Working") && status.contains("7s"),
        "{status}"
    );

    // A running tool names itself in the border too, and the title stays as it is.
    store.status.working_message = Some("Running command".to_string());
    let mut ctx = Ctx::new(&store, &theme, now, 0.0);
    ctx.reduced_motion = true;
    let status = border(&ctx, 60, 0).expect("the run's status");
    assert!(status.contains("Running command"), "{status}");
    let line = checklist_header(&ctx, None, 59);
    let text: String = line
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect();
    assert_eq!(text, "Plan 1/2 ▰▰▰▰▰▱▱▱");
}

/// Without words from the host, the border counts several running tools rather than naming one of them.
#[test]
fn several_running_tools_are_counted_when_the_host_sends_no_words() {
    use crate::store::transcript::{CellBody, CellId, SortKey};
    let (mut store, now) = working_store(12);
    let mut run = |id: &str, at: u64| {
        let tool = serde_json::from_value(serde_json::json!({
            "toolCallId": id, "toolName": "bash", "status": "running", "startedAt": 1.0, "text": ""
        }))
        .unwrap_or_else(|error| panic!("{error}"));
        store.transcript.upsert(
            CellId::Tool(id.to_string()),
            SortKey::activity(at),
            CellBody::Tool(Box::new(tool)),
        );
        draw(&store, now, 80, 280.0, true).0[1].clone()
    };
    assert_eq!(run("a", 1), "◐ Running command · 1 tool (12s)");
    assert_eq!(run("b", 2), "◐ Working · 2 tools (12s)");
}

/// A plan above the editor does not change what the border says about the running tools, one or several, whether or
/// not rows below the editor list live agents.
#[test]
fn a_plan_does_not_change_the_borders_words() {
    use crate::protocol::{AgentRow, AgentRowState, AgentsWidget, HostWidgets};
    use crate::store::transcript::{CellBody, CellId, SortKey};
    for (agents, one) in [
        (false, "◐ Running command · 1 tool (12s)"),
        (true, "◐ Working · 1 tool (12s)"),
    ] {
        let (mut store, now) = working_store(12);
        if agents {
            store.status.apply_structured_widgets(HostWidgets {
                agents: Some(AgentsWidget {
                    rows: vec![AgentRow {
                        id: "a".into(),
                        name: "a".into(),
                        state: AgentRowState::Running,
                        ..AgentRow::default()
                    }],
                    ..AgentsWidget::default()
                }),
                delivery: None,
            });
        }
        for (id, at, words) in [("t1", 1, one), ("t2", 2, "◐ Working · 2 tools (12s)")] {
            let tool = serde_json::from_value(serde_json::json!({
                "toolCallId": id, "toolName": "bash", "status": "running", "startedAt": 1.0, "text": ""
            }))
            .unwrap_or_else(|error| panic!("{error}"));
            store.transcript.upsert(
                CellId::Tool(id.to_string()),
                SortKey::activity(at),
                CellBody::Tool(Box::new(tool)),
            );
            for plan in [false, true] {
                store.session.footer.state.checklist = if plan {
                    vec![checklist_step("s", "Fix the parser", UiState::Running)]
                } else {
                    Vec::new()
                };
                let screen = draw(&store, now, 80, 280.0, true).0.join("\n");
                assert!(
                    screen.contains(words),
                    "agents {agents}, plan {plan}, {id}: {screen}"
                );
            }
        }
    }
}

#[test]
fn live_agent_rows_below_collapse_the_border_to_a_summary() {
    use crate::protocol::{AgentRow, AgentRowState, AgentsWidget, HostWidgets};
    let (mut store, now) = working_store(12);
    let (rows, _) = draw(&store, now, 80, 280.0, true);
    assert_eq!(rows[1], "◐ Working (12s)");
    let agent = |id: &str, state| AgentRow {
        id: id.into(),
        name: id.into(),
        state,
        detail: Some("Reading src/footer.rs".into()),
        ..AgentRow::default()
    };
    store.status.apply_structured_widgets(HostWidgets {
        agents: Some(AgentsWidget {
            rows: vec![
                agent("a", AgentRowState::Running),
                agent("b", AgentRowState::Waiting),
                agent("c", AgentRowState::Done),
            ],
            ..AgentsWidget::default()
        }),
        delivery: None,
    });
    // The main run only waits on its model: the border says on whom, and the rows below count them.
    let (rows, _) = draw(&store, now, 80, 280.0, true);
    assert_eq!(rows[1], "◐ Waiting on agents (12s)");
    store.status.working_message = Some(MODEL_WAIT.to_string());
    store.session.footer.state.checklist = vec![crate::protocol::ChecklistItem {
        kind: crate::protocol::ChecklistKind::Subagent,
        ..checklist_step("a", "a", UiState::Running)
    }];
    let (rows, _) = draw(&store, now, 80, 280.0, true);
    assert_eq!(rows[1], "◐ Waiting on agents (12s)");
    assert!(!rows.join("\n").contains("0/1"), "{rows:?}");
    // A named action of the main run keeps its words; the agents widget lists the agents.
    store.status.working_message = Some("Running command".to_string());
    let (rows, _) = draw(&store, now, 80, 280.0, true);
    assert_eq!(rows[1], "◐ Running command (12s)");
    store.status.working_message = None;
    store.session.footer.state.checklist.clear();
    // Rows that are all settled list nothing live: the border keeps its own words.
    store.status.apply_structured_widgets(HostWidgets {
        agents: Some(AgentsWidget {
            rows: vec![agent("c", AgentRowState::Done)],
            ..AgentsWidget::default()
        }),
        delivery: None,
    });
    let (rows, _) = draw(&store, now, 80, 280.0, true);
    assert_eq!(rows[1], "◐ Working (12s)");
}

#[test]
fn a_plan_without_room_folds_to_one_line_with_the_running_step() {
    let (mut store, now) = working_store(12);
    store.session.footer.state.checklist = vec![
        checklist_step("a", "Read", UiState::Done),
        checklist_step("b", "Fix the parser", UiState::Running),
        checklist_step("c", "Test", UiState::Pending),
        checklist_step("d", "Ship", UiState::Pending),
    ];
    let theme = theme();
    let ctx = Ctx::new(&store, &theme, now, 280.0);
    assert_eq!(WorkingRow.fitted_height(&ctx, 80, 5, 5), 5);
    assert_eq!(WorkingRow.fitted_height(&ctx, 80, 4, 4), 1);
    // Rows are left, but the plan would take them from the transcript.
    assert_eq!(WorkingRow.fitted_height(&ctx, 80, 9, 4), 1);
    assert_eq!(WorkingRow.fitted_height(&ctx, 80, 0, 0), 0);
    let area = Rect::new(0, 0, 80, 1);
    let mut buf = Buffer::empty(area);
    WorkingRow.render(&ctx, area, &mut buf, &mut ViewState::new());
    let row: String = (0..80).map(|x| buf[(x, 0)].symbol()).collect();
    assert!(row.starts_with(" Plan 1/4 "), "{row:?}");
    assert!(row.trim_end().ends_with(" · Fix the parser"), "{row:?}");
}

// ---- B650: progress bar, check-off flash, freeze ----

fn steps_store(states: &[UiState]) -> Store {
    let mut store = Store::new();
    store.session.streaming = true;
    store.session.footer.state.checklist = states
        .iter()
        .enumerate()
        .map(|(n, state)| crate::protocol::ChecklistItem {
            id: format!("T{n}"),
            label: format!("Step {n}"),
            state: state.clone(),
            kind: crate::protocol::ChecklistKind::Step,
            detail: None,
            started_at: None,
        })
        .collect();
    store
}

fn bar_text(ctx: &Ctx<'_>) -> String {
    let items = tree::checklist_items(ctx);
    tree::progress_bar(ctx, &items)
        .iter()
        .map(|span| span.content.as_ref())
        .collect()
}

#[test]
fn the_progress_bar_fills_with_done_steps_and_marks_the_active_one() {
    let theme = theme();
    let store = steps_store(&[
        UiState::Done,
        UiState::Done,
        UiState::Running,
        UiState::Pending,
    ]);
    let mut ctx = Ctx::new(&store, &theme, Instant::now(), 1000.0);
    ctx.reduced_motion = true;
    assert_eq!(bar_text(&ctx), "▰▰▰▰▰▱▱▱");
    let items = tree::checklist_items(&ctx);
    let spans = tree::progress_bar(&ctx, &items);
    let success = theme.style(Token::Success).fg;
    assert_eq!(
        spans[3].style.fg, success,
        "filled cells take the success colour"
    );
    assert_eq!(
        spans[4].style.fg,
        theme.style(Token::Running).fg,
        "the active cell takes the running colour"
    );
    assert_eq!(
        spans[5].style.fg,
        theme.style(Token::Dim).fg,
        "the rest is dim"
    );
}

#[test]
fn the_active_cell_pulses_between_beats_when_motion_is_on() {
    let theme = theme();
    let store = steps_store(&[UiState::Running, UiState::Pending]);
    let at = |ms: f64| {
        let ctx = Ctx::new(&store, &theme, Instant::now(), ms);
        let items = tree::checklist_items(&ctx);
        tree::progress_bar(&ctx, &items)[0].style.add_modifier
    };
    assert_ne!(at(0.0), at(600.0), "bright and dim halves differ");
}

#[test]
fn a_step_turning_done_flashes_then_settles_to_the_done_style() {
    let theme = theme();
    let mut store = steps_store(&[UiState::Running, UiState::Pending]);
    let area = Rect::new(0, 0, 40, 2);
    let draw_at = |store: &Store, ms: f64| {
        let ctx = Ctx::new(store, &theme, Instant::now(), ms);
        let mut buf = Buffer::empty(area);
        tree::render(&ctx, area, &mut buf);
        (
            buf[(1, 0)].clone(),
            buf[(3, 0)].clone(),
            tree::next_frame_in(&ctx),
        )
    };
    let (mark, _, _) = draw_at(&store, 1000.0);
    assert_eq!(mark.symbol(), "◐");
    store.session.footer.state.checklist[0].state = UiState::Done;
    let (mark, label, next) = draw_at(&store, 1100.0);
    assert_eq!(mark.symbol(), "✓");
    assert_eq!(mark.fg, theme.style(Token::Success).fg.unwrap_or_default());
    assert!(
        mark.modifier.contains(ratatui::style::Modifier::BOLD),
        "bright at first"
    );
    assert_eq!(label.fg, theme.style(Token::Success).fg.unwrap_or_default());
    assert!(
        next.is_some_and(|wait| wait <= Duration::from_millis(50)),
        "a frame is scheduled while it settles"
    );
    let (mark, _, _) = draw_at(&store, 1400.0);
    assert!(
        !mark.modifier.contains(ratatui::style::Modifier::BOLD),
        "settling: not bold"
    );
    let (mark, label, next) = draw_at(&store, 1800.0);
    assert_eq!(
        label.fg,
        theme.style(Token::Dim).fg.unwrap_or_default(),
        "settled to the done label"
    );
    assert_eq!(mark.fg, theme.style(Token::Success).fg.unwrap_or_default());
    assert!(next.is_none(), "no frame once settled: {next:?}");
}

#[test]
fn reduced_motion_and_an_unfocused_terminal_freeze_the_dock() {
    let theme = theme();
    for freeze in ["reduced", "unfocused"] {
        let mut store = steps_store(&[UiState::Running, UiState::Pending]);
        let area = Rect::new(0, 0, 40, 2);
        let paint = |store: &Store, ms: f64| {
            let mut ctx = Ctx::new(store, &theme, Instant::now(), ms);
            if freeze == "reduced" {
                ctx.reduced_motion = true;
            } else {
                ctx.focused = false;
            }
            let mut buf = Buffer::empty(area);
            tree::render(&ctx, area, &mut buf);
            (buf, tree::next_frame_in(&ctx), bar_text(&ctx))
        };
        let (before, _, _) = paint(&store, 1000.0);
        store.session.footer.state.checklist[0].state = UiState::Done;
        let (flash, next, _) = paint(&store, 1100.0);
        assert!(
            next.is_none(),
            "{freeze}: no wakeup for a flash or pulse: {next:?}"
        );
        assert!(
            !flash[(1, 0)]
                .modifier
                .contains(ratatui::style::Modifier::BOLD),
            "{freeze}: no flash"
        );
        assert_eq!(flash[(1, 0)].symbol(), "✓");
        let (a, _, _) = paint(&store, 1000.0);
        let (b, _, _) = paint(&store, 1500.0);
        assert_eq!(a, b, "{freeze}: static across beats");
        assert_eq!(before[(1, 0)].symbol(), "◐");
    }
}

#[test]
fn streaming_tool_call_and_stalled_cancel_indication_replace_generic_model_wait() {
    let (mut store, now) = working_store(18);
    store.status.working_message = Some("Waiting for model".to_string());
    let snap: crate::protocol::HostFrame = serde_json::from_value(serde_json::json!({
        "type": "snapshot",
        "protocolVersion": 1,
        "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": 1 },
        "at": 0,
        "snapshot": {
            "sessionId": "s1",
            "streaming": true,
            "steering": [],
            "followUp": [],
            "receipts": [],
            "capabilities": ["prompt"],
            "messages": [
                { "id": "u1", "role": "user", "text": "fix it", "complete": true, "order": 1,
                  "content": [{ "id": "bu", "type": "text", "text": "fix it" }] },
                { "id": "a1", "role": "assistant", "text": "", "complete": false, "order": 2,
                  "content": [{ "id": "bt", "type": "toolCall", "toolCallId": "tc1", "name": "edit",
                                "arguments": { "path": "src/main.rs", "oldText": "a", "newText": "b" } }] }
            ],
            "tools": []
        }
    }))
    .expect("snapshot");
    crate::store::reduce(&mut store, crate::store::Action::Host(snap));
    store.session.host_heard = Some(now);
    let (rows, _) = draw(&store, now, 100, 400.0, true);
    assert!(
        rows[1].contains("Preparing edit") && rows[1].contains("tok"),
        "expected live tool-call preparation instead of generic Waiting for model: {:?}",
        rows[1]
    );
}
