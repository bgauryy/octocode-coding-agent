use std::time::Duration;

use ratatui::Terminal;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde_json::json;

use super::*;
use crate::protocol::{ClientFrame, decode_host_line};

fn host(value: serde_json::Value) -> Action {
    match decode_host_line(&value.to_string()) {
        Ok(frame) => Action::Host(frame),
        Err(error) => panic!("frame did not decode: {error}"),
    }
}

fn demo_client() -> Client {
    let mut store = Store::new();
    store.app.demo = true;
    let mut client = Client::new(store, ColorMode::TrueColor, None);
    client.apply(demo::initial_actions());
    // The startup effects (the file index of the demo's folder) are not under test.
    client.effects.clear();
    client
}

/// The draw clocks under paused tokio time: the monotonic instant and the wall clock move with `advance`, as the
/// loop's `Instant::now()` and `wall_ms()` move in real time.
struct Clock {
    start: Instant,
    paused: tokio::time::Instant,
    wall: f64,
}

impl Clock {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            paused: tokio::time::Instant::now(),
            // A whole second, so the shared decoration grid starts on a step.
            wall: 1_700_000_000_000.0,
        }
    }

    fn now(&self) -> (Instant, f64) {
        let elapsed = tokio::time::Instant::now() - self.paused;
        (
            self.start + elapsed,
            self.wall + elapsed.as_secs_f64() * 1000.0,
        )
    }
}

/// Mirrors the loop's scheduling over `span` of paused time: every draw notification draws the whole UI on a
/// `TestBackend` and asks for the next frame as `run` does. Returns how many draws happened and the effects the
/// draws produced.
async fn pump(
    client: &mut Client,
    clock: &Clock,
    terminal: &mut Terminal<TestBackend>,
    frames: &FrameRequester,
    draws: &mut mpsc::Receiver<()>,
    span: Duration,
) -> (usize, Vec<Effect>) {
    let deadline = tokio::time::Instant::now() + span;
    let mut count = 0;
    let mut effects = Vec::new();
    loop {
        let wait = tokio::time::timeout_at(deadline, draws.recv()).await;
        let Ok(Some(())) = wait else {
            return (count, effects);
        };
        count += 1;
        let (now, wall) = clock.now();
        client.due_resize(now);
        let mut drawn = Drawn::default();
        let _ = terminal.draw(|frame| drawn = client.render(frame, now, wall));
        effects.append(&mut client.effects);
        client.request_after_draw(frames, &drawn, now);
        if let Some(delay) = client.decor.next_in(now) {
            frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
        }
    }
}

fn event(sequence: u64, event: serde_json::Value) -> Action {
    host(json!({ "type": "event", "protocolVersion": 1,
        "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": sequence }, "at": 0,
        "event": event }))
}

/// An idle client draws once for a panel it opened: that one frame tells the host the panel's size, and so does the one
/// frame after a resize.
#[test]
fn one_draw_tells_the_host_a_panels_size() {
    let mut client = demo_client();
    client.apply(vec![host(
        json!({ "type": "panel.open", "id": "p1", "title": "Gallery", "lines": [] }),
    )]);
    client.effects.clear();
    let sizes = |client: &mut Client, width: u16| -> usize {
        let mut terminal = Terminal::new(TestBackend::new(width, 32)).unwrap();
        let _ = terminal.draw(|frame| {
            client.render(frame, Instant::now(), 0.0);
        });
        std::mem::take(&mut client.effects)
            .iter()
            .filter(|effect| matches!(effect, Effect::Send(ClientFrame::PanelSize { .. })))
            .count()
    };
    assert_eq!(sizes(&mut client, 100), 1, "on open");
    assert_eq!(sizes(&mut client, 100), 0, "unchanged");
    assert_eq!(sizes(&mut client, 70), 1, "on resize");
}

#[tokio::test(start_paused = true)]
async fn the_assembled_ui_sleeps_when_idle_and_wakes_only_while_something_moves() {
    let clock = Clock::new();
    let mut client = demo_client();
    let mut terminal = Terminal::new(TestBackend::new(100, 32)).unwrap();
    let (frames, mut draws) = FrameRequester::start();
    let span = |seconds| Duration::from_secs(seconds);
    frames.schedule_frame();
    // Idle: the first frame, then nothing for a minute.
    let (idle, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        span(60),
    )
    .await;
    assert_eq!(idle, 1, "an idle screen draws once and sleeps");

    // A run animates the working row: frames keep coming, but no faster than its spinner family's step (80 ms at most).
    let (now, _) = clock.now();
    let batch = client.batch(
        vec![event(1, json!({ "type": "run.started", "runId": "r" }))],
        Vec::new(),
        now,
    );
    assert!(batch.stream, "host frames draw on the streaming cadence");
    frames.schedule_frame();
    let (running, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        span(4),
    )
    .await;
    assert!(
        (18..=52).contains(&running),
        "the working row steps no faster than its family's 80 ms: {running} draws in 4 s"
    );

    // Unfocused, decoration freezes to the still mark; only the run clock ticks (~1 Hz).
    let (now, _) = clock.now();
    client.batch(Vec::new(), vec![Event::FocusLost], now);
    frames.schedule_frame();
    let (unfocused, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        span(4),
    )
    .await;
    assert!(
        (3..=6).contains(&unfocused),
        "unfocused decoration freezes so only the 1 Hz clock draws: {unfocused} draws in 4 s"
    );

    // Reduced motion: decoration holds still; only the clocks tick, about once a second.
    let (now, _) = clock.now();
    client.batch(Vec::new(), vec![Event::FocusGained], now);
    client.store.session.meta.settings.reduced_motion = true;
    frames.schedule_frame();
    let (reduced, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        span(4),
    )
    .await;
    assert!(
        (3..=7).contains(&reduced),
        "with reduced motion only the clock ticks: {reduced} draws in 4 s"
    );

    // The run settles: idle again, nothing more for a minute.
    let (now, _) = clock.now();
    client.batch(
        vec![event(
            2,
            json!({ "type": "run.settled", "runId": "r", "aborted": false }),
        )],
        Vec::new(),
        now,
    );
    frames.schedule_frame();
    let (after, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        span(60),
    )
    .await;
    assert_eq!(after, 1, "a settled run leaves an idle screen");
}

