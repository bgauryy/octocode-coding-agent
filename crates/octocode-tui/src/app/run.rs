//! The loop: terminal, reader, frame scheduler and effect runner around a `Client`.

use std::collections::VecDeque;

use super::*;

/// Bounded capacity for incoming host/effect actions; applies OS-socket backpressure to a runaway host.
pub const ACTION_CAPACITY: usize = 4096;
/// Bounded capacity for terminal input chunks; applies PTY backpressure without OOM.
pub const INPUT_CAPACITY: usize = 1024;

/// Actions taken off `action_rx` ahead of loop-generated ones (e.g. post-`$EDITOR` `Resize` + `ExternalEditorDone`), so
/// those never block the UI thread and never jump ahead of queued host actions. Everything here is older than
/// everything still in `action_rx`.
#[derive(Default)]
struct ActionQueue {
    overflow: VecDeque<Action>,
}

impl ActionQueue {
    fn is_empty(&self) -> bool {
        self.overflow.is_empty()
    }

    /// Drains up to `max_batch` actions into `out` in strict FIFO order: `overflow` first, with any newly arrived `rx`
    /// items moved behind it.
    fn drain_fifo(
        &mut self,
        rx: &mut mpsc::Receiver<Action>,
        out: &mut Vec<Action>,
        max_batch: usize,
    ) {
        if !self.overflow.is_empty() {
            while let Ok(action) = rx.try_recv() {
                self.overflow.push_back(action);
            }
            while out.len() < max_batch {
                let Some(action) = self.overflow.pop_front() else {
                    break;
                };
                out.push(action);
            }
            return;
        }
        while out.len() < max_batch {
            match rx.try_recv() {
                Ok(action) => out.push(action),
                Err(_) => break,
            }
        }
    }

