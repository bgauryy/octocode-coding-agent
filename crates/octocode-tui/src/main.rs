#![allow(unreachable_pub)]

mod clipboard;
mod ipc;
mod picker;
mod protocol;
mod state;
mod terminal;
mod theme;
mod ui;

use anyhow::Result;
use crossterm::event::{Event, EventStream, KeyCode, KeyEventKind, KeyModifiers, MouseEventKind};
use futures::StreamExt;
use ipc::IpcClient;
use protocol::{ApplicationEvent, ApplicationMessage, ContentBlock, OutgoingCommand};
use state::{AppState, ModalState};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use terminal::TerminalGuard;
use theme::Theme;
use tokio::time::{self, MissedTickBehavior};

struct CliArgs {
    socket: Option<PathBuf>,
    theme: Option<PathBuf>,
    inline: bool,
    demo: bool,
}

fn parse_args() -> CliArgs {
    let mut args = std::env::args().skip(1);
    let mut cli = CliArgs {
        socket: None,
        theme: None,
        inline: false,
        demo: false,
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => cli.socket = args.next().map(PathBuf::from),
            "--theme" => cli.theme = args.next().map(PathBuf::from),
            "--inline" => cli.inline = true,
            "--demo" => cli.demo = true,
            _ => {}
        }
    }
    cli
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = parse_args();
    let theme = cli
        .theme
        .as_deref()
        .map(Theme::load_from_file)
        .unwrap_or_default();

    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut state = AppState::new(theme, Vec::new());

    // Index workspace files in the background so TTY startup is instant
    let (files_tx, files_rx_inner) = tokio::sync::oneshot::channel::<Vec<String>>();
    let mut files_rx = Some(files_rx_inner);
    tokio::task::spawn_blocking(move || {
        let files = picker::index_workspace_files(&cwd, 5000);
        let _ = files_tx.send(files);
    });

    let mut ipc = if let Some(sock) = cli.socket {
        Some(IpcClient::connect_unix(sock).await?)
    } else {
        if cli.demo {
            state.connected = true;
            state.phase = "demo".to_string();
            state.push_notice(
                "info",
                "Standalone demo mode — try @file, /help, Ctrl+F search, Ctrl+O tools".to_string(),
            );
        }
        None
    };

    let mut guard = TerminalGuard::enter(cli.inline)?;
    let mut events = EventStream::new();

    // 60fps render coalescing tick + spinner tick counter + 24ms resize debounce
    let mut tick = time::interval(Duration::from_millis(16));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut frame_ticks: u8 = 0;
    let mut resize_deadline: Option<Instant> = None;
    let mut dirty = true;

    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut sighup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;

    loop {
        if dirty {
            guard.draw_synced(|f| ui::render(f, &state))?;
            dirty = false;
        }
        if state.should_quit {
            break;
        }

        tokio::select! {
            _ = tick.tick() => {
                if let Some(deadline) = resize_deadline
                    && Instant::now() >= deadline
                {
                    resize_deadline = None;
                    dirty = true;
                }
                if state.is_busy() {
                    frame_ticks = frame_ticks.wrapping_add(1);
                    if frame_ticks.is_multiple_of(8) {
                        state.spinner_tick = state.spinner_tick.wrapping_add(1);
                        dirty = true;
                    }
                }
            }
            _ = async {
                #[cfg(unix)]
                {
                    tokio::select! {
                        _ = sigterm.recv() => {},
                        _ = sighup.recv() => {},
                    }
                }
                #[cfg(not(unix))]
                {
                    std::future::pending::<()>().await;
                }
            } => {
                state.should_quit = true;
            }
            Some(Ok(ev)) = events.next() => {
                if matches!(ev, Event::Resize(_, _)) {
                    resize_deadline = Some(Instant::now() + Duration::from_millis(24));
                    continue;
                }
                let prev_mouse = state.mouse_capture;
                let prev_msgs = state.messages.len();
                handle_terminal_event(&mut state, ev, ipc.as_ref());
                if state.mouse_capture != prev_mouse {
                    let _ = guard.set_mouse_capture(state.mouse_capture);
                }
                if cli.inline && state.messages.len() > prev_msgs
                    && let Some(last) = state.messages.last()
                {
                    let mut out = vec![format!("[{}]", last.role)];
                    for block in &last.content {
                        if let ContentBlock::Text { text } = block {
                            out.extend(text.lines().map(String::from));
                        }
                    }
                    let _ = guard.commit_inline_lines(&out);
                }
                dirty = true;
            }
            res = async {
                match files_rx.as_mut() {
                    Some(rx) => rx.await,
                    None => std::future::pending().await,
                }
            } => {
                files_rx = None;
                if let Ok(files) = res {
                    state.workspace_files = files;
                    state.refresh_picker();
                    dirty = true;
                }
            }
            wire_opt = async {
                match ipc.as_mut() {
                    Some(c) => c.rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some(wire) = wire_opt {
                    state.apply_wire(wire);
                } else {
                    state.connected = false;
                    state.phase = "disconnected".to_string();
                    state.push_notice("warning", "Disconnected from Octocode backend".to_string());
                    ipc = None;
                }
                dirty = true;
            }
        }
    }

    Ok(())
}

