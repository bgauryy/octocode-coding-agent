//! Event frames: messages, tools, activities and run outcomes.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------------

pub(super) fn apply_event_frame(store: &mut Store, frame: EventFrame) -> Vec<Effect> {
    let Some(cursor) = store.session.cursor.clone() else {
        return request_resync(store, "event before snapshot");
    };
    if frame.cursor.session_id != store.session.session_id {
        store.debug.record("event.other_session", || {
            vec![
                ("session", frame.cursor.session_id.clone()),
                ("sequence", frame.cursor.sequence.to_string()),
            ]
        });
        return Vec::new();
    }
    if frame.cursor.epoch != cursor.epoch {
        return request_resync(store, "epoch changed");
    }
    if frame.cursor.sequence <= cursor.sequence {
        return Vec::new();
    }
    if frame.cursor.sequence != cursor.sequence + 1 {
        // The host folds a run of deltas or tool progress into one frame that names the first sequence it covers.
        let continues = frame.from_sequence == Some(cursor.sequence + 1)
            && frame
                .from_sequence
                .is_some_and(|from| from < frame.cursor.sequence);
        let coalesced = continues
            && match &frame.event {
                ApplicationEvent::MessageDelta(delta) => {
                    delta.text.is_some() || delta.block.is_some()
                }
                ApplicationEvent::ToolProgress(_) => true,
                _ => false,
            };
        if !coalesced {
            return request_resync(store, "sequence gap");
        }
    }
    match apply_event(store, frame.event) {
        Ok(effects) => {
            store.session.cursor = Some(frame.cursor);
            effects
        }
        Err(reason) => request_resync(store, reason),
    }
}