    /// Moves every action queued in `rx` behind `overflow`, then appends `trailing`, so nothing jumps ahead.
    fn drain_rx_then_push(
        &mut self,
        rx: &mut mpsc::Receiver<Action>,
        trailing: impl IntoIterator<Item = Action>,
    ) {
        while let Ok(action) = rx.try_recv() {
            self.overflow.push_back(action);
        }
        self.overflow.extend(trailing);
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
    store.session.meta.settings.reduced_motion = [
        "OCTOCODE_REDUCE_MOTION",
        "OCTOCODE_REDUCED_MOTION",
        "REDUCE_MOTION",
        "NO_MOTION",
        "CI",
    ]
    .iter()
    .any(|name| {
        std::env::var(name).is_ok_and(|value| {
            let trimmed = value.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        })
    });
    store.app.demo = args.demo;
    store.app.inline = args.inline;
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
        store.session.meta.home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(|dir| std::path::PathBuf::from(dir).display().to_string());
        store.session.meta.version = env!("CARGO_PKG_VERSION").to_string();
        store.session.meta.startup = Some(crate::protocol::StartupInfo {
            reason: "startup".to_string(),
            has_messages: false,
            ..crate::protocol::StartupInfo::default()
        });
        if let Some(model_hint) = args.initial_model.as_deref() {
            let (provider, id) = model_hint
                .split_once('/')
                .map_or((String::new(), model_hint.to_string()), |(p, m)| {
                    (p.to_string(), m.to_string())
                });
            let thinking_level = args.initial_thinking.as_deref().and_then(|level| {
                serde_json::from_value(serde_json::Value::String(level.to_string())).ok()
            });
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
    let mut draft_autosaver =
        if has_lazy_host && !args.demo && !args.pre_session && !args.open_settings {
            let cwd = store.session.meta.cwd.clone();
            crate::store::draft_persist::default_draft_path(&cwd).map(|path| {
                if store.editor.is_empty()
                    && let Some(saved) = crate::store::draft_persist::load_draft(&path, &cwd)
                {
                    store.editor.restore_draft(&saved);
                }
                crate::store::draft_persist::DraftAutosaver::new(
                    path,
                    cwd,
                    store.editor.rev,
                    store.editor.draft_text(),
                )
            })
        } else {
            None
        };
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
    // The answers of `tmux list-clients`, asked on a focus-in (kitty images after a tmux re-attach).
    let (clients_tx, mut clients_rx) = mpsc::channel::<Option<Vec<String>>>(1);
    let mut client_watch = super::tmux_clients::ClientWatch::default();
    let output = Output::install(recover_tx)?;
    let color_mode = crate::terminal::configure_colors();
    let caps = Caps::detect();
    // Regular mode leaves the mouse to the terminal.
    let mouse = store.app.mouse_capture && !args.inline;
    let (mut guard, startup) = TerminalGuard::enter(caps, mouse, args.inline, args.images)?;
    let mut client = Client::new(store, color_mode, read_theme_file(&args));
    if args.initial_theme_name.is_some() {
        client
            .initial_theme_name
            .clone_from(&args.initial_theme_name);
        client.rebuild_theme(false);
    }
    if !args.demo {
        client.crash_log = crate::crash_log::default_path();
    }
    let mut inline = args.inline.then(|| {
        client.store.app.mouse_capture = false;
        client.view.inline = Some(ui::inline::InlineView::default());
        let size = guard.drawn_size();
        inline::Inline::new(size.width, size.height)
    });
    // Image capabilities (Kitty graphics, sixel DA1, cell size) were queried alongside colours in `TerminalGuard::enter`
    // (`probe::ask`), avoiding `Picker::from_query_stdio`'s 2,000 ms DSR timeout and orphaned stdin reader thread.
    client.view.images.picker = ui::rich::image::probe(
        args.images && !args.inline,
        caps.multiplexer,
        &startup.answers,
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
    let mut frame_driver =
        frame::InlineFrameDriver::new(Arc::new(move || (gate_output.pending(), gate_output.cap())));
    let mut action_queue = ActionQueue::default();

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
    if has_lazy_host
        && !args.demo
        && !args.pre_session
        && !args.open_settings
        && !client.store.session.meta.cwd.is_empty()
    {
        // Build the `@` workspace file index right from startup so typing `@` as the first
        // character has files ready without waiting on the lazy host's `host.meta` round-trip.
        client.store.session.files_status.start();
        client.effects.push(Effect::IndexFiles {
            root: std::path::PathBuf::from(&client.store.session.meta.cwd),
        });
    }
    if args.open_settings {
        startup_actions.push(Action::Overlay(OverlayAction::Open(
            OverlayKind::SettingsPicker,
        )));
    }
    client.apply(startup_actions);
    frame_driver.schedule_frame();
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
                            client.store.debug.record("startup.nodeSpawned", || {
                                vec![("ms", crate::debug_log::since_start_ms().to_string())]
                            });
                            client.store.debug.flush();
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
                        action_queue
                            .drain_rx_then_push(&mut action_rx, [Action::Copied(Err(error))]);
                    }
                }
                Effect::SetTitle(title) => client.decor.set_title(&title),
                Effect::Notify(sequence) => {
                    let _ = crate::terminal::write_raw(&sequence);
                }
                Effect::SetMouseCapture(on) => {
                    if !(on && inline.is_some()) {
                        let _ = guard.set_mouse_capture(on);
                    }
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
                    client.clear_pending_resize();
                    frame_driver.clear_resize();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::edit(&text, &command);
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    reader.resume();
                    client.decor.invalidate();
                    action_queue.drain_rx_then_push(
                        &mut action_rx,
                        [
                            Action::Resize { cols, rows },
                            Action::ExternalEditorDone(result),
                        ],
                    );
                    frame_driver.schedule_frame();
                }
                Effect::RunForeground { command, args } => {
                    reader.pause();
                    decoder.clear();
                    client.clear_pending_resize();
                    frame_driver.clear_resize();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::run_foreground(&command, &args);
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    reader.resume();
                    client.decor.invalidate();
                    let mut trailing = vec![Action::Resize { cols, rows }];
                    if let Err(error) = result {
                        trailing.push(Action::Notice {
                            level: NoticeLevel::Error,
                            text: format!("Could not open: {error}"),
                        });
                    }
                    action_queue.drain_rx_then_push(&mut action_rx, trailing);
                    frame_driver.schedule_frame();
                }
                Effect::Suspend => {
                    reader.pause();
                    decoder.clear();
                    client.clear_pending_resize();
                    frame_driver.clear_resize();
                    erase_inline(inline.as_mut());
                    guard.release();
                    // Only a real stop is followed by the SIGCONT this flag skips.
                    resumed_from_suspend = crate::terminal::suspend::stop_self().is_ok();
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    reader.resume();
                    client.decor.invalidate();
                    action_queue
                        .drain_rx_then_push(&mut action_rx, [Action::Resize { cols, rows }]);
                    frame_driver.schedule_frame();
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
        if let Some(sequence) = client.view.images.set_tmux(tmux_passthrough(&client.store)) {
            client.writes.push(sequence);
        }
        for bytes in std::mem::take(&mut client.writes) {
            let _ = crate::terminal::write_raw(&bytes);
        }
        // Tab title and OSC 9;4 progress: written only when they change; a progress keepalive asks for its own
        // wake-up, and an idle screen asks for none.
        let now = Instant::now();
        crate::terminal::note_tmux_passthrough(tmux_passthrough(&client.store));
        if let Some(bytes) = client.decor.update_for_store(&client.store, now) {
            let _ = crate::terminal::write_status(&bytes);
        }
        crate::terminal::note_progress(client.decor.progress_shown());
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
        let layer_due = client.view.layers.next_deadline(&client.store);
        let draft_due = draft_autosaver
            .as_ref()
            .and_then(crate::store::draft_persist::DraftAutosaver::next_deadline);
        let overflow_wake = (!action_queue.is_empty()).then_some(now);
        let wake = [
            decoder.deadline(),
            answers.colors_until,
            decor_wake,
            frame_due,
            layer_due,
            draft_due,
            overflow_wake,
        ]
        .into_iter()
        .flatten()
        .min()
        .map(tokio::time::Instant::from_std);
        tokio::select! {
            biased;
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
            _ = async {
                #[cfg(unix)]
                sigcont.recv().await;
                #[cfg(not(unix))
                ]
                std::future::pending::<()>().await;
            } => {
                if !std::mem::take(&mut resumed_from_suspend) {
                    // Leave and re-enter as Ctrl+Z does: every mode once more, and a full repaint.
                    reader.pause();
                    decoder.clear();
                    client.clear_pending_resize();
                    frame_driver.clear_resize();
                    erase_inline(inline.as_mut());
                    guard.release();
                    guard.resume()?;
                    let (cols, rows) = crate::terminal::measure();
                    if let Some(inline) = inline.as_mut() {
                        inline.set_size(cols, rows);
                    }
                    reader.resume();
                    client.decor.invalidate();
                    action_queue
                        .drain_rx_then_push(&mut action_rx, [Action::Resize { cols, rows }]);
                    frame_driver.schedule_frame();
                }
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
            Some(clients) = clients_rx.recv() => {
                if client_watch.finish(clients) {
                    // tmux redraws the placeholder cells for a client that attached later, but the uploads behind
                    // them went to the clients of that time: build every image again and send it again.
                    if let Some(sequence) = client.view.images.reupload(tmux_passthrough(&client.store)) {
                        client.writes.push(sequence);
                    }
                    if inline.is_none() {
                        guard.mark_desynced();
                    }
                    frame_driver.schedule_frame();
                }
            }
            Some(()) = recover_rx.recv() => {
                // Frames were dropped while the terminal did not read: resync inside CSI 2026 on the next frame.
                if inline.is_none() {
                    guard.mark_desynced();
                }
                frame_driver.schedule_frame();
            }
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
            Some(action) = action_rx.recv(), if action_queue.is_empty() => actions.push(action),
        }
        // Drain queued actions up to a per-tick cap in strict FIFO order (`action_rx` before `overflow`).
        const MAX_ACTION_BATCH: usize = 128;
        action_queue.drain_fifo(&mut action_rx, &mut actions, MAX_ACTION_BATCH);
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
        #[cfg(unix)]
        if runner.host.is_none() && lazy_host.is_some() {
            let draft = client.store.editor.text();
            let needs_catalog = draft.trim_start().starts_with('/')
                || draft
                    .split_whitespace()
                    .skip(1)
                    .any(|word| word.starts_with('/') && !word[1..].contains('/'));
            if needs_catalog {
                // Pre-warm the lazy host as soon as the user types a leading `/command` or inline
                // `/skill` so the full slash catalog, skills, and model list load while they type.
                client.effects.extend(crate::store::wire::request_resync(
                    &mut client.store,
                    "slash_prewarm",
                ));
            }
        }
        if let Some(saver) = draft_autosaver.as_mut() {
            saver.note_editor_with(
                client.store.editor.rev,
                || client.store.editor.draft_text(),
                now,
            );
            saver.flush_if_due_with(|| client.store.editor.draft_text(), now);
        }
        frame_driver.set_focused(client.store.app.focused);
        if batch.focus_gained {
            let _ = guard.reassert_modes();
            // The terminal may have switched light and dark while away: ask its colours again; the answer comes
            // back through the decoder, and the host hears only a changed appearance.
            let query = answers.ask_colors(now);
            let _ = crate::terminal::write_raw(&query);
            if tmux_passthrough(&client.store)
                && client.view.images.uses_kitty()
                && client_watch.begin()
            {
                let answer = clients_tx.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = answer.try_send(super::tmux_clients::list_clients());
                });
            }
        }
        if batch.stream {
            frame_driver.schedule_stream();
        }
        if batch.pointer {
            frame_driver.schedule_pointer();
        }
        if let Some(delay) = batch.resize {
            frame_driver.schedule_resize_in(delay);
        }
        match batch.redraw {
            Redraw::Now => frame_driver.schedule_frame(),
            Redraw::In(delay) => frame_driver.schedule_frame_in(delay),
            Redraw::None => {}
        }