#[tokio::test(start_paused = true)]
async fn a_dialog_deadline_answers_from_the_draw_without_input() {
    let clock = Clock::new();
    let mut client = demo_client();
    client.apply(vec![host(json!({ "type": "ui.request", "request": {
        "type": "extension_ui_request", "id": "c1", "method": "confirm",
        "title": "Continue?", "message": "m", "timeout": 1000 } }))]);
    let mut terminal = Terminal::new(TestBackend::new(90, 30)).unwrap();
    let (frames, mut draws) = FrameRequester::start();
    frames.schedule_frame();
    let (_, early) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        Duration::from_millis(200),
    )
    .await;
    assert!(early.is_empty());
    assert!(client.store.overlay.ui_request("c1").is_some());
    // The layer asks for the wake-up at its deadline; the draw then ticks it and it answers No, unprompted.
    let (_, effects) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        Duration::from_secs(3),
    )
    .await;
    let answers: Vec<_> = effects
        .into_iter()
        .filter_map(|effect| match effect {
            Effect::Send(ClientFrame::UiResponse { response }) => Some(response),
            _ => None,
        })
        .collect();
    assert_eq!(answers.len(), 1, "one answer at the deadline");
    assert_eq!(answers[0].id, "c1");
    assert_eq!(
        answers[0].answer,
        crate::protocol::UiAnswer::Confirmed(false),
        "a timeout answers No"
    );
    assert!(client.store.overlay.ui_request("c1").is_none());
}

#[test]
fn keys_send_keypress_activity_at_most_once_a_second() {
    let mut client = demo_client();
    client.store.session.link = crate::store::Link::Connected;
    let key = || Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
    let t0 = Instant::now();
    let count = |client: &mut Client| {
        client
            .effects
            .drain(..)
            .filter(|effect| matches!(effect, Effect::Send(ClientFrame::KeypressActivity)))
            .count()
    };
    client.batch(Vec::new(), vec![key(), key()], t0);
    assert_eq!(count(&mut client), 1);
    client.batch(Vec::new(), vec![key()], t0 + Duration::from_millis(400));
    assert_eq!(count(&mut client), 0);
    client.batch(Vec::new(), vec![key()], t0 + Duration::from_millis(1100));
    assert_eq!(count(&mut client), 1);
}

#[test]
fn the_host_theme_and_colour_mode_rebuild_the_theme() {
    let mut client = demo_client();
    let before = client.theme.fg(crate::theme::Token::Accent);
    let mut meta = json!({ "type": "host.meta", "protocol": 2, "version": "1", "cwd": "/w",
        "theme": { "name": "custom", "appearance": "dark", "colors": {} },
        "terminal": { "colorMode": "256color" } });
    let mut colors = serde_json::Map::new();
    for token in crate::theme::Token::ALL {
        colors.insert(token.name().to_string(), json!("#102030"));
    }
    meta["theme"]["colors"] = serde_json::Value::Object(colors);
    client.apply(vec![host(meta)]);
    assert_eq!(client.theme.name, "custom");
    assert_ne!(client.theme.fg(crate::theme::Token::Accent), before);
    assert_eq!(client.theme.mode, ColorMode::Ansi256);
}

/// The e2e run submitted a prompt while scrolled up and the reply streamed out of view (`↓ New output · 38 rows
/// below`): sending a line goes back to the newest output.
#[test]
fn sending_a_line_jumps_back_to_the_newest_output() {
    let mut client = demo_client();
    let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
    let t0 = Instant::now();
    let at = |seconds: u64| t0 + Duration::from_secs(seconds);
    let key = |code: KeyCode| Event::Key(KeyEvent::new(code, KeyModifiers::NONE));
    let mut draw = |client: &mut Client, now: Instant| {
        let _ = terminal.draw(|frame| {
            client.render(frame, now, 0.0);
        });
    };
    draw(&mut client, at(0));
    client.batch(Vec::new(), vec![key(KeyCode::PageUp)], at(1));
    draw(&mut client, at(1));
    assert!(
        !client.view.transcript.scroll.follow,
        "PageUp leaves the bottom"
    );
    // Keys a second apart: not a paste burst, so Enter sends.
    client.batch(Vec::new(), vec![key(KeyCode::Char('h'))], at(2));
    client.batch(Vec::new(), vec![key(KeyCode::Char('i'))], at(3));
    client.batch(Vec::new(), vec![key(KeyCode::Enter)], at(4));
    assert!(client.store.editor.is_empty(), "the line was sent");
    // Scroll requests apply at the next draw.
    draw(&mut client, at(4));
    assert!(client.view.transcript.scroll.follow);
}