fn apply_event(store: &mut Store, event: ApplicationEvent) -> Result<Vec<Effect>, &'static str> {
    let mut effects = Vec::new();
    super::super::next_steps::observe(store, &event);
    match event {
        ApplicationEvent::ApplicationError(error) => {
            let id = CellId::Error(error.id.clone());
            let key = match store.transcript.get(&id) {
                Some(cell) => cell.key,
                None => store.transcript.key_after_last(),
            };
            store.transcript.upsert(id, key, CellBody::Error(error));
        }
        ApplicationEvent::SessionModel(event) => store.session.model = event.model,
        // `crates/octocode-tui/WIRE.md` §ui.request `notify`: the live notice activity that repeats a drawn notice is dropped.
        ApplicationEvent::SessionActivity(event)
            if store.transcript.repeats_local_notice(&event.activity) => {}
        // The host's stall notice is for clients without a status line; the working row and the editor border show it.
        ApplicationEvent::SessionActivity(event) if event.activity.is_stall_notice() => {}
        ApplicationEvent::SessionActivity(event) => apply_activity(store, event.activity),
        ApplicationEvent::SessionReset(mut event) => {
            reconcile_replies(store, &mut event.messages, store.session.streaming, true);
            observe_thinking(store, &event.messages);
            let retried = replayed_retries(&event.messages, &event.activities);
            store.transcript.replace_wire(wire_cells(
                event.messages,
                event.tools,
                event.activities,
                event.errors,
            ));
            store.transcript.mark_replayed_retries(retried);
            store.transcript.retire_shell_output();
            super::super::history::on_window(
                &mut store.transcript,
                event.activity_before,
                event.has_more_activities,
            );
            effects.extend(super::super::history::asset_requests(store));
        }
        ApplicationEvent::MessageStarted(mut event)
        | ApplicationEvent::MessageCompleted(mut event) => {
            let id = CellId::Message(event.message.id.clone());
            // An authoritative late body can enrich a stopped reply, never restart it.
            if event.message.role == "assistant"
                && let Some(previous) = store.transcript.get(&id).and_then(|c| c.message())
                && previous.status == Some(MessageStatus::Aborted)
            {
                event.message.complete = true;
                event.message.status = Some(MessageStatus::Aborted);
                event.message.stop_reason = Some("aborted".into());
            }
            // Thinking spans are timed as the message changes, drawn or not (`observeThinking`).
            store
                .transcript
                .thinking_spans
                .observe_message(&event.message, store.now);
            upsert_message(store, event.message);
            // A final message's truncated bodies.
            effects.extend(super::super::history::message_requests(store, &id));
        }
        ApplicationEvent::MessageDelta(delta) => {
            let id = CellId::Message(delta.message_id.clone());
            let now = store.now;
            let applied = store
                .transcript
                .update_message(&id, now, |message| match &delta.block {
                    Some(block) => append_block(message, block, &delta.delta)
                        .ok_or("delta does not extend its block"),
                    None => {
                        let replacement =
                            delta.text.is_some() || delta.content.is_some() || delta.full.is_some();
                        match &delta.text {
                            Some(text) => message.text.clone_from(text),
                            None => message.text.push_str(&delta.delta),
                        }
                        if replacement {
                            message.content = delta.content;
                            message.full = delta.full;
                        }
                        Ok(())
                    }
                });
            applied.ok_or("delta for an unknown message")??;
        }
        ApplicationEvent::ToolStarted(event) => {
            upsert_tool(store, event, ToolPhase::Running);
        }
        ApplicationEvent::ToolProgress(event) => {
            upsert_tool(store, event, ToolPhase::Running);
        }
        ApplicationEvent::ToolCompleted(event) => {
            let id = upsert_tool(store, event, ToolPhase::Completed);
            effects.extend(super::super::history::tool_requests(store, &id));
        }
        ApplicationEvent::RunStarted(event) => {
            if store
                .session
                .run_id
                .as_ref()
                .is_some_and(|id| id != &event.run_id)
            {
                store
                    .transcript
                    .settle_incomplete_messages(store.now, false, None);
            }
            store.session.run_id = Some(event.run_id);
            store.session.streaming = true;
            store.session.wait_started_at = None;
            sync_working(store, None);
        }
        ApplicationEvent::RunSettled(event) => {
            if store
                .session
                .run_id
                .as_ref()
                .is_some_and(|id| id != &event.run_id)
            {
                return Ok(effects);
            }
            store.session.run_id = None;
            store.session.streaming = false;
            store.transcript.settle_incomplete_messages(
                store.now,
                event.aborted,
                event.outcome.as_ref(),
            );
            sync_wait_clock(store);
            sync_working(store, None);
            if let Some(outcome) = event.outcome {
                show_run_outcome(store, outcome);
            }
        }
        // The queue comes from `host.queue` alone; this event only reaches the stream's sequence check (and a hold
        // the closed list left behind).
        ApplicationEvent::QueueChanged(_) => {
            effects.extend(super::super::status::release_orphaned_hold(store));
        }
        ApplicationEvent::SessionStatus(event) => {
            // The detail and the deadline belong to this status: an event without them clears the earlier ones.
            store.status.compaction = compaction_info(&event.status, event.compaction);
            store.session.status = event.status;
            store.session.status_detail = event.detail.filter(|detail| !detail.is_empty());
            store.session.status_until = event.until;
            store.session.status_retry = event.retry;
        }
        // The phase, the title and the footer read it; the dialog itself comes as `ui.request` (`crates/octocode-tui/WIRE.md` 4.1).
        ApplicationEvent::SessionAwaiting(event) => store.session.awaiting = event.awaiting,
        ApplicationEvent::SessionPhase(event) => {
            store.session.phase = Some(event.phase);
            store.session.job_started_at = event.job_started_at;
            sync_wait_clock(store);
            sync_working(store, None);
        }
        ApplicationEvent::CommandReceipt(event) => {
            if event.receipt.status == crate::protocol::ReceiptStatus::Failed {
                let _ = store.requests.take(&event.receipt.id);
                let message = event.receipt.message.filter(|message| !message.is_empty());
                store.notice(
                    NoticeLevel::Error,
                    message.as_deref().unwrap_or("The command failed"),
                );
            }
        }
        ApplicationEvent::SessionUsage(event) => store.session.usage = Some(event.usage),
        // The footer's quota chip comes from `host.footer`.
        ApplicationEvent::SessionQuota(_) => {}
        ApplicationEvent::SessionModels(event) => {
            store.session.models = event.models;
            store.session.startup_model = event.startup_model;
        }
        ApplicationEvent::Unknown { type_name, raw } => {
            store.debug.record("event.unknown", || {
                vec![("type", type_name), ("bytes", json_len(&raw))]
            });
        }
    }
    Ok(effects)
}