        if !host_bound_logged && client.store.session.meta.session_id.is_some() {
            host_bound_logged = true;
            client.store.debug.record("startup.hostBound", || {
                vec![("ms", crate::debug_log::since_start_ms().to_string())]
            });
            client.store.debug.flush();
        }
        if !client.store.app.quit
            && client
                .view
                .layers
                .next_deadline(&client.store)
                .is_some_and(|due| due <= now)
            && client.tick_layers(now)
        {
            frame_driver.schedule_frame();
        }
        if !client.store.app.quit && frame_driver.take_due(Instant::now()) {
            let now = Instant::now();
            // A resize whose debounce ran out draws at its size from this frame; earlier frames keep the old one.
            let resized = client.due_resize(now);
            let drawn_cols = inline
                .as_ref()
                .map_or_else(|| guard.drawn_size().width, inline::Inline::cols);
            // Suppress stale wide-on-narrow PTY writes while a narrowing resize debounce is still pending.
            if resized.is_none() && client.is_narrowing_pending(drawn_cols) {
                if let Some(delay) = client.resize_in(now) {
                    frame_driver.schedule_resize_in(delay.max(Duration::from_millis(1)));
                }
            } else {
                let wall = wall_ms();
                // With `showHardwareCursor` off the terminal cursor stays at the editor's caret (for an IME) but hidden.
                let hide_cursor = !client.store.session.meta.settings.show_hardware_cursor;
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
                    let (drawn, written) =
                        guard.draw_synced(hide_cursor, |frame| client.render(frame, now, wall))?;
                    if !written {
                        // Frame was dropped at cap: `guard.desynced` is now true; retry once the output gate clears.
                        frame_driver.schedule_frame_in(frame::RETRY);
                    }
                    drawn
                };
                if !first_frame_logged {
                    first_frame_logged = true;
                    client.store.debug.record("startup.firstFrame", || {
                        vec![("ms", crate::debug_log::since_start_ms().to_string())]
                    });
                    client.store.debug.flush();
                    // Load the real model, catalog, and session snapshot in the background right after frame 0 paints,
                    // unless `OCTOCODE_LAZY_NODE=on-demand` explicitly holds the host until a service action.
                    #[cfg(unix)]
                    if runner.host.is_none()
                        && lazy_host.is_some()
                        && std::env::var("OCTOCODE_LAZY_NODE").ok().as_deref() != Some("on-demand")
                    {
                        client.effects.extend(crate::store::wire::request_resync(
                            &mut client.store,
                            "startup",
                        ));
                    }
                }
                frame_driver.drawn();
                client.request_after_draw(&mut frame_driver, &drawn, now);
                if client.view.images.uses_kitty() {
                    crate::terminal::note_kitty_images();
                }
                if drawn.repaint && inline.is_none() {
                    guard.mark_desynced();
                    frame_driver.schedule_frame();
                }
            }
        }
        // Bare pointer motion (?1003) only while something reacts to hover.
        let _ = guard.set_hover_tracking(hover::hover_wanted(
            &client.view,
            client.store.session.meta.settings.screen_reader,
        ));
    }
    // From here the process has `exit::GRACE` to end, however the restore and the exit transcript fare.
    if let Some(saver) = draft_autosaver.as_mut() {
        saver.flush_now(&client.store.editor.draft_text());
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v3_action_queue_preserves_strict_fifo_under_full_channel_load() {
        let (tx, mut rx) = mpsc::channel::<Action>(4);
        let mut queue = ActionQueue::default();
        // Fill channel to capacity with 4 ordered notices.
        for i in 0..4 {
            tx.try_send(Action::Notice {
                level: NoticeLevel::Info,
                text: format!("host-{i}"),
            })
            .expect("first 4 fit in bounded channel");
        }
        // Channel is now full: simulate post-$EDITOR handoff with Resize + ExternalEditorDone.
        queue.drain_rx_then_push(
            &mut rx,
            [
                Action::Resize {
                    cols: 100,
                    rows: 40,
                },
                Action::ExternalEditorDone(Ok("edited text".into())),
            ],
        );
        // Simulate a newly arriving host frame after the handoff while >1 batch sits in `overflow`.
        let _ = tx.try_send(Action::Notice {
            level: NoticeLevel::Info,
            text: "host-4".into(),
        });
        // A second handoff before the first drained: `host-4` is newer than everything already waiting.
        queue.drain_rx_then_push(&mut rx, [Action::Resize { cols: 90, rows: 30 }]);
        // Drain in small batches and assert strict FIFO order (`host-4` must never jump ahead of `host-0..editor`).
        let mut drained = Vec::new();
        while drained.len() < 8 {
            let before = drained.len();
            queue.drain_fifo(&mut rx, &mut drained, before + 2);
            assert!(drained.len() > before, "must make progress");
        }
        let labels: Vec<String> = drained
            .into_iter()
            .map(|a| match a {
                Action::Notice { text, .. } => text,
                Action::Resize { cols, rows } => format!("resize:{cols}x{rows}"),
                Action::ExternalEditorDone(Ok(s)) => format!("editor:{s}"),
                other => format!("{other:?}"),
            })
            .collect();
        assert_eq!(
            labels,
            vec![
                "host-0",
                "host-1",
                "host-2",
                "host-3",
                "resize:100x40",
                "editor:edited text",
                "host-4",
                "resize:90x30",
            ]
        );
    }
}