/// Regular mode on a 20-row, 60-column terminal with a scrollback: the demo transcript, drawn through `inline::Inline`.
fn inline_demo() -> (Client, inline::Inline, vt100::Parser) {
    let mut client = demo_client();
    client.view.inline = Some(ui::inline::InlineView::default());
    client.apply(vec![Action::Resize { cols: 60, rows: 20 }]);
    let size = |value: u16| std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN);
    let mut parser = vt100::Parser::new(size(20), size(60), 10_000);
    parser.process(b"$ octocode --tui-mode regular\r\n");
    (client, inline::Inline::new(60, 20), parser)
}

fn inline_frame(
    client: &mut Client,
    inline: &mut inline::Inline,
    parser: &mut vt100::Parser,
    resized: Option<(u16, u16)>,
) {
    let (bytes, _) = inline.draw(client, resized, true, true, Instant::now(), wall_ms());
    parser.process(&bytes);
}

#[test]
fn regular_mode_writes_finished_cells_to_scrollback_once_below_the_shell_line() {
    let (mut client, mut inline, mut parser) = inline_demo();
    inline_frame(&mut client, &mut inline, &mut parser, None);
    inline_frame(&mut client, &mut inline, &mut parser, None);
    let lines = crate::terminal::inline::tests::all_lines(&mut parser);
    let text = lines.join("\n");
    assert!(!parser.screen().alternate_screen());
    assert_eq!(
        lines.first().map(String::as_str),
        Some("$ octocode --tui-mode regular")
    );
    assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
    assert!(parser.screen().scrollback() == 0);
    assert!(
        lines.len() > 20,
        "finished cells scrolled into scrollback: {text}"
    );
}

/// A reply streamed word by word with no newline (so no line is ever complete) shows each word in regular mode as
/// soon as the next frame draws, and none of it is committed to scrollback while it streams.
#[test]
fn regular_mode_shows_a_streaming_partial_line_live() {
    let (mut client, mut inline, mut parser) = inline_demo();
    inline_frame(&mut client, &mut inline, &mut parser, None);
    client.apply(vec![event(
        1,
        json!({ "type": "message.started", "message": {
            "id": "live", "role": "assistant", "text": "", "complete": false, "order": 900,
            "status": "streaming", "content": [{ "id": "c", "type": "text", "text": "" }] } }),
    )]);
    let mut sent = String::new();
    for index in 0..8 {
        let word = format!("zq{index} ");
        client.apply(vec![event(
            2 + index,
            json!({ "type": "message.delta", "messageId": "live", "delta": word,
                "block": { "index": 0, "length": sent.len() } }),
        )]);
        sent.push_str(&word);
        inline_frame(&mut client, &mut inline, &mut parser, None);
        let text = crate::terminal::inline::tests::all_lines(&mut parser).join("\n");
        assert!(
            text.contains(&format!("zq{index}")),
            "word {index} is on screen after its frame:\n{text}"
        );
    }
    let text = crate::terminal::inline::tests::all_lines(&mut parser).join("\n");
    assert_eq!(text.matches("zq0 ").count(), 1, "drawn once: {text}");
}

#[test]
fn regular_mode_replays_at_the_new_width_after_a_resize() {
    let (mut client, mut inline, mut parser) = inline_demo();
    inline_frame(&mut client, &mut inline, &mut parser, None);
    let size = |value: u16| std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN);
    parser.screen_mut().set_size(size(20), size(40));
    client.apply(vec![Action::Resize { cols: 40, rows: 20 }]);
    inline_frame(&mut client, &mut inline, &mut parser, Some((40, 20)));
    let lines = crate::terminal::inline::tests::all_lines(&mut parser);
    let text = lines.join("\n");
    assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
    assert!(
        lines.iter().all(|line| crate::text::str_width(line) <= 40),
        "{text}"
    );
}

#[test]
fn regular_mode_exit_keeps_the_transcript_and_erases_the_editor() {
    let (mut client, mut inline, mut parser) = inline_demo();
    inline_frame(&mut client, &mut inline, &mut parser, None);
    let before = crate::terminal::inline::tests::all_lines(&mut parser);
    let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
    parser.process(&bytes);
    let after = crate::terminal::inline::tests::all_lines(&mut parser);
    assert!(after.len() < before.len(), "the live area is gone");
    let text = after.join("\n");
    assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
    // The shell's prompt goes on the line after the transcript.
    let (row, col) = parser.screen().cursor_position();
    assert_eq!(col, 0);
    let below = parser
        .screen()
        .rows(0, 60)
        .skip(usize::from(row))
        .collect::<Vec<_>>();
    assert!(below.iter().all(|line| line.trim().is_empty()), "{below:?}");
}