fn handle_slash_command(state: &mut AppState, cmd: &str) -> bool {
    match cmd {
        "/quit" => {
            state.should_quit = true;
            true
        }
        "/model" => {
            state.modal = Some(ModalState::ModelSelector { selected: 0 });
            true
        }
        "/clear" => {
            state.messages.clear();
            state.scroll_from_bottom = 0;
            true
        }
        "/search" => {
            state.search_active = true;
            true
        }
        "/tools" => {
            state.tools_expanded = !state.tools_expanded;
            true
        }
        "/copy" => {
            copy_last_reply(state);
            true
        }
        "/help" => {
            state.push_notice(
                "info",
                "Enter: send · Alt+Enter: newline · @: files · /: cmds · Ctrl+F: search · Ctrl+O: tools · Ctrl+Y: copy · Ctrl+Z: undo · Ctrl+C: quit".to_string(),
            );
            true
        }
        _ => false,
    }
}

fn copy_last_reply(state: &mut AppState) {
    if let Some(text) = state.last_assistant_text() {
        match clipboard::copy_to_clipboard(&text) {
            Ok(()) => state.push_notice("info", "Copied last assistant reply".to_string()),
            Err(e) => state.push_notice("error", format!("Clipboard failed: {e}")),
        }
    } else {
        state.push_notice("info", "No assistant reply to copy".to_string());
    }
}

