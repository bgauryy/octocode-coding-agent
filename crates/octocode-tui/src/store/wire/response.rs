//! Response frames and the effects of what they report.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// response
// ---------------------------------------------------------------------------------------------------------------

pub(super) fn parse<T: serde::de::DeserializeOwned>(
    store: &mut Store,
    label: &str,
    data: Value,
) -> Option<T> {
    match serde_json::from_value(data) {
        Ok(value) => Some(value),
        Err(error) => {
            store.notice(
                NoticeLevel::Error,
                format!("Unexpected {label} response: {error}"),
            );
            None
        }
    }
}

pub(super) fn apply_response(store: &mut Store, response: ResponseFrame) -> Vec<Effect> {
    let Some(purpose) = store.requests.take(&response.id) else {
        store.debug.record("response.unknown_id", || {
            vec![
                ("id", response.id.clone()),
                ("ok", response.ok.to_string()),
                (
                    "bytes",
                    response.data.as_ref().map_or_else(|| "0".into(), json_len),
                ),
            ]
        });
        return Vec::new();
    };
    if !response.ok {
        if matches!(
            purpose,
            Purpose::App("setModel" | "setThinking") | Purpose::Rpc("set_thinking_level")
        ) {
            store.status.clear_optimistic();
        }
        match &purpose {
            Purpose::Rpc("remove_queued") => {
                super::super::status::on_queue_rpc(store, &response.id, None);
            }
            Purpose::Invoke(crate::protocol::InvokeOp::HoldQueuedInput) => {
                // Wake the list from its pending edit; the host error below explains why.
                store.status.held = None;
                store.status.held_rev += 1;
            }
            Purpose::History => {
                super::super::history::on_failed(&mut store.transcript, &response.id);
            }
            // A body the host no longer has is marked in the cell, not reported.
            Purpose::AssetRead(asset_id) if super::super::history::owns_asset(store, asset_id) => {
                let mut effects = super::super::history::on_asset_failed(store, asset_id);
                if let Some(confirm) = store.app.copy_pending {
                    effects.extend(super::super::copy_last_reply(store, confirm));
                }
                return effects;
            }
            _ => {}
        }
        let error = response.error.unwrap_or_else(|| "failed".to_string());
        // A terminal event can overtake the reply to a stop. The host correctly
        // refused the stale run ID. Keep a new turn free of that obsolete notice.
        if error == "Run changed"
            && let Purpose::Abort(id) = &purpose
            && store.session.run_id.as_ref() != Some(id)
        {
            return Vec::new();
        }
        store.notice(NoticeLevel::Error, format!("{}: {error}", purpose.label()));
        // A line the host could not take goes back to the editor.
        if let Purpose::Submit {
            draft: Some(draft), ..
        } = purpose
        {
            super::super::restore_draft(store, draft);
        }
        return Vec::new();
    }
    let data = response.data.unwrap_or(Value::Null);
    match purpose {
        Purpose::App(_) | Purpose::Abort(_) => {
            if matches!(purpose, Purpose::App("setModel" | "setThinking")) {
                store.status.clear_optimistic();
            }
            if let Some(receipt) = parse::<crate::protocol::Receipt>(store, "command", data) {
                if receipt.status == ReceiptStatus::Failed {
                    store.notice(
                        NoticeLevel::Error,
                        receipt
                            .message
                            .clone()
                            .unwrap_or_else(|| "Command failed".to_string()),
                    );
                }
                restore_withdrawn(store, receipt.withdrawn.as_deref());
            }
            Vec::new()
        }
        Purpose::Submit { label, draft } => match parse::<SubmitOutcome>(store, &label, data) {
            Some(outcome) => apply_submit(store, outcome, draft),
            None => Vec::new(),
        },
        Purpose::Rpc("remove_queued") => {
            super::super::status::on_queue_rpc(store, &response.id, Some(&data));
            Vec::new()
        }
        Purpose::Rpc(kind) => {
            if kind == "set_thinking_level" {
                store.status.clear_optimistic();
            }
            apply_rpc_data(store, kind, data)
        }
        Purpose::SessionsList => {
            if let Some(list) = parse::<SessionList>(store, "sessions", data) {
                store.overlay.data.sessions = Some(list.sessions);
                store.overlay.data.session_extras = list.extras;
                store.overlay.data.sessions_rev += 1;
            }
            Vec::new()
        }
        Purpose::SessionsRemove => {
            if let Some(removal) =
                parse::<crate::protocol::SessionRemoval>(store, "session removal", data)
            {
                if let Some(sessions) = store.overlay.data.sessions.as_mut() {
                    sessions.retain(|session| !removal.removed.contains(&session.path));
                }
                store.overlay.data.session_removal = Some(removal);
                store.overlay.data.session_removal_rev += 1;
            }
            Vec::new()
        }
        // The renamed row takes the listed one's place.
        Purpose::SessionsRename => {
            if let Some(renamed) =
                parse::<crate::protocol::SessionInfo>(store, "session rename", data)
                && let Some(row) =
                    store.overlay.data.sessions.as_mut().and_then(|sessions| {
                        sessions.iter_mut().find(|row| row.path == renamed.path)
                    })
            {
                *row = renamed;
                store.overlay.data.sessions_rev += 1;
            }
            Vec::new()
        }
        Purpose::SettingsList { project } => {
            if let Some(list) = parse::<crate::protocol::SettingsList>(store, "settings", data)
                && project == store.overlay.data.settings_project_scope
            {
                store.overlay.data.settings = Some(list.settings);
            }
            Vec::new()
        }
        Purpose::ThemesList => {
            if let Some(list) = parse::<crate::protocol::ThemeList>(store, "themes", data) {
                store.overlay.data.themes = Some(list);
            }
            Vec::new()
        }
        Purpose::History => match parse::<History>(store, "history", data) {
            Some(history) => super::super::history::on_page(store, &response.id, history),
            None => {
                super::super::history::on_failed(&mut store.transcript, &response.id);
                Vec::new()
            }
        },
        Purpose::AssetRead(asset_id) => {
            if let Some(payload) = parse::<crate::protocol::AssetPayload>(store, "asset", data) {
                store.transcript.store_asset(asset_id.clone(), payload);
                store.transcript.touch_asset(&asset_id);
                let mut effects = super::super::history::on_asset_loaded(store, &asset_id);
                if let Some(confirm) = store.app.copy_pending {
                    effects.extend(super::super::copy_last_reply(store, confirm));
                }
                return effects;
            }
            Vec::new()
        }
        Purpose::Invoke(op) => super::super::status::on_invoke(store, op, &data),
        // A terminal editor the host chose for a path runs in the foreground, like `$EDITOR`.
        Purpose::Open => match parse::<OpenResult>(store, "open", data) {
            Some(OpenResult { run: Some(run) }) if !run.command.is_empty() => {
                vec![Effect::RunForeground {
                    command: run.command,
                    args: run.args,
                }]
            }
            _ => Vec::new(),
        },
        // The chip arrives in the next `host.footer`.
        Purpose::SettingsSet | Purpose::ThemeSet | Purpose::PermissionCycle => Vec::new(),
    }
}

