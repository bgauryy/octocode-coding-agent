//! The loop: terminal, reader, frame scheduler and effect runner around a `Client`.

use super::*;

/// Bounded capacity for incoming host/effect actions; applies OS-socket backpressure to a runaway host.
pub const ACTION_CAPACITY: usize = 4096;
/// Bounded capacity for terminal input chunks; applies PTY backpressure without OOM.
pub const INPUT_CAPACITY: usize = 1024;

/// Queues `action` on `tx` without ever blocking the UI loop thread; if `tx` is full, applies it directly.
fn enqueue_or_apply(tx: &mpsc::Sender<Action>, client: &mut Client, action: Action) {
    if let Err(mpsc::error::TrySendError::Full(action)) = tx.try_send(action) {
        client.apply(vec![action]);
    }
}

/// Runs the client until it quits; the process's exit code (0, 129 when the terminal went away, 128 plus the signal).
pub async fn run(args: Args) -> Result<i32> {
    // SIGTERM, SIGHUP and SIGINT end the process within `exit::GRACE` even if this loop is stuck.
    exit::install()?;
    // The host's fd first: it is checked and marked close-on-exec before anything can spawn a child (WIRE.md 1).
    let (action_tx, mut action_rx) = mpsc::channel::<Action>(ACTION_CAPACITY);
    let inherited = match args.ipc_fd.as_deref() {
        Some(fd) => Some(ipc::connect_fd(ipc::parse_fd(fd)?, action_tx.clone())?),
        None => None,
    };
    let mut store = Store::new();
    store.app.demo = args.demo;
    store.app.pre_session = args.pre_session;
    store.app.exit_when_closed = args.open_settings;
    store.app.owns_host = args.owns_host;
    store.overlay.data.settings_project_scope = args.settings_local;
    #[cfg(unix)]
    let has_lazy_host = args.lazy_host.is_some();
    #[cfg(not(unix))]
    let has_lazy_host = false;
    if has_lazy_host {
        store.session.meta.cwd = std::env::current_dir()
            .map(|dir| dir.display().to_string())
            .unwrap_or_default();
        if let Some(model_hint) = args.initial_model.as_deref() {
            let (provider, id) = model_hint
                .split_once('/')
                .map_or((String::new(), model_hint.to_string()), |(p, m)| {
                    (p.to_string(), m.to_string())
                });
            let thinking_level = args
                .initial_thinking
                .as_deref()
                .and_then(|level| serde_json::from_value(serde_json::Value::String(level.to_string())).ok());
            store.session.model = Some(crate::protocol::Model {
                provider,
                name: id.clone(),
                id,
                input: vec!["text".to_string()],
                thinking_level,
                thinking_levels: None,
                billing: None,
                kind: None,
            });
        }
    }
    open_debug_log(&mut store, args.debug_log.as_deref());
    let mut first_frame_logged = false;
    let mut host_bound_logged = false;
    #[cfg(unix)]
    let mut lazy_host = args.lazy_host.clone();
    let host = match (inherited, args.demo) {
        (Some(host), _) => Some(host),
        (None, true) => Some(demo::spawn(action_tx.clone())),
        (None, false) => None,
    };
    let listing_tx = action_tx.clone();
    // A directory read that finished late re-ranks the popup: any action runs the loop, `RefreshFiles` changes nothing.
    crate::files::slow::set_waker(move || {
        let _ = listing_tx.try_send(Action::RefreshFiles);
    });
    let mut runner = EffectRunner::new(host, action_tx.clone());
    let copied_tx = action_tx.clone();
    let copier = crate::clipboard::Copier::spawn(
        |text, route| {
            crate::clipboard::copy(
                text,
                route,
                |sequence| {
                    crate::terminal::write_clipboard(sequence).map_err(|error| error.to_string())
                },
                crate::clipboard::tmux_load_buffer,
            )
        },
        move |result| {
            let _ = copied_tx.try_send(Action::Copied(result));
        },
    )?;

    // Every byte for the terminal goes through the output queue, so a terminal that stops reading never blocks this
    // loop; it asks for a full repaint when it drained after dropping frames.
    let (recover_tx, mut recover_rx) = mpsc::channel::<()>(1);
    let output = Output::install(recover_tx)?;
    let color_mode = crate::terminal::configure_colors();
    let caps = Caps::detect();
    // Regular mode leaves the mouse to the terminal.
    let mouse = store.app.mouse_capture && !args.inline;
    let (mut guard, startup) = TerminalGuard::enter(caps, mouse, args.inline)?;
    let mut client = Client::new(store, color_mode, read_theme_file(&args));
    if args.initial_theme_name.is_some() {
        client.initial_theme_name.clone_from(&args.initial_theme_name);
        client.rebuild_theme(false);
    }
    if !args.demo {
        client.crash_log = crate::crash_log::default_path();
    }
    let mut inline = args.inline.then(|| {
        client.view.inline = Some(ui::inline::InlineView::default());
        let size = guard.drawn_size();
        inline::Inline::new(size.width, size.height)
    });
    // The image probe reads the terminal's replies: after the alt screen, before the input reader starts. Regular mode
    // draws images as text. Skip querying when the terminal did not answer our DA1 startup probe so `from_query_stdio`
    // cannot hang for two seconds or leave an orphaned stdin reader thread that steals the first keystrokes.
    client.view.images.picker = ui::rich::image::probe(
        args.images && !args.inline && startup.answers.complete,
        caps.multiplexer,
    );
    let colors = startup.answers.colors();
    client.set_terminal_colors(colors);
    let mut answers = Answers {
        answers: startup.answers,
        colors_until: None,
    };
    // The first code block must not pay for loading the grammars.
    ui::markdown::highlight::warm();
    let (input_tx, mut input_rx) = mpsc::channel::<ReaderEvent>(INPUT_CAPACITY);
    let reader = Reader::spawn(input_tx)?;
    // The startup ask's decoder goes on: a reply its timeout cut is finished here as a reply, never typed.
    let mut decoder = startup.decoder;
    decoder.set_timing(timing(&client.store));
    decoder.set_mode(key_mode(guard.keyboard()));
    let gate_output = output.clone();
    let (frames, mut frame_driver) =
        FrameRequester::start_inline(Arc::new(move || (gate_output.pending(), gate_output.cap())));

    let size = guard.drawn_size();
    client.store.now = Instant::now();
    let mut startup_actions = vec![Action::Resize {
        cols: size.width,
        rows: size.height,
    }];
    if runner.host.is_some() {
        startup_actions.push(Action::Connected);
    } else if !has_lazy_host {
        startup_actions.push(Action::Notice {
            level: NoticeLevel::Warning,
            text: "No host: start through Octocode or pass --demo".to_string(),
        });
    }
    if args.open_settings {
        startup_actions.push(Action::Overlay(OverlayAction::Open(
            OverlayKind::SettingsPicker,
        )));
    }
    client.apply(startup_actions);
    frames.schedule_frame();
    // Keys typed while the startup queries were read.
    let mut typed = startup.typed;

    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut sighup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    // An external `kill -INT` (an IDE stop button) shuts down and restores the terminal; in raw mode Ctrl+C is a key.
    // While another program owns the terminal `terminal::suspend::SigintHold` swaps this handler out.
    #[cfg(unix)]
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    #[cfg(unix)]
    let mut sigwinch =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::window_change())?;
    // A continue after a stop from outside (`kill -STOP`, a debugger): the shell may have reset the line discipline
    // and drawn on the screen meanwhile.
    #[cfg(unix)]
    let mut sigcont =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::from_raw(libc::SIGCONT))?;
    // Ctrl+Z re-entered by itself: the continue that ended it needs nothing more.
    let mut resumed_from_suspend = false;

    loop {
        // Run effects; terminal effects here. Effect results come back as actions.
        for effect in std::mem::take(&mut client.effects) {
            #[cfg(unix)]
            if runner.host.is_none()
                && let Effect::Send(ref frame) = effect
            {
                if !frame.requires_host() {
                    continue;
                }
                if let Some(spec) = lazy_host.take() {
                    match spec.spawn_now().and_then(|fd| {
                        ipc::connect_fd(fd, action_tx.clone()).map_err(|e| e.to_string())
                    }) {
                        Ok(spawned_host) => {
                            runner.host = Some(spawned_host);
                            // Enter pre_session while Node boots so any pre-session trust/theme dialog draws cleanly;
                            // `HostMeta` immediately clears `pre_session = false` once the session opens.
                            client.store.app.pre_session = true;
                            client.store.debug.record("startup.nodeSpawned", || {
                                vec![("ms", crate::debug_log::since_start_ms().to_string())]
                            });
                            client.apply(vec![Action::Connected]);
                            // Flush the initial `ClientHello` first, then send the triggering frame below.
                            let mut connect_failed = false;
                            for connect_effect in std::mem::take(&mut client.effects) {
                                if let Some(remaining) = runner.run(connect_effect) {
                                    if matches!(remaining, Effect::Send(_)) {
                                        connect_failed = true;
                                        break;
                                    }
                                    client.effects.push(remaining);
                                }
                            }
                            if connect_failed {
                                client.apply(vec![Action::Disconnected {
                                    reason: "the host stopped accepting requests".into(),
                                }]);
                                client.store.app.exit_message = Some(
                                    "Host unavailable. Pending requests could not be sent.".into(),
                                );
                                break;
                            }
                        }
                        Err(error) => {
                            client.apply(vec![Action::Disconnected {
                                reason: error.clone(),
                            }]);
                            client.store.app.exit_message = Some(error);
                            break;
                        }
                    }
                }
            }
            let Some(effect) = runner.run(effect) else {
                continue;
            };
            match effect {
                Effect::CopyToClipboard(text) => {
                    // Native clipboard first, then tmux's paste buffer, then OSC 52 by the multiplexer's route, on
                    // the clipboard thread: its result comes back as `Copied`.
                    let terminal = &client.store.session.meta.terminal;
                    let route = crate::clipboard::route(terminal.multiplexer_facts.as_ref());
                    if let Err(error) = copier.copy(text, route) {
                        enqueue_or_apply(&action_tx, &mut client, Action::Copied(Err(error)));
                    }
                }
                Effect::SetTitle(title) => client.decor.set_title(&title),
                Effect::Notify(sequence) => {
                    let _ = crate::terminal::write_raw(&sequence);
                }
                Effect::SetMouseCapture(on) => {
                    let _ = guard.set_mouse_capture(on);
                }
                Effect::TerminalDiagnostics { id } => {
                    let lines = diagnostics::collect(&client);
                    let frame = crate::protocol::ClientFrame::UiResponse {
                        response: crate::protocol::UiResponse::lines(id, lines),
                    };
                    if runner.run(Effect::Send(frame)).is_some() {
                        client.apply(vec![Action::Disconnected {
                            reason: "the host stopped accepting requests".into(),
                        }]);
                        client.store.app.exit_message =
                            Some("Host unavailable. Pending requests could not be sent.".into());
                        break;
                    }
                }
                Effect::OpenExternalEditor { text, command } => {
                    // Another program owns the terminal: the reader stops reading until it is back.
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::edit(&text, &command);
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    enqueue_or_apply(&action_tx, &mut client, Action::Resize { cols, rows });
                    reader.resume();
                    client.decor.invalidate();
                    enqueue_or_apply(&action_tx, &mut client, Action::ExternalEditorDone(result));
                    frames.schedule_frame();
                }
                Effect::RunForeground { command, args } => {
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::run_foreground(&command, &args);
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    enqueue_or_apply(&action_tx, &mut client, Action::Resize { cols, rows });
                    reader.resume();
                    client.decor.invalidate();
                    if let Err(error) = result {
                        enqueue_or_apply(
                            &action_tx,
                            &mut client,
                            Action::Notice {
                                level: NoticeLevel::Error,
                                text: format!("Could not open: {error}"),
                            },
                        );
                    }
                    frames.schedule_frame();
                }
                Effect::Suspend => {
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let _ = crate::terminal::suspend::stop_self();
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    enqueue_or_apply(&action_tx, &mut client, Action::Resize { cols, rows });
                    resumed_from_suspend = true;
                    reader.resume();
                    client.decor.invalidate();
                    frames.schedule_frame();
                }
                Effect::Send(_) => {
                    client.apply(vec![Action::Disconnected {
                        reason: "the host stopped accepting requests".into(),
                    }]);
                    client.store.app.exit_message =
                        Some("Host unavailable. Pending requests could not be sent.".into());
                    break;
                }
                Effect::IndexFiles { .. } | Effect::PasteClipboard(_) => {}
            }
        }
        for bytes in std::mem::take(&mut client.writes) {
            let _ = crate::terminal::write_raw(&bytes);
        }
        // Tab title and OSC 9;4 progress: written only when they change; a progress keepalive asks for its own
        // wake-up, and an idle screen asks for none.
        let now = Instant::now();
        if let Some(bytes) = client
            .decor
            .update(client.store.session.terminal_progress(), now)
        {
            let _ = crate::terminal::write_status(&bytes);
        }
        crate::terminal::note_progress(client.decor.progress_shown());
        crate::terminal::note_tmux_passthrough(tmux_passthrough(&client.store));
        output.set_cap(client.store.session.meta.settings.frame_queue_limit_bytes);
        decoder.set_timing(timing(&client.store));
        let decor_wake = client
            .decor
            .next_in(now)
            .map(|delay| now + delay.max(Duration::from_millis(1)));
        if client.store.app.quit {
            break;
        }

        let mut inputs: Vec<Input> = typed.drain(..).map(Input::Event).collect();
        let mut actions: Vec<Action> = Vec::new();
        let mut terminal_gone = false;
        // The decoder's next timeout (a lone ESC, a cut sequence, a stalled paste), colour query, OSC 9;4
        // progress keepalive, and next paced frame deadline all share one timer in `select!`.
        let frame_due = frame_driver.next_deadline();
        let wake = [
            decoder.deadline(),
            answers.colors_until,
            decor_wake,
            frame_due,
        ]
        .into_iter()
        .flatten()
        .min()
        .map(tokio::time::Instant::from_std);
        tokio::select! {
            input = input_rx.recv() => match input {
                Some(ReaderEvent::Bytes(bytes)) => inputs.extend(decoder.feed(&bytes, Instant::now())),
                // The terminal is gone: never read it again; restore what can be restored and quit.
                Some(ReaderEvent::Closed(_)) | None => terminal_gone = true,
            },
            () = async {
                match wake {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => {}
            result = runner.flush_one() => {
                if let Err(reason) = result {
                    actions.push(Action::Disconnected { reason: reason.into() });
                }
            }
            Some(action) = action_rx.recv() => actions.push(action),
            Some(()) = recover_rx.recv() => {
                // Frames were dropped while the terminal did not read: repaint cleanly once the pipe clears.
                if inline.is_none() {
                    let _ = guard.terminal.clear();
                }
                frames.schedule_frame();
            }
            _ = async {
                #[cfg(unix)]
                sigwinch.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                let (cols, rows) = crate::terminal::measure();
                inputs.push(Input::Event(Event::Resize(cols, rows)));
            }
            _ = async {
                #[cfg(unix)]
                sigcont.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                if !std::mem::take(&mut resumed_from_suspend) {
                    // Leave and re-enter as Ctrl+Z does: every mode once more, and a full repaint.
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    enqueue_or_apply(&action_tx, &mut client, Action::Resize { cols, rows });
                    reader.resume();
                    client.decor.invalidate();
                    frames.schedule_frame();
                }
            }
            signal = async {
                #[cfg(unix)]
                {
                    tokio::select! {
                        _ = sigterm.recv() => 143,
                        _ = sighup.recv() => 129,
                        _ = sigint.recv() => 130,
                    }
                }
                #[cfg(not(unix))]
                std::future::pending::<i32>().await
            } => {
                client.apply(vec![Action::Signal(signal)]);
            }
        }
        // Drain queued actions up to a per-tick cap so host event bursts cannot starve keystrokes or frame draws.
        const MAX_ACTION_BATCH: usize = 128;
        while actions.len() < MAX_ACTION_BATCH
            && let Ok(action) = action_rx.try_recv()
        {
            actions.push(action);
        }
        // A producer can keep refilling the channel. Yield to frames, host events and
        // signals after a bounded number of chunks, even during continuous input.
        for _ in 0..32 {
            let Ok(input) = input_rx.try_recv() else {
                break;
            };
            match input {
                ReaderEvent::Bytes(bytes) => inputs.extend(decoder.feed(&bytes, Instant::now())),
                ReaderEvent::Closed(_) => terminal_gone = true,
            }
        }
        let now = Instant::now();
        inputs.extend(decoder.expire(now));
        if terminal_gone {
            client.apply(vec![Action::TerminalGone]);
        }

        // Replies are protocol, never keys: late answers to the startup queries and the colour query.
        let mut terminal_events: Vec<Event> = Vec::new();
        for input in inputs {
            match input {
                Input::Event(event) => terminal_events.push(event),
                Input::Reply(reply) => {
                    if let Some(colors) = answers.take(&reply, now) {
                        client.set_terminal_colors(colors);
                    }
                    if guard.late_answers(&answers.answers) {
                        decoder.set_mode(key_mode(guard.keyboard()));
                    }
                }
            }
        }
        if let Some(colors) = answers.expire(now) {
            client.set_terminal_colors(colors);
        }

        // Input marks a held button; a hover-mode switch waits for its release.
        let _ = guard.note_events(&terminal_events);
        guard.pasting = decoder.pasting();
        let batch = client.batch(actions, terminal_events, now);
        if batch.focus_gained {
            let _ = guard.reassert_modes();
            // The terminal may have switched light and dark while away: ask its colours again; the answer comes
            // back through the decoder, and the host hears only a changed appearance.
            let query = answers.ask_colors(now);
            let _ = crate::terminal::write_raw(&query);
        }
        if batch.stream {
            frames.schedule_stream();
        }
        if batch.pointer {
            frames.schedule_pointer();
        }
        if let Some(delay) = batch.resize {
            frames.schedule_frame_in(delay);
        }
        match batch.redraw {
            Redraw::Now => frames.schedule_frame(),
            Redraw::In(delay) => frames.schedule_frame_in(delay),
            Redraw::None => {}
        }

        if !host_bound_logged && client.store.session.meta.session_id.is_some() {
            host_bound_logged = true;
            client.store.debug.record("startup.hostBound", || {
                vec![("ms", crate::debug_log::since_start_ms().to_string())]
            });
            client.store.debug.flush();
        }
        if !client.store.app.quit && frame_driver.take_due(Instant::now()) {
            let now = Instant::now();
            let wall = wall_ms();
            // With `showHardwareCursor` off the terminal cursor stays at the editor's caret (for an IME) but hidden.
            let hide_cursor = !client.store.session.meta.settings.show_hardware_cursor;
            // A resize whose debounce ran out draws at its size from this frame; earlier frames keep the old one.
            let resized = client.due_resize(now);
            let drawn = if let Some(inline) = inline.as_mut() {
                if resized.is_some() {
                    let _ = guard.reassert_modes();
                }
                let synchronized = guard.synchronized();
                let (bytes, drawn) =
                    inline.draw(&mut client, resized, hide_cursor, synchronized, now, wall);
                output.write_inline(bytes);
                drawn
            } else {
                if let Some((cols, rows)) = resized {
                    guard.resize(cols, rows)?;
                }
                guard
                    .draw_synced(hide_cursor, |frame| client.render(frame, now, wall))?
                    .0
            };
            if !first_frame_logged {
                first_frame_logged = true;
                client.store.debug.record("startup.firstFrame", || {
                    vec![("ms", crate::debug_log::since_start_ms().to_string())]
                });
                client.store.debug.flush();
            }
            frames.drawn();
            client.request_after_draw(&frames, &drawn, now);
            if client.view.images.uses_kitty() {
                crate::terminal::note_kitty_images();
            }
            if drawn.repaint && inline.is_none() {
                let _ = guard.terminal.clear();
                frames.schedule_frame();
            }
        }
        // Bare pointer motion (?1003) only while something reacts to hover.
        let _ = guard.set_hover_tracking(hover::hover_wanted(
            &client.view,
            client.store.session.meta.settings.screen_reader,
        ));
    }
    // From here the process has `exit::GRACE` to end, however the restore and the exit transcript fare.
    client.store.debug.flush();
    let exit_code = client.store.app.exit_code;
    crate::crash_log::remember_session(client.store.session_id());
    exit::begin(exit_code, exit::GRACE);
    reader.pause();
    let width = guard.drawn_size().width;
    // Regular mode: the rest of the transcript goes to scrollback, and the live area is erased before the restore.
    if let Some(inline) = inline.as_mut() {
        let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
        let _ = crate::terminal::output::write_essential(&bytes);
    }
    drop(guard);
    if let Some(message) = &client.store.app.exit_message {
        eprintln!("octocode: {message}");
    }
    // WIRE.md 3.9: the transcript goes to the main screen after the alternate screen is left; regular mode already
    // wrote it there.
    if inline.is_none()
        && !client.store.app.pre_session
        && client.store.session.meta.settings.fullscreen_exit_output == "transcript"
    {
        use std::io::Write as _;
        let text = exit_transcript(&client.store, &client.theme, width);
        let mut stdout = std::io::stdout();
        let _ = stdout.write_all(text.as_bytes());
        let _ = stdout.flush();
    }
    Ok(exit_code)
}