#[test]
fn a_notice_draws_exactly_one_mark_through_the_regular_mode_path() {
    use crate::store::transcript::NoticeLevel;
    const MARKS: [char; 3] = ['▲', '✗', '✓'];
    let (mut client, mut inline, mut parser) = inline_demo();
    for (level, mark, text) in [
        (NoticeLevel::Warning, '▲', "disk is nearly full"),
        (NoticeLevel::Error, '✗', "server demo failed"),
        (NoticeLevel::Success, '✓', "reloaded 3 skills"),
    ] {
        client.store.transcript.push_notice(level, text);
        inline_frame(&mut client, &mut inline, &mut parser, None);
        let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
        parser.process(&bytes);
        let lines = crate::terminal::inline::tests::all_lines(&mut parser);
        let drawn: Vec<&String> = lines.iter().filter(|line| line.contains(text)).collect();
        assert_eq!(drawn.len(), 1, "{text} drawn once: {lines:?}");
        let row = drawn[0].trim_start();
        assert_eq!(row, format!("{mark} {text}"), "one mark, then the text");
        assert_eq!(
            row.chars().filter(|ch| MARKS.contains(ch)).count(),
            1,
            "{row}"
        );
        // A fresh screen per level keeps the next assertion about its own row.
        let (next, next_inline, next_parser) = inline_demo();
        (client, inline, parser) = (next, next_inline, next_parser);
    }
}

#[test]
fn the_exit_transcript_stacks_notices_without_blank_rows() {
    let mut client = demo_client();
    client
        .store
        .transcript
        .push_notice(crate::store::transcript::NoticeLevel::Info, "first notice");
    client
        .store
        .transcript
        .push_notice(crate::store::transcript::NoticeLevel::Info, "second notice");
    let text = exit_transcript(&client.store, &client.theme, 80);
    let rows: Vec<&str> = text.lines().collect();
    let Some(first) = rows.iter().position(|row| row.contains("first notice")) else {
        panic!("{text}");
    };
    assert!(rows[first + 1].contains("second notice"), "{text}");
    assert!(rows[first - 1].trim().is_empty(), "blank row above: {text}");
}

#[test]
fn the_exit_transcript_prints_the_visible_rows() {
    let client = demo_client();
    let text = exit_transcript(&client.store, &client.theme, 80);
    assert!(text.contains("Show me a tool card"), "{text}");
    assert!(text.contains("Demo transcript"), "{text}");
    assert!(!text.contains('\u{1b}'), "plain rows");
    assert!(!text.contains(EXIT_TRANSCRIPT_OMITTED));
}

#[test]
fn a_long_exit_transcript_keeps_its_last_4000_rows_after_a_marker() {
    let mut client = demo_client();
    let long = (0..5000)
        .map(|line| format!("line {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    client.apply(vec![event(
        1,
        json!({ "type": "message.started", "message": { "id": "long", "role": "user", "text": long,
            "complete": true, "order": 50, "content": [{ "id": "c", "type": "text", "text": long }] } }),
    )]);
    let text = exit_transcript(&client.store, &client.theme, 80);
    let rows: Vec<&str> = text.lines().collect();
    assert_eq!(rows.len(), EXIT_TRANSCRIPT_MAX_LINES + 1);
    assert_eq!(rows[0], EXIT_TRANSCRIPT_OMITTED);
    assert!(rows.iter().any(|row| row.contains("line 4999")));
    assert!(
        !rows.iter().any(|row| row.contains("Show me a tool card")),
        "the oldest rows are cut"
    );
}

#[test]
fn a_resize_applies_its_size_only_when_its_debounce_ran_out() {
    let mut client = demo_client();
    client.apply(vec![Action::Resize { cols: 80, rows: 24 }]);
    client
        .view
        .transcript
        .selection
        .start(crate::ui::transcript::selection::Point {
            cell: crate::store::CellId::Message("m1".to_string()),
            row: 0,
            col: 2,
        });
    let t0 = Instant::now();
    let at = |ms: u64| t0 + Duration::from_millis(ms);
    // A key in the same batch draws at once; the resize keeps its own deadline.
    let key = Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
    let batch = client.batch(Vec::new(), vec![Event::Resize(100, 30), key], t0);
    assert_eq!(batch.redraw, Redraw::Now);
    assert_eq!(batch.resize, Some(timing::RESIZE_LONE));
    // Frames inside the burst keep the drawn size.
    assert_eq!(client.due_resize(at(5)), None);
    assert_eq!((client.store.app.cols, client.store.app.rows), (80, 24));
    assert!(client.view.transcript.selection.anchor.is_some());
    client.batch(Vec::new(), vec![Event::Resize(110, 31)], at(8));
    assert_eq!(client.due_resize(at(11)), None);
    // The burst's frame draws at the latest size; the selection, kept in rows of the old width, is dropped.
    assert_eq!(client.due_resize(at(12)), Some((110, 31)));
    assert_eq!((client.store.app.cols, client.store.app.rows), (110, 31));
    assert!(client.view.transcript.selection.anchor.is_none());
    assert_eq!(client.due_resize(at(500)), None, "taken once");
}