/// What a Stop withdrew (it reached the host before a `clear_queue` did), as the `abort` receipt and the
/// `stopActiveWork` answer carry it: before the draft, as the `clear_queue` answer restores the rest.
pub(in crate::store) fn restore_withdrawn(store: &mut Store, withdrawn: Option<&[String]>) {
    if let Some(withdrawn) = withdrawn.filter(|items| !items.is_empty()) {
        super::super::editor::reduce(
            store,
            super::super::EditorAction::PrependText(withdrawn.join("\n\n")),
        );
    }
}

/// What the client does with a `submit` outcome (WIRE.md 5.1).
fn apply_submit(store: &mut Store, outcome: SubmitOutcome, draft: Option<Draft>) -> Vec<Effect> {
    match outcome {
        // The editor cleared when the line went out; the queue and `host.queue` show what waits.
        SubmitOutcome::Sent(_) | SubmitOutcome::Queued(_) | SubmitOutcome::Held(_) => Vec::new(),
        SubmitOutcome::Ran(ran) => {
            if let Some(message) = ran.message.filter(|message| !message.trim().is_empty()) {
                store
                    .transcript
                    .push_owned_notice(NoticeLevel::Info, message, ran.owner, ran.link);
            }
            Vec::new()
        }
        SubmitOutcome::Report(report) => {
            store.transcript.put_report(
                report.id,
                Report {
                    title: report.title,
                    markdown: report.markdown,
                },
            );
            Vec::new()
        }
        SubmitOutcome::Open(open) => open_view(store, open),
        // A typed `/copy` answers with a status line; one a key or a menu sent (no draft) flashes, as ctrl+x does.
        SubmitOutcome::Copy(_) => {
            let confirm = if draft.is_some() {
                super::super::CopyConfirm::Status
            } else {
                super::super::CopyConfirm::Flash
            };
            super::super::copy_last_reply(store, confirm)
        }
        SubmitOutcome::Mouse(mouse) => {
            let on = mouse.capture.unwrap_or(!store.app.mouse_capture);
            super::super::reduce(store, Action::SetMouseCapture(on))
        }
        // `editor{text: ""}` answers an empty Enter with nothing carried.
        SubmitOutcome::Editor(editor) => {
            if !editor.text.is_empty() {
                store.editor.set_text(&editor.text);
            }
            Vec::new()
        }
        SubmitOutcome::Exit(_) => {
            store.app.quit = true;
            Vec::new()
        }
        SubmitOutcome::Refused(refused) => {
            if let Some(draft) = draft {
                super::super::restore_draft(store, draft);
            }
            store.notice(NoticeLevel::Warning, refused.message);
            Vec::new()
        }
        SubmitOutcome::Unknown { type_name, .. } => {
            store.notice(
                NoticeLevel::Warning,
                format!("Unknown command outcome `{type_name}`"),
            );
            Vec::new()
        }
    }
}