fn handle_terminal_event(state: &mut AppState, ev: Event, ipc: Option<&IpcClient>) {
    match ev {
        Event::Key(key) if key.kind == KeyEventKind::Press => {
            if state.modal.is_some() {
                handle_modal_key(state, key.code, key.modifiers, ipc);
                return;
            }
            if state.search_active {
                match (key.code, key.modifiers) {
                    (KeyCode::Esc, _) | (KeyCode::Enter, _) => state.search_active = false,
                    (KeyCode::Backspace, _) => {
                        state.search_query.pop();
                    }
                    (KeyCode::Char('c'), m) if m.contains(KeyModifiers::CONTROL) => {
                        state.search_active = false;
                    }
                    (KeyCode::Char(ch), m) if !m.contains(KeyModifiers::CONTROL) => {
                        state.search_query.push(ch);
                    }
                    _ => {}
                }
                return;
            }

            if let Some(picker) = state.picker.as_mut() {
                match key.code {
                    KeyCode::Up => {
                        picker.selected = picker.selected.saturating_sub(1);
                        return;
                    }
                    KeyCode::Down => {
                        if picker.selected + 1 < picker.items.len() {
                            picker.selected += 1;
                        }
                        return;
                    }
                    KeyCode::Tab => {
                        state.accept_picker();
                        return;
                    }
                    KeyCode::Esc => {
                        state.picker = None;
                        return;
                    }
                    _ => {}
                }
            }

            match (key.code, key.modifiers) {
                (KeyCode::Char('c'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.should_quit = true;
                }
                (KeyCode::Char('f'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.search_active = !state.search_active;
                }
                (KeyCode::Char('o'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.tools_expanded = !state.tools_expanded;
                    state.bump_transcript();
                }
                (KeyCode::Char('m'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.mouse_capture = !state.mouse_capture;
                    let msg = if state.mouse_capture {
                        "Mouse capture ON (scroll with wheel)"
                    } else {
                        "Mouse capture OFF (native terminal text selection enabled)"
                    };
                    state.push_notice("info", msg.to_string());
                }
                (KeyCode::Char('y'), m) if m.contains(KeyModifiers::CONTROL) => {
                    copy_last_reply(state);
                }
                (KeyCode::Char('z'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.undo();
                }
                (KeyCode::Char('u'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.kill_line();
                }
                (KeyCode::Char('w'), m) if m.contains(KeyModifiers::CONTROL) => {
                    state.kill_word();
                }
                (KeyCode::Esc, _) => {
                    if state.is_busy() {
                        let id = state.next_command_id();
                        if let Some(c) = ipc {
                            let _ = c.tx.send(OutgoingCommand::Abort { command_id: id });
                        }
                    }
                }
                (KeyCode::Enter, m)
                    if m.contains(KeyModifiers::SHIFT) || m.contains(KeyModifiers::ALT) =>
                {
                    state.insert_char('\n');
                }
                (KeyCode::Enter, _) => {
                    if state.picker.is_some() {
                        state.accept_picker();
                        return;
                    }
                    if let Some(text) = state.take_input() {
                        if text.starts_with('/') && handle_slash_command(state, &text) {
                            return;
                        }
                        let id = state.next_command_id();
                        if let Some(c) = ipc {
                            let cmd = if state.is_busy() {
                                OutgoingCommand::Steer {
                                    command_id: id,
                                    text,
                                }
                            } else {
                                OutgoingCommand::Prompt {
                                    command_id: id,
                                    text,
                                }
                            };
                            let _ = c.tx.send(cmd);
                        } else {
                            state.apply_event(ApplicationEvent::MessageStarted {
                                message: ApplicationMessage {
                                    id: format!("local-{id}"),
                                    role: "user".to_string(),
                                    content: vec![ContentBlock::Text { text }],
                                    text: None,
                                    error_message: None,
                                },
                            });
                        }
                    }
                }
                (KeyCode::Backspace, _) => state.backspace(),
                (KeyCode::Left, _) => state.move_left(),
                (KeyCode::Right, _) => state.move_right(),
                (KeyCode::PageUp, _) => state.scroll_up(10),
                (KeyCode::PageDown, _) => state.scroll_down(10),
                (KeyCode::End, _) => state.scroll_from_bottom = 0,
                (KeyCode::Char(ch), m) if !m.contains(KeyModifiers::CONTROL) => {
                    state.insert_char(ch);
                }
                _ => {}
            }
        }
        Event::Paste(text) => state.insert_str(&text),
        Event::Mouse(mouse) => match mouse.kind {
            MouseEventKind::ScrollUp => state.scroll_up(3),
            MouseEventKind::ScrollDown => state.scroll_down(3),
            _ => {}
        },
        _ => {}
    }
}

fn handle_modal_key(
    state: &mut AppState,
    code: KeyCode,
    modifiers: KeyModifiers,
    ipc: Option<&IpcClient>,
) {
    match code {
        KeyCode::Esc => {
            state.modal = None;
        }
        KeyCode::Up => match state.modal.as_mut() {
            Some(ModalState::Awaiting { selected, .. })
            | Some(ModalState::ModelSelector { selected }) => {
                *selected = selected.saturating_sub(1);
            }
            None => {}
        },
        KeyCode::Down => match state.modal.as_mut() {
            Some(ModalState::Awaiting {
                dialog, selected, ..
            }) => {
                if *selected + 1 < dialog.options.len() {
                    *selected += 1;
                }
            }
            Some(ModalState::ModelSelector { selected }) if *selected + 1 < state.models.len() => {
                *selected += 1;
            }
            Some(ModalState::ModelSelector { .. }) | None => {}
        },
        KeyCode::Backspace => {
            if let Some(ModalState::Awaiting { free_text, .. }) = state.modal.as_mut() {
                free_text.pop();
            }
        }
        KeyCode::Char(ch) if !modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(ModalState::Awaiting {
                dialog, free_text, ..
            }) = state.modal.as_mut()
                && dialog.options.is_empty()
            {
                free_text.push(ch);
            }
        }
        KeyCode::Enter => {
            let Some(modal) = state.modal.take() else {
                return;
            };
            match modal {
                ModalState::Awaiting {
                    dialog,
                    selected,
                    free_text,
                } => {
                    let id = state.next_command_id();
                    let (choice, text) = if let Some(opt) = dialog.options.get(selected) {
                        (Some(opt.id.clone()), None)
                    } else {
                        (None, Some(free_text))
                    };
                    if let Some(c) = ipc {
                        let _ = c.tx.send(OutgoingCommand::Answer {
                            command_id: id,
                            dialog_id: dialog.id,
                            choice,
                            text,
                        });
                    }
                }
                ModalState::ModelSelector { selected } => {
                    if let Some(model) = state.models.get(selected).cloned() {
                        let id = state.next_command_id();
                        if let Some(c) = ipc {
                            let _ = c.tx.send(OutgoingCommand::SetModel {
                                command_id: id,
                                provider: model.provider,
                                model_id: model.id,
                            });
                        }
                    }
                }
            }
        }
        _ => {}
    }
}