/// A live or replayed activity: a retry's start marks the attempt that failed as retried and a cancel before the retry
/// takes that back (`markRetriedAttempt`); an in-flight retry cancel whose retried reply already shows `Interrupted`
/// drops its duplicate cancel row; a feature's row goes above a reply that streams (`addAboveStreaming`); the rest goes
/// after the last row.
fn apply_activity(store: &mut Store, activity: Activity) {
    if activity.source == ActivitySource::Live {
        let flag = |key| {
            activity
                .data
                .as_ref()
                .and_then(|data| data.get(key))
                .and_then(Value::as_bool)
                == Some(true)
        };
        match activity.kind.as_str() {
            "auto_retry_start" => store.transcript.mark_retried(true),
            "auto_retry_end" if flag("cancelledBeforeRetry") => {
                store.transcript.mark_retried(false);
            }
            "auto_retry_end" if flag("cancelled") && last_assistant_aborted(store) => return,
            _ => {}
        }
    }
    if activity.kind == "bash_execution_update"
        && store.transcript.shell_output_retired(activity.at)
    {
        return;
    }
    let id = CellId::Activity(activity.id.clone());
    // A feature's row, and a notice said while the run works (a stall, a wait): above the work in progress, so it
    // never sits between a reply and its calls or inside a Read & Search group.
    let feature_row = activity.kind == "custom"
        || (activity.source == ActivitySource::Live && activity.notice_level().is_some());
    let body = activity_body(activity);
    if feature_row && store.session.streaming {
        store.transcript.upsert_above_live(id, body, true);
        return;
    }
    let key = match store.transcript.get(&id) {
        Some(cell) => cell.key,
        None => store.transcript.key_after_last(),
    };
    store.transcript.upsert(id, key, body);
}

fn last_assistant_aborted(store: &Store) -> bool {
    store
        .transcript
        .cells()
        .iter()
        .rev()
        .filter_map(|cell| cell.message())
        .find(|message| message.role == "assistant")
        .is_some_and(|message| {
            message.status == Some(MessageStatus::Aborted)
                || message.stop_reason.as_deref() == Some("aborted")
        })
}

/// What an activity draws as: a user command's live output that names its command is that command's running card
/// (an incomplete `bashExecution` message: the last lines, the elapsed time and `esc cancel`), which its finished card
/// replaces; any other activity is itself.
pub(super) fn activity_body(activity: Activity) -> CellBody {
    match running_shell(&activity) {
        Some(message) => CellBody::Message(Box::new(message)),
        None => CellBody::Activity(Box::new(activity)),
    }
}