/// `open{view, query}`: one of the client's own views.
pub(super) fn open_view(store: &mut Store, open: SlashOpen) -> Vec<Effect> {
    let query = open.query.filter(|query| !query.is_empty());
    let kind = match open.view.as_str() {
        // `/model <term>` that matched no model opens the picker searching for it.
        "model" => {
            store.overlay.data.model_query = query;
            OverlayKind::ModelPicker
        }
        "thinking" => OverlayKind::ThinkingPicker,
        "tree" => OverlayKind::TreePicker,
        "fork" => OverlayKind::ForkPicker,
        "settings" => OverlayKind::SettingsPicker,
        "hotkeys" => OverlayKind::Hotkeys,
        "queue" => OverlayKind::QueueList,
        "links" => OverlayKind::Links,
        "commands" => OverlayKind::Commands { query },
        "search" => {
            return super::super::reduce(store, Action::Transcript(TranscriptAction::OpenSearch));
        }
        other => {
            store.notice(
                NoticeLevel::Warning,
                format!("This terminal has no `{other}` view"),
            );
            return Vec::new();
        }
    };
    super::super::overlay::reduce(store, OverlayAction::Open(kind))
}

fn apply_rpc_data(store: &mut Store, kind: &'static str, data: Value) -> Vec<Effect> {
    let text_field = |field: &str| data.get(field).and_then(Value::as_str).map(str::to_string);
    let cancelled = data.get("cancelled").and_then(Value::as_bool) == Some(true);
    match kind {
        "get_tree" => {
            store.overlay.data.tree = Some(crate::protocol::TreeData::decode(&data));
            store.overlay.data.tree_rev += 1;
        }
        "get_fork_messages" => {
            let messages = data.get("messages").cloned().unwrap_or(Value::Null);
            store.overlay.data.fork_messages = parse(store, "fork messages", messages);
        }
        "get_available_thinking_levels" => {
            if let Some(levels) =
                parse::<crate::protocol::ThinkingLevels>(store, "thinking levels", data)
            {
                store.overlay.data.thinking_levels = Some(levels.levels);
            }
        }
        // The messages Esc took back, whole.
        "clear_queue" => {
            if let Some(cleared) =
                parse::<crate::protocol::ClearedQueue>(store, "cleared queue", data)
            {
                let text = cleared.text();
                if !text.is_empty() {
                    super::super::editor::reduce(
                        store,
                        super::super::EditorAction::PrependText(text),
                    );
                }
            }
        }
        "fork" if !cancelled => {
            if let Some(text) = text_field("text") {
                store.editor.set_text(&text);
            }
        }
        "fork" if cancelled => {
            store.notice(NoticeLevel::Info, "Cancelled");
        }
        _ => {}
    }
    Vec::new()
}
