//! `ui.request` frames.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// ui.request
// ---------------------------------------------------------------------------------------------------------------

fn notice_level(kind: Option<&str>) -> NoticeLevel {
    match kind {
        Some("warning") => NoticeLevel::Warning,
        Some("error") => NoticeLevel::Error,
        _ => NoticeLevel::Info,
    }
}

pub(super) fn apply_ui_request(store: &mut Store, request: UiRequest) -> Vec<Effect> {
    match request {
        UiRequest::Notify(notify) => {
            let level = notice_level(notify.notify_type.as_deref());
            if notify.link.is_none() && store.transcript.repeats_wire_notice(level, &notify.message)
            {
                return Vec::new();
            }
            store.transcript.push_owned_notice(
                notice_level(notify.notify_type.as_deref()),
                notify.message,
                notify.owner,
                notify.link,
            );
            Vec::new()
        }
        UiRequest::SetWidget(widget) => {
            // `ui::working` renders `session.phase` natively; ignore the host's duplicate `octocode-phase` widget.
            if widget.widget_key == "octocode-phase" {
                return Vec::new();
            }
            match widget.widget_lines {
                Some(lines) => {
                    let placement = match widget.widget_placement.as_deref() {
                        Some("belowEditor") => WidgetPlacement::BelowEditor,
                        _ => WidgetPlacement::AboveEditor,
                    };
                    store
                        .status
                        .widgets
                        .insert(widget.widget_key, Widget { lines, placement });
                }
                None => {
                    store.status.widgets.remove(&widget.widget_key);
                }
            }
            Vec::new()
        }
        // The host builds the title (`registerNotify`); the client only writes it.
        UiRequest::SetTitle(title) => vec![Effect::SetTitle(title.title)],
        // `prepend` keeps what was typed since, after the text (a prompt Esc stopped before the model saw it).
        UiRequest::SetEditorText(text) if text.prepend => {
            super::super::editor::reduce(store, super::super::EditorAction::PrependText(text.text))
        }
        UiRequest::SetEditorText(text) => {
            store.editor.set_text(&text.text);
            Vec::new()
        }
        UiRequest::OpenView(open) => open_view(
            store,
            SlashOpen {
                view: open.view,
                query: open.query,
            },
        ),
        UiRequest::RunForeground(run) if !run.command.is_empty() => vec![Effect::RunForeground {
            command: run.command,
            args: run.args,
        }],
        UiRequest::RunForeground(_) => Vec::new(),
        dialog @ (UiRequest::Select(_)
        | UiRequest::Confirm(_)
        | UiRequest::Input(_)
        | UiRequest::Editor(_)
        | UiRequest::Ask(_)
        | UiRequest::Trust(_)
        | UiRequest::ThemeSelect(_)
        | UiRequest::Page(_)) => {
            store.overlay.push_ui_request(dialog);
            Vec::new()
        }
        UiRequest::PickSession(request) => {
            // The session picker draws it (`ui/modals/session.rs`); its rows come from `sessions.list{picker}`, with
            // the transcript matches of a search it opens with.
            let (picker, scope) = (request.id.clone(), request.initial_scope.clone());
            let list = match request
                .initial_query
                .clone()
                .filter(|query| !query.trim().is_empty())
            {
                Some(query) => crate::store::Outgoing::SessionsSearch {
                    picker,
                    scope,
                    query,
                },
                None => crate::store::Outgoing::SessionsListPicker { picker, scope },
            };
            store.overlay.data.sessions = None;
            store.overlay.data.session_extras.clear();
            store
                .overlay
                .push_ui_request(UiRequest::PickSession(request));
            store.send(list).into_iter().collect()
        }
        // The working row's text and indicator (`registerActivity` in client mode); absent fields restore the default.
        UiRequest::SetWorkingMessage(request) => {
            store.status.working_message = request.message.filter(|message| !message.is_empty());
            Vec::new()
        }
        UiRequest::SetWorkingIndicator(request) => {
            store.status.working_frames = request.frames;
            store.status.working_interval = request
                .interval_ms
                .filter(|ms| *ms > 0)
                .map(std::time::Duration::from_millis);
            Vec::new()
        }
        UiRequest::TerminalDiagnostics(request) => {
            vec![Effect::TerminalDiagnostics { id: request.id }]
        }
        UiRequest::Unknown { type_name, raw } => {
            // A dialog this client cannot draw must not leave the host waiting.
            match raw.get("id").and_then(Value::as_str) {
                Some(id) => vec![Effect::Send(ClientFrame::UiResponse {
                    response: UiResponse::new(id, UiAnswer::Cancelled(true)),
                })],
                None => {
                    store.notice(
                        NoticeLevel::Warning,
                        format!("Ignored host UI request `{type_name}`"),
                    );
                    Vec::new()
                }
            }
        }
    }
}