/// The card of a `bash_execution_update` activity whose data names the command; its output is the activity's text, or
/// the latest lines (`tail`) once the output outgrew the text. It runs until the data says the command `ended` (with
/// its exit code or cancel; without either it could not run), which the host says before a streaming run records the
/// result.
fn running_shell(activity: &Activity) -> Option<Message> {
    if activity.kind != "bash_execution_update" {
        return None;
    }
    let data = activity.data.as_ref()?;
    let command = data.get("command").and_then(Value::as_str)?;
    let output = data
        .get("tail")
        .and_then(Value::as_str)
        .unwrap_or(&activity.text);
    let exclude = data.get("excludeFromContext").and_then(Value::as_bool) == Some(true);
    let ended = data.get("ended").and_then(Value::as_bool) == Some(true);
    let exit_code = data.get("exitCode").and_then(Value::as_i64);
    let cancelled = data.get("cancelled").and_then(Value::as_bool) == Some(true);
    let status = match (ended, exit_code, cancelled) {
        (false, _, _) => MessageStatus::Streaming,
        (true, _, true) => MessageStatus::Aborted,
        (true, Some(0), false) => MessageStatus::Completed,
        (true, _, false) => MessageStatus::Failed,
    };
    let mut details = serde_json::json!({ "command": command, "excludeFromContext": exclude });
    if let (Some(code), Some(fields)) = (exit_code, details.as_object_mut()) {
        fields.insert("exitCode".to_string(), Value::from(code));
    }
    let block = |id: &str, text: String| {
        ContentBlock::Text(TextContent {
            id: id.to_string(),
            text,
            full: None,
            annotations: Vec::new(),
        })
    };
    Some(Message {
        id: activity.id.clone(),
        role: "bashExecution".to_string(),
        text: format!("$ {command}\n{output}"),
        complete: ended,
        order: None,
        content: Some(vec![
            block("command", format!("$ {command}")),
            block("output", output.to_string()),
        ]),
        full: None,
        status: Some(status),
        timestamp: Some(activity.at),
        duration_ms: None,
        provider: None,
        model: None,
        response_id: None,
        stop_reason: None,
        error_message: None,
        error_kind: None,
        retried: None,
        usage: None,
        tool_call_id: None,
        custom_type: None,
        display: None,
        details: Some(details),
        origin: None,
        label: None,
        collapse: None,
        tone: None,
        cards: None,
    })
}

/// The compaction's reason and progress while the session compacts (`compaction_progress`); nothing otherwise.
pub(super) fn compaction_info(
    status: &SessionStatus,
    compaction: Option<SessionCompaction>,
) -> Option<CompactionInfo> {
    let compaction = compaction.filter(|_| *status == SessionStatus::Compacting)?;
    Some(CompactionInfo {
        // A reason this client does not know reads as the plain `Compacting context…`.
        reason: match compaction.reason {
            CompactionReasonWire::Threshold => CompactionReason::Threshold,
            CompactionReasonWire::Overflow => CompactionReason::Overflow,
            CompactionReasonWire::Manual | CompactionReasonWire::Other(_) => {
                CompactionReason::Manual
            }
        },
        elapsed_ms: compaction.elapsed_ms.unwrap_or(0.0),
        received_chars: compaction.received_chars.unwrap_or(0),
    })
}

/// What a settled run's outcome adds beyond its messages (`showRunOutcome`): why the session ended a run for repeated
/// cut-off replies, and a warning about a run that still produced its result.
fn show_run_outcome(store: &mut Store, outcome: RunOutcome) {
    let error = outcome.error_message.filter(|error| !error.is_empty());
    if outcome.status == RunOutcomeStatus::Truncated
        && let Some(error) = &error
    {
        store.notice(NoticeLevel::Error, error.clone());
    }
    if let Some(warning) = outcome
        .warning
        .filter(|warning| !warning.is_empty() && error.as_ref() != Some(warning))
    {
        store.notice(NoticeLevel::Warning, warning);
    }
}

/// The user prompts of the session a snapshot shows become the editor's history, oldest first, as a resumed Node
/// session fills it (`populateHistory`, newest five kept): the previous session's prompts go. A prompt as large as a
/// paste is kept behind a paste marker; one that arrived as a preview is left out, since recalling it would send the
/// preview.
pub(super) fn load_prompt_history(editor: &mut EditorSlice, messages: &[Message]) {
    editor.history = PromptHistory::default();
    for text in messages
        .iter()
        .filter(|message| message.role == "user")
        .filter_map(prompt_text)
    {
        let entry = match large_marker(1, &text) {
            Some(marker) => HistoryEntry {
                text: marker,
                pastes: BTreeMap::from([(1, Arc::from(text.as_str()))]),
            },
            None => HistoryEntry::plain(text),
        };
        editor.history.add(entry);
    }
}