/// The frame requester keeps only its earliest deadline: a key's frame drawn inside the resize debounce must not
/// swallow the later frame that shows the new size.
/// The text on the test terminal's screen.
fn screen_text(terminal: &Terminal<TestBackend>) -> String {
    let buffer = terminal.backend().buffer();
    buffer
        .content()
        .chunks(usize::from(buffer.area.width))
        .map(|row| {
            row.iter()
                .map(ratatui::buffer::Cell::symbol)
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A reply streamed word by word, 20 ms apart, as the host sends it (`message.delta` with a `block`): each word
/// is on the screen within a few frames' time of arriving, and the screen redraws at a bounded rate.
#[tokio::test(start_paused = true)]
async fn streamed_words_reach_the_screen_as_they_arrive() {
    let clock = Clock::new();
    let mut client = demo_client();
    let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
    let (frames, mut draws) = FrameRequester::start();
    let sequence = client
        .store
        .session
        .cursor
        .as_ref()
        .map_or(0, |cursor| cursor.sequence);
    let (now, _) = clock.now();
    let started = event(
        sequence + 1,
        json!({ "type": "message.started", "message": {
            "id": "live", "role": "assistant", "text": "", "complete": false, "order": 900,
            "status": "streaming", "content": [{ "id": "c", "type": "text", "text": "" }] } }),
    );
    let batch = client.batch(vec![started], Vec::new(), now);
    assert!(batch.stream, "a host frame asks for a streamed frame");
    frames.schedule_stream();
    let mut sent = String::new();
    let mut arrived: Vec<(String, Duration)> = Vec::new();
    let mut shown: Vec<Option<Duration>> = vec![None; 50];
    let mut draw_count = 0;
    let begin = tokio::time::Instant::now();
    for index in 0..50 {
        let word = format!("w{index:02} ");
        let (now, _) = clock.now();
        let at = tokio::time::Instant::now() - begin;
        let action = event(
            sequence + 2 + index as u64,
            json!({ "type": "message.delta", "messageId": "live", "delta": word,
                "block": { "index": 0, "length": sent.len() } }),
        );
        sent.push_str(&word);
        arrived.push((word.clone(), at));
        let batch = client.batch(vec![action], Vec::new(), now);
        if batch.stream {
            frames.schedule_stream();
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(20);
        while let Ok(Some(())) = tokio::time::timeout_at(deadline, draws.recv()).await {
            draw_count += 1;
            let (now, wall) = clock.now();
            let mut drawn = Drawn::default();
            let _ = terminal.draw(|frame| drawn = client.render(frame, now, wall));
            frames.drawn();
            client.request_after_draw(&frames, &drawn, now);
            let text = screen_text(&terminal);
            let when = tokio::time::Instant::now() - begin;
            for (seen, (word, _)) in arrived.iter().enumerate() {
                if shown[seen].is_none() && text.contains(word.trim()) {
                    shown[seen] = Some(when);
                }
            }
        }
    }
    // Let the last frame draw.
    let _ = tokio::time::timeout(Duration::from_millis(200), draws.recv()).await;
    let (now, wall) = clock.now();
    let _ = terminal.draw(|frame| {
        client.render(frame, now, wall);
    });
    let text = screen_text(&terminal);
    assert!(text.contains("w49"), "the last word is on screen:\n{text}");
    let when = tokio::time::Instant::now() - begin;
    for (seen, (word, _)) in arrived.iter().enumerate() {
        if shown[seen].is_none() && text.contains(word.trim()) {
            shown[seen] = Some(when);
        }
    }
    let lags: Vec<Duration> = arrived
        .iter()
        .zip(&shown)
        .map(|((_, at), shown)| shown.map_or(Duration::MAX, |shown| shown.saturating_sub(*at)))
        .collect();
    let worst = lags.iter().max().copied().unwrap();
    assert!(
        worst <= Duration::from_millis(100),
        "a word reaches the screen within 100 ms of arriving: worst {worst:?} over {draw_count} draws"
    );
    assert!(
        draw_count <= 45,
        "redraws stay bounded: {draw_count} draws in 1 s"
    );
}

#[tokio::test(start_paused = true)]
async fn a_frame_drawn_inside_the_resize_debounce_still_leaves_the_resize_its_frame() {
    let clock = Clock::new();
    let mut client = demo_client();
    client.apply(vec![Action::Resize { cols: 80, rows: 24 }]);
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    let (frames, mut draws) = FrameRequester::start();
    let (now, _) = clock.now();
    let key = Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
    let batch = client.batch(Vec::new(), vec![Event::Resize(100, 30), key], now);
    if let Some(delay) = batch.resize {
        frames.schedule_frame_in(delay);
    }
    frames.schedule_frame();
    let (drawn, _) = pump(
        &mut client,
        &clock,
        &mut terminal,
        &frames,
        &mut draws,
        Duration::from_secs(1),
    )
    .await;
    assert_eq!(
        (client.store.app.cols, client.store.app.rows),
        (100, 30),
        "the resize drew at its deadline ({drawn} draws)"
    );
    assert_eq!(
        drawn, 2,
        "the key's frame at the old size, then the resize's"
    );
}

#[test]
fn a_host_theme_that_does_not_load_says_so() {
    let mut client = demo_client();
    let before = client.theme.name.clone();
    client.apply(vec![host(
        json!({ "type": "host.meta", "protocol": 2, "version": "1", "cwd": "/w",
        "theme": { "name": "bad/name", "appearance": "dark", "colors": { "accent": "#102030" } } }),
    )]);
    assert_eq!(
        client.theme.name, before,
        "the built-in theme (no `--theme` here) draws instead"
    );
    // New terminal colours rebuild the theme without saying it again.
    client.set_terminal_colors(TerminalColors {
        background: Some(crate::theme::oklab::Rgb(1, 2, 3)),
        ..TerminalColors::default()
    });
    let notices: Vec<String> = client
        .store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| match &cell.body {
            crate::store::transcript::CellBody::Notice(notice) => Some(notice.text.clone()),
            _ => None,
        })
        .collect();
    let invalid = notices
        .iter()
        .filter(|text| text.starts_with("Invalid theme \"bad/name\":"))
        .count();
    assert_eq!(invalid, 1, "said once: {notices:?}");
}

/// The host builds the system theme from the terminal's colours: they go in `hello`, and in `terminal.appearance`
/// also when only they changed (a re-probe on focus-in), never when nothing moved.
#[test]
fn the_terminal_colours_go_to_the_host_in_hello_and_when_only_they_change() {
    use crate::protocol::{Appearance, TerminalColorsWire};
    use crate::theme::oklab::Rgb;
    let sent = |client: &mut Client| -> Vec<ClientFrame> {
        client
            .effects
            .drain(..)
            .filter_map(|effect| match effect {
                Effect::Send(frame) => Some(frame),
                _ => None,
            })
            .collect()
    };
    let mut client = Client::new(Store::new(), ColorMode::TrueColor, None);
    let mut palette = [Rgb(0, 0, 0); probe::PALETTE_SIZE];
    palette[1] = Rgb(0xcd, 0, 0);
    let dark = TerminalColors {
        foreground: Some(Rgb(0xdd, 0xdd, 0xdd)),
        background: Some(Rgb(0x14, 0x14, 0x14)),
        palette: Some(palette),
        scheme: None,
    };
    assert!(client.set_terminal_colors(dark));
    client.apply(vec![Action::Connected]);
    let hello = sent(&mut client).into_iter().find_map(|frame| match frame {
        ClientFrame::Hello { terminal, .. } => terminal,
        _ => None,
    });
    let colors = hello
        .and_then(|terminal| terminal.colors)
        .unwrap_or_default();
    assert_eq!(colors.foreground.as_deref(), Some("#dddddd"));
    assert_eq!(colors.background.as_deref(), Some("#141414"));
    let palette = colors.palette.unwrap_or_default();
    assert_eq!((palette.len(), palette[1].as_str()), (16, "#cd0000"));

    let darker = TerminalColors {
        background: Some(Rgb(0, 0, 0)),
        ..dark
    };
    client.set_terminal_colors(darker);
    let frames = sent(&mut client);
    assert!(
        frames.iter().any(|frame| matches!(frame,
            ClientFrame::TerminalAppearance { appearance: Appearance::Dark, colors: Some(TerminalColorsWire { background: Some(background), .. }) }
                if background == "#000000")),
        "the same appearance with its new colours: {frames:?}"
    );
    client.set_terminal_colors(darker);
    assert!(sent(&mut client).is_empty(), "nothing moved, nothing sent");
}

/// `terminal.appearance` says `dark` or `light` only: a terminal whose background stays unknown sends no frame,
/// whatever else it reports, and `unknown` is not a value the frame can carry.
#[test]
fn an_unknown_appearance_sends_no_terminal_appearance_frame() {
    use crate::protocol::ProbedAppearance;
    use crate::theme::oklab::Rgb;
    let mut client = Client::new(Store::new(), ColorMode::TrueColor, None);
    let silent = TerminalColors {
        foreground: None,
        background: None,
        palette: None,
        scheme: None,
    };
    client.set_terminal_colors(silent);
    client.apply(vec![Action::Connected]);
    let hello = client.effects.drain(..).find_map(|effect| match effect {
        Effect::Send(ClientFrame::Hello { terminal, .. }) => terminal,
        _ => None,
    });
    assert_eq!(
        hello.map(|terminal| terminal.appearance),
        Some(ProbedAppearance::Unknown),
        "hello says the probe timed out"
    );

    // A re-probe answers the foreground only: the colours moved, the background is still unknown.
    let foreground_only = TerminalColors {
        foreground: Some(Rgb(0xdd, 0xdd, 0xdd)),
        ..silent
    };
    client.set_terminal_colors(foreground_only);
    assert!(
        !client
            .effects
            .iter()
            .any(|effect| matches!(effect, Effect::Send(ClientFrame::TerminalAppearance { .. }))),
        "{:?}",
        client.effects
    );
    let unknown = serde_json::json!({ "type": "terminal.appearance", "appearance": "unknown" });
    assert!(serde_json::from_value::<ClientFrame>(unknown).is_err());
}

/// A client holding a 5,000-cell session (the demo transcript of Markdown, code, diffs and tool cards, repeated),
/// its newest reply `giant_lines` lines of Markdown longer, drawn at 120x40 until every height is known.
fn long_session_client(terminal: &mut Terminal<TestBackend>, giant_lines: usize) -> Client {
    let mut store = Store::new();
    store.app.demo = true;
    let mut client = Client::new(store, ColorMode::TrueColor, None);
    client.apply(vec![Action::Connected]);
    let mut frames = demo::long_session_frames(1_000);
    if giant_lines > 0
        && let Some(snapshot) = frames.last_mut()
        && let Some(reply) = snapshot["snapshot"]["messages"]
            .as_array_mut()
            .and_then(|messages| messages.last_mut())
    {
        let text: String = (0..giant_lines)
            .map(|line| format!("- line {line} of a long reply with `code` and **bold** words\n"))
            .collect();
        reply["content"][1]["text"] = json!(text);
    }
    client.apply(
        frames
            .into_iter()
            .map(|frame| {
                let line = frame.to_string();
                match decode_host_line(&line) {
                    Ok(frame) => Action::Host(frame),
                    Err(error) => panic!("frame did not decode: {error}"),
                }
            })
            .collect(),
    );
    assert!(
        client.store.transcript.cells().len() >= 5_000,
        "a 5,000-cell session"
    );
    client.effects.clear();
    let now = Instant::now();
    for _ in 0..400 {
        let _ = terminal.draw(|frame| {
            client.render(frame, now, 0.0);
        });
    }
    client
}

/// Mouse selection on a long session through the loop's real path (input batch, pointer router, whole-UI draw):
/// `cargo test --release -p octocode-tui selection_drag_frame_cost -- --ignored --nocapture`.
#[test]
#[ignore = "measurement, run explicitly"]
fn selection_drag_frame_cost_on_a_5000_cell_session() {
    measure_drag("5000 cells", 0);
    measure_drag("5000 cells + a 20,000-line reply", 20_000);
}

fn measure_drag(label: &str, giant_lines: usize) {
    use ratatui::crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
    let mouse = |kind: MouseEventKind, column: u16, row: u16| {
        Event::Mouse(MouseEvent {
            kind,
            column,
            row,
            modifiers: KeyModifiers::NONE,
        })
    };
    let mut terminal = Terminal::new(TestBackend::new(120, 40)).unwrap();
    let mut client = long_session_client(&mut terminal, giant_lines);
    let draw = |client: &mut Client, terminal: &mut Terminal<TestBackend>, now: Instant| {
        let start = Instant::now();
        let _ = terminal.draw(|frame| {
            client.render(frame, now, 0.0);
        });
        start.elapsed()
    };
    let t0 = Instant::now();
    let mut still = Duration::ZERO;
    for index in 0..200 {
        still += draw(
            &mut client,
            &mut terminal,
            t0 + Duration::from_millis(index),
        );
    }
    // Press, then drag back and forth over the rows in view; one motion event per frame (the coalesced case).
    let now = t0 + Duration::from_secs(1);
    client.batch(
        Vec::new(),
        vec![mouse(MouseEventKind::Down(MouseButton::Left), 5, 5)],
        now,
    );
    draw(&mut client, &mut terminal, now);
    let mut handle = Duration::ZERO;
    let mut drag = Duration::ZERO;
    let frames = 200u32;
    let mut changed = 0usize;
    for index in 0..frames {
        let now = now + Duration::from_millis(u64::from(index) * 16 + 16);
        let row = 6 + u16::try_from(index % 25).unwrap();
        let start = Instant::now();
        client.batch(
            Vec::new(),
            vec![mouse(MouseEventKind::Drag(MouseButton::Left), 40, row)],
            now,
        );
        handle += start.elapsed();
        let before = terminal.backend().buffer().clone();
        drag += draw(&mut client, &mut terminal, now);
        changed += before.diff(terminal.backend().buffer()).len();
    }
    // Held above the top edge: the view auto-scrolls up through the history and the selection grows with it.
    let held = now + Duration::from_secs(5);
    client.batch(
        Vec::new(),
        vec![mouse(MouseEventKind::Drag(MouseButton::Left), 40, 0)],
        held,
    );
    let mut scroll = Duration::ZERO;
    let mut slowest = Duration::ZERO;
    let ticks = 300u32;
    for index in 0..ticks {
        let elapsed = draw(
            &mut client,
            &mut terminal,
            held + Duration::from_millis(u64::from(index) * 40),
        );
        slowest = slowest.max(elapsed);
        scroll += elapsed;
    }
    let end = held + Duration::from_secs(60);
    let start = Instant::now();
    client.batch(
        Vec::new(),
        vec![mouse(MouseEventKind::Up(MouseButton::Left), 40, 0)],
        end,
    );
    let release = start.elapsed();
    let copied = client.effects.iter().find_map(|effect| match effect {
        Effect::CopyToClipboard(text) => Some(text.len()),
        _ => None,
    });
    assert!(
        client.view.transcript.selection.anchor.is_some(),
        "the drag selected"
    );
    let after = draw(&mut client, &mut terminal, end);
    eprintln!(
        "{label} 120x40: still frame {:?}; drag: handle {:?}/event, draw {:?}/frame, {} cells changed/frame; \
         auto-scroll drag: draw {:?}/frame, slowest {slowest:?}; release {release:?} (copied {copied:?} bytes); \
         first frame after release {after:?}",
        still / 200,
        handle / frames,
        drag / frames,
        changed / frames as usize,
        scroll / ticks,
    );
}

#[test]
fn terminal_diagnostics_request_emits_effect_and_collects_sanitized_lines() {
    let mut client = demo_client();
    client
        .store
        .transcript
        .push_notice(NoticeLevel::Info, "secret-conversation-text-must-not-leak");
    client.apply(vec![Action::Resize {
        cols: 100,
        rows: 30,
    }]);
    client.effects.clear();

    let area = ratatui::layout::Rect::new(0, 0, 100, 30);
    let mut buf = ratatui::buffer::Buffer::empty(area);
    client.render_buffer(area, &mut buf, Instant::now(), 0.0);

    client.apply(vec![host(json!({
        "type": "ui.request",
        "request": {
            "type": "extension_ui_request",
            "id": "diag-1",
            "method": "terminal_diagnostics"
        }
    }))]);
    assert!(
        client
            .effects
            .iter()
            .any(|effect| matches!(effect, Effect::TerminalDiagnostics { id } if id == "diag-1")),
        "expected Effect::TerminalDiagnostics, got {:?}",
        client.effects
    );

    let lines = diagnostics::collect(&client);
    assert_eq!(lines.len(), 5, "{lines:?}");
    assert!(
        lines[0].contains("renderer=octocode-tui") && lines[0].contains("screen=100x30"),
        "{}",
        lines[0]
    );
    assert!(lines[1].starts_with("timing: redraws=1 "), "{}", lines[1]);
    assert!(lines[2].starts_with("transcript: cells="), "{}", lines[2]);
    assert!(
        lines[3].starts_with("layout_cache: entries="),
        "{}",
        lines[3]
    );
    assert_eq!(lines[4], "overlays: none");
    assert!(
        !lines
            .iter()
            .any(|line| line.contains("secret-conversation-text-must-not-leak")),
        "diagnostics must never leak transcript text: {lines:?}"
    );
}

#[test]
fn a_panic_in_a_frame_is_skipped_noticed_once_and_shown_on_the_last_row() {
    let mut client = demo_client();
    let now = Instant::now();
    let cells = client.store.transcript.cells().len();

    let first = client.render_with(now, |_| panic!("cell layout failed"));
    assert!(first.changed, "the notice is a change to draw");
    assert_eq!(client.store.transcript.cells().len(), cells + 1);

    // The same failure again is skipped without another notice or another redraw request.
    let again = client.render_with(now, |_| panic!("cell layout failed"));
    assert!(!again.changed);
    assert_eq!(client.store.transcript.cells().len(), cells + 1);

    let area = ratatui::layout::Rect::new(0, 0, 100, 5);
    let mut buf = ratatui::buffer::Buffer::empty(area);
    client.paint_render_error(&mut buf, area);
    let last: String = (0..100).map(|x| buf[(x, 4)].symbol().to_string()).collect();
    assert!(
        last.contains("skipped this frame: cell layout failed"),
        "{last}"
    );

    // A frame that draws again clears the failure: the same message later is noticed anew.
    client.render_with(now, |_| DrawReport::default());
    client.render_with(now, |_| panic!("cell layout failed"));
    assert_eq!(client.store.transcript.cells().len(), cells + 2);
}

#[test]
fn repeated_draw_panics_enter_fallback_mode_and_retry_on_state_change() {
    let mut client = demo_client();
    let now = Instant::now();
    let mut calls = 0u32;
    for _ in 0..40 {
        client.render_with_area(now, (80, 24), |_| {
            calls += 1;
            panic!("bad transcript cell");
        });
    }
    assert!(
        client.in_fallback_mode(),
        "repeated panics enter fallback mode instead of aborting"
    );
    assert_eq!(
        calls, 30,
        "once in fallback mode, unchanged state skips calling the panicking draw"
    );

    let area = ratatui::layout::Rect::new(0, 0, 80, 5);
    let mut buf = ratatui::buffer::Buffer::empty(area);
    client.paint_fallback_frame(&mut buf, area);
    let first_row: String = (0..80).map(|x| buf[(x, 0)].symbol().to_string()).collect();
    assert!(
        first_row.contains("render error: bad transcript cell — details in crash log"),
        "{first_row}"
    );

    // State change (e.g., resize or new message) exits fallback mode and retries normal drawing.
    client
        .store
        .notice(NoticeLevel::Info, "new turn".to_owned());
    let mut retried = false;
    client.render_with_area(now, (80, 24), |_| {
        retried = true;
        DrawReport::default()
    });
    assert!(retried, "state change must retry normal drawing");
    assert!(
        !client.in_fallback_mode(),
        "successful draw after state change clears fallback mode"
    );
}

#[test]
fn a_contained_render_panic_goes_to_the_crash_log_once_per_kind() {
    let dir = std::env::temp_dir().join(format!("octocode-render-log-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("crashes.json");
    let mut client = demo_client();
    client.crash_log = Some(path.clone());
    let now = Instant::now();
    client.render_with(now, |_| panic!("cell layout failed"));
    client.render_with(now, |_| panic!("cell layout failed"));
    client.render_with(now, |_| panic!("another failure"));
    let text = std::fs::read_to_string(&path).expect("the log was written");
    let records: Vec<serde_json::Value> = serde_json::from_str(&text).expect("a JSON array");
    assert_eq!(records.len(), 2, "{text}");
    assert_eq!(records[0]["kind"], "recovered");
    assert_eq!(records[0]["boundary"], "tui-render");
    assert!(
        records[0]["message"]
            .as_str()
            .is_some_and(|m| m.contains("cell layout failed"))
    );
    assert_eq!(records[0]["notified"], true);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_client_without_a_crash_log_writes_nothing() {
    let mut client = demo_client();
    assert!(client.crash_log.is_none());
    client.render_with(Instant::now(), |_| panic!("cell layout failed"));
}