/// A user message's text blocks joined, trimmed; `None` when empty or when any of it is a preview.
fn prompt_text(message: &Message) -> Option<String> {
    if message.full.is_some() {
        return None;
    }
    let text = match &message.content {
        Some(content) => {
            let mut text = String::new();
            for block in content {
                if let ContentBlock::Text(block) = block {
                    if block.full.is_some() {
                        return None;
                    }
                    text.push_str(&block.text);
                }
            }
            text
        }
        None => message.text.clone(),
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn upsert_message(store: &mut Store, message: Message) {
    let shell_card = message.role == "bashExecution" && message.complete;
    let id = CellId::Message(message.id.clone());
    let previous = store.transcript.get(&id).map(|cell| cell.key.order);
    let order = message
        .order
        .or(previous)
        .unwrap_or_else(|| store.transcript.next_order());
    let key = store.transcript.wire_key(&id, order);
    store
        .transcript
        .upsert(id, key, CellBody::Message(Box::new(message)));
    if shell_card {
        store.transcript.retire_shell_output();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ToolPhase {
    Running,
    Completed,
}

/// A tool's data without its result fields, which the next result replaces.
fn without_result(mut data: ToolData) -> ToolData {
    data.full = None;
    data.details = None;
    data.structured_content = None;
    data.usage = None;
    data.progress = None;
    data
}

/// `{...kept, ...incoming}`: every field the event carries replaces the kept one.
fn merge_data(kept: ToolData, incoming: ToolData) -> ToolData {
    ToolData {
        content: incoming.content.or(kept.content),
        progress: incoming.progress.or(kept.progress),
        display: incoming.display.or(kept.display),
        started_at: incoming.started_at.or(kept.started_at),
        arguments: incoming.arguments.or(kept.arguments),
        parent_tool_call_id: incoming.parent_tool_call_id.or(kept.parent_tool_call_id),
        message_id: incoming.message_id.or(kept.message_id),
        duration_ms: incoming.duration_ms.or(kept.duration_ms),
        structured_content: incoming.structured_content.or(kept.structured_content),
        details: incoming.details.or(kept.details),
        usage: incoming.usage.or(kept.usage),
        full: incoming.full.or(kept.full),
        // `notRun` is the event's own: absent clears it.
        not_run: incoming.not_run,
    }
}

fn upsert_tool(store: &mut Store, event: ToolEvent, phase: ToolPhase) -> CellId {
    let id = CellId::Tool(event.tool_call_id.clone());
    let order = event
        .order
        .or_else(|| store.transcript.get(&id).map(|cell| cell.key.order))
        .unwrap_or_else(|| store.transcript.next_order());
    // A start or progress that comes after the result (a host re-emit) must not bring the spinner back.
    let settled = store
        .transcript
        .get(&id)
        .and_then(|cell| cell.tool())
        .is_some_and(|tool| matches!(tool.status, ToolStatus::Completed | ToolStatus::Failed));
    if phase == ToolPhase::Running && settled {
        return id;
    }
    let status = match (phase, event.failed) {
        (ToolPhase::Completed, Some(true)) => ToolStatus::Failed,
        (ToolPhase::Completed, _) => ToolStatus::Completed,
        (ToolPhase::Running, _) => ToolStatus::Running,
    };
    let key = store.transcript.wire_key(&id, order);
    // The kept tool's fields are moved, not copied: a progress event does not clone the output gathered so far.
    store
        .transcript
        .upsert_tool_with(id.clone(), key, |previous| {
            let (kept, hint, text) = match previous {
                Some(tool) => (
                    std::mem::take(&mut tool.data),
                    tool.hint.take(),
                    std::mem::take(&mut tool.text),
                ),
                None => Default::default(),
            };
            let kept = if event.data.content.is_some() {
                without_result(kept)
            } else {
                kept
            };
            Tool {
                tool_call_id: event.tool_call_id,
                order: Some(order),
                tool_name: event.tool_name,
                hint: event.hint.or(hint),
                text: event.text.unwrap_or(text),
                status,
                data: merge_data(kept, event.data),
            }
        });
    id
}
