use super::super::picker::testing::{ctrl, draw, key, screen, typed};
use super::*;
use crate::protocol::{SessionRemoval, UiRequest};

const NOW: &str = "2023-11-14T22:13:20.000Z";

#[test]
fn the_session_list_writes_home_like_the_footer_with_a_trailing_slash_too() {
    let mut store = Store::new();
    store.session.meta.home = Some("/Users/me/".to_string());
    assert_eq!(home_tilde(&store, "/Users/me/code"), "~/code");
    assert_eq!(home_tilde(&store, "/Users/me"), "~");
    assert_eq!(home_tilde(&store, "/Users/mel"), "/Users/mel");
}

fn info(
    path: &str,
    name: Option<&str>,
    first: &str,
    modified: &str,
    parent: Option<&str>,
) -> SessionInfo {
    SessionInfo {
        path: path.into(),
        id: path.trim_end_matches(".jsonl").into(),
        cwd: "/home/me/project".into(),
        name: name.map(str::to_string),
        name_source: None,
        parent_session_path: parent.map(str::to_string),
        created: modified.into(),
        modified: modified.into(),
        message_count: 7,
        first_message: first.into(),
    }
}

fn store(actions: &[&str]) -> Store {
    let mut store = Store::new();
    store.session.meta.session_file = Some("/s/current.jsonl".into());
    store.session.meta.home = Some("/home/me".into());
    let request = PickSessionRequest {
        id: "pick-1".into(),
        initial_scope: "current".into(),
        initial_query: None,
        only_sessions: None,
        actions: actions.iter().map(|a| (*a).to_string()).collect(),
    };
    store
        .overlay
        .push_ui_request(UiRequest::PickSession(request));
    store.overlay.data.sessions = Some(vec![
        info("/s/current.jsonl", None, "fix the parser", NOW, None),
        info(
            "/s/b.jsonl",
            Some("Named work"),
            "日本語のタスク",
            "2023-11-14T20:00:00.000Z",
            None,
        ),
        info(
            "/s/c.jsonl",
            None,
            "forked idea",
            "2023-11-14T19:00:00.000Z",
            Some("/s/b.jsonl"),
        ),
        info(
            "/s/d.jsonl",
            None,
            "old chat",
            "2023-10-01T10:00:00.000Z",
            None,
        ),
    ]);
    store.overlay.data.sessions_rev = 1;
    store
}

fn layer(store: &Store) -> SessionLayer {
    let id = store
        .overlay
        .stack()
        .iter()
        .find_map(|entry| match &entry.kind {
            crate::store::OverlayKind::UiDialog { request_id } => Some(request_id.clone()),
            _ => None,
        })
        .expect("a pick request is open");
    let mut layer = SessionLayer::new(3, &id, store).expect("layer");
    layer.sync(store);
    layer
}

fn actions(outcome: KeyOutcome) -> Vec<Action> {
    match outcome {
        KeyOutcome::Consumed(actions) => actions,
        KeyOutcome::Pass => panic!("not consumed"),
    }
}

fn selected_title(layer: &SessionLayer, store: &Store) -> String {
    layer
        .rows(store, 80, 0.0)
        .ok()
        .and_then(|rows| rows.get(layer.selected).map(|row| title_of(row.info, 80)))
        .unwrap_or_default()
}

/// The host alone has the sessions' message text: a search goes to it, and a row it marks as matching only in its
/// messages stays listed and says so; a row neither the title nor the host matched goes.
#[test]
fn a_search_asks_the_host_and_keeps_rows_that_match_only_in_their_transcript() {
    let mut store = store(&[]);
    let mut layer = layer(&store);
    let mut sent = Vec::new();
    for ch in "login".chars() {
        sent.extend(actions(layer.handle_key(&key(KeyCode::Char(ch)), &store)));
    }
    assert_eq!(
        sent.last(),
        Some(&Action::Send(Outgoing::SessionsSearch {
            picker: "pick-1".into(),
            scope: "current".into(),
            query: "login".into(),
        }))
    );
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(!screen(&rows).contains("old chat"), "{}", screen(&rows));
    // The host's answer: `old chat` talked about the login loop further down.
    store.overlay.data.session_extras.insert(
        "/s/d".into(),
        SessionExtras {
            matched_transcript: Some(true),
            ..SessionExtras::default()
        },
    );
    store.overlay.data.sessions_rev += 1;
    layer.sync(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("old chat"), "{text}");
    assert!(text.contains("matched in transcript"), "{text}");
    assert!(!text.contains("fix the parser"), "{text}");
    // Another search: the marks of the last answer no longer count until the host answers it.
    actions(layer.handle_key(&key(KeyCode::Char('x')), &store));
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(!screen(&rows).contains("old chat"), "{}", screen(&rows));
    // Clearing the box asks nothing.
    let cleared = actions(layer.handle_key(&key(KeyCode::Esc), &store));
    assert!(cleared.is_empty(), "{cleared:?}");
}

/// The host reads each folder's checkout: a worktree shows on the row and before its folder; `main` shows nothing.
#[test]
fn a_worktree_checkout_shows_on_its_row_and_its_folder_label() {
    let mut store = store(&[]);
    let worktree = |name: &str| SessionExtras {
        worktree: Some(name.to_string()),
        ..SessionExtras::default()
    };
    store
        .overlay
        .data
        .session_extras
        .insert("/s/b".into(), worktree("worktree login (gone)"));
    store
        .overlay
        .data
        .session_extras
        .insert("/s/c".into(), worktree("main"));
    if let Some(sessions) = store.overlay.data.sessions.as_mut() {
        sessions[1].cwd = "/home/me/login".into();
    }
    let mut layer = layer(&store);
    let (rows, _) = draw(&layer, &store, 120, 30);
    let text = screen(&rows);
    assert!(text.contains("worktree login (gone)"), "{text}");
    assert!(!text.contains(" main"), "{text}");
    // Grouped by folder in the all-folders scope: the label leads with the checkout, without `(gone)`.
    layer.scope_all = true;
    let (rows, _) = draw(&layer, &store, 120, 30);
    let text = screen(&rows);
    assert!(text.contains("worktree login ~/login"), "{text}");
}

#[test]
fn rows_are_two_lines_with_age_groups_and_the_current_mark() {
    let store = store(&[]);
    let layer = layer(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("Resume session"), "{text}");
    assert!(text.contains("this folder"), "{text}");
    assert!(text.contains("◆ fix the parser"), "{text}");
    assert!(text.contains("7 msgs"), "{text}");
    assert!(text.contains("Named work"), "{text}");
}

#[test]
fn enter_answers_the_session_path_and_the_actions_menu_answers_with_the_label() {
    let store = store(&["Open in new window"]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Down), &store);
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    assert_eq!(
        sent,
        vec![Action::Overlay(OverlayAction::AnswerUi {
            request_id: "pick-1".into(),
            answer: UiAnswer::Value(layer.path_at(&store, 1).expect("path")),
        })]
    );
    layer.handle_key(&ctrl('o'), &store);
    assert!(matches!(layer.mode, Mode::Actions(0)));
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("enter run · esc/ctrl+c back"),
        "{}",
        screen(&rows)
    );
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    assert!(matches!(
        sent.as_slice(),
        [Action::Overlay(OverlayAction::AnswerUiAction { action, .. })] if action == "Open in new window"
    ));
}

#[test]
fn a_click_in_the_actions_menu_only_highlights() {
    let store = store(&["One", "Two"]);
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('o'), &store);
    let double = PointerEvent::DoubleClick {
        target: crate::ui::interact::Target::ListRow { layer: 3, index: 1 },
        pos: ratatui::layout::Position::new(0, 0),
    };
    assert!(actions(layer.handle_pointer(&double, &store)).is_empty());
    assert_eq!(layer.mode, Mode::Actions(1));
}

#[test]
fn tab_asks_the_host_for_the_other_scope_and_shows_loading_until_it_lands() {
    let mut store = store(&[]);
    let mut layer = layer(&store);
    let sent = actions(layer.handle_key(&key(KeyCode::Tab), &store));
    assert_eq!(
        sent,
        vec![Action::Send(Outgoing::SessionsListPicker {
            picker: "pick-1".into(),
            scope: "all".into()
        })]
    );
    let _ = store.send(Outgoing::SessionsListPicker {
        picker: "pick-1".into(),
        scope: "all".into(),
    });
    layer.sync(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("loading…"), "{text}");
    assert!(
        !text.contains("fix the parser"),
        "the old scope's rows wait: {text}"
    );
    store.requests = crate::store::Requests::default();
    store.overlay.data.sessions_rev += 1;
    layer.sync(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(
        text.contains("all folders") && !text.contains("loading…"),
        "{text}"
    );
    // Recency order in the all-folders scope groups by folder, once.
    assert_eq!(text.matches("~/project").count(), 1, "{text}");
}

#[test]
fn a_failed_list_ends_the_wait_with_an_error() {
    let store = store(&[]);
    let mut layer = layer(&store);
    actions(layer.handle_key(&key(KeyCode::Tab), &store));
    // No request is pending: the answer was an error.
    layer.sync(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("Failed to load sessions"), "{text}");
    assert!(!text.contains("loading…"), "{text}");
}

#[test]
fn deleting_asks_first_refuses_the_current_session_and_sends_one_removal() {
    let mut store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('d'), &store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(screen(&rows).contains("Cannot delete the currently active session"));
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&ctrl('d'), &store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("Delete session? enter confirm · esc/ctrl+c cancel"),
        "{}",
        screen(&rows)
    );
    // A stray key or click does not answer the question.
    assert!(actions(layer.handle_key(&key(KeyCode::Char('y')), &store)).is_empty());
    let click = PointerEvent::Click {
        target: crate::ui::interact::Target::ListRow { layer: 3, index: 1 },
        pos: ratatui::layout::Position::new(0, 0),
    };
    assert!(actions(layer.handle_pointer(&click, &store)).is_empty());
    assert!(matches!(layer.mode, Mode::Confirm(_)));
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    assert_eq!(
        sent,
        vec![Action::Send(Outgoing::SessionsRemove {
            picker: "pick-1".into(),
            paths: vec!["/s/b.jsonl".into()]
        })]
    );
    let _ = store.send(Outgoing::SessionsRemove {
        picker: "pick-1".into(),
        paths: vec!["/s/b.jsonl".into()],
    });
    layer.sync(&store);
    assert!(matches!(layer.mode, Mode::Deleting(1)));
    store.requests = crate::store::Requests::default();
    store.overlay.data.session_removal = Some(SessionRemoval {
        removed: vec!["/s/b.jsonl".into()],
        problems: Vec::new(),
        method: Some("trash".into()),
    });
    store.overlay.data.session_removal_rev += 1;
    store
        .overlay
        .data
        .sessions
        .as_mut()
        .expect("sessions")
        .retain(|s| s.path != "/s/b.jsonl");
    layer.sync(&store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(screen(&rows).contains("Session moved to trash"));
}

/// Sends `outgoing` through the store and answers it with `reply` (`response{id, ...}`), as the host would.
fn answer(store: &mut Store, outgoing: Outgoing, reply: serde_json::Value) {
    let Some(crate::store::Effect::Send(frame)) = store.send(outgoing) else {
        panic!("no frame");
    };
    let id = frame
        .request_id()
        .map(str::to_string)
        .expect("a request id");
    let mut line = reply;
    line["type"] = serde_json::json!("response");
    line["id"] = serde_json::json!(id);
    crate::store::reduce(
        store,
        Action::Host(crate::protocol::decode_host_line(&line.to_string()).expect("decodes")),
    );
}

#[test]
fn ctrl_r_names_the_highlighted_session_and_the_renamed_row_replaces_it() {
    let mut store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Down), &store);
    assert_eq!(selected_title(&layer, &store), "Named work");
    layer.handle_key(&ctrl('r'), &store);
    let (rows, view) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("Rename Session"), "{text}");
    assert!(text.contains("Named work"), "{text}");
    assert!(view.cursor.is_some(), "rename LineInput owns the cursor");
    assert!(text.contains("enter save · esc/ctrl+c cancel"), "{text}");
    for _ in 0.."work".len() {
        layer.handle_key(&key(KeyCode::Backspace), &store);
    }
    typed(&mut layer, &store, "plan");
    layer.handle_paste("\n v2", &store);
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    let rename = Outgoing::SessionsRename {
        picker: "pick-1".into(),
        path: "/s/b.jsonl".into(),
        name: "Named plan  v2".into(),
    };
    assert_eq!(sent, vec![Action::Send(rename.clone())]);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("Renaming session… · esc/ctrl+c close (continues)"),
        "{}",
        screen(&rows)
    );
    answer(
        &mut store,
        rename,
        serde_json::json!({"ok": true, "data": {"path": "/s/b.jsonl", "id": "/s/b", "cwd": "/home/me/project",
            "name": "Named plan  v2", "created": "2023-11-14T20:00:00.000Z",
            "modified": "2023-11-14T20:00:00.000Z", "messageCount": 7, "firstMessage": "日本語のタスク"}}),
    );
    layer.sync(&store);
    assert_eq!(layer.mode, Mode::List);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    // A title collapses its whitespace (`cleanTitle`).
    assert!(text.contains("Named plan v2"), "{text}");
    assert!(!text.contains("Renaming session"), "{text}");
    assert!(!text.contains("Failed to rename"), "{text}");
    assert_eq!(selected_title(&layer, &store), "Named plan v2");
}

#[test]
fn the_rename_field_shows_a_trailing_space_before_the_caret() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&ctrl('r'), &store);
    let (_, view_before) = draw(&layer, &store, 100, 24);
    let x_before = view_before.cursor.expect("cursor before").position.x;
    typed(&mut layer, &store, " ");
    let (rows, view_after) = draw(&layer, &store, 100, 24);
    let x_after = view_after.cursor.expect("cursor after").position.x;
    assert_eq!(x_after, x_before + 1, "{}", screen(&rows));
}

#[test]
fn a_refused_rename_says_so_and_an_empty_name_or_esc_sends_nothing() {
    let mut store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('r'), &store);
    // The first row has no name: the field starts empty, and an empty name is not sent.
    assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
    assert!(matches!(layer.mode, Mode::Rename { .. }));
    layer.handle_key(&key(KeyCode::Esc), &store);
    assert_eq!(layer.mode, Mode::List);
    layer.handle_key(&ctrl('r'), &store);
    typed(&mut layer, &store, "x");
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    let Some(Action::Send(rename)) = sent.into_iter().next() else {
        panic!("a rename");
    };
    answer(
        &mut store,
        rename,
        serde_json::json!({"ok": false, "error": "That session picker is no longer open."}),
    );
    layer.sync(&store);
    assert_eq!(layer.mode, Mode::List);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("Failed to rename"),
        "{}",
        screen(&rows)
    );
}

#[test]
fn a_refused_removal_returns_to_the_list_with_an_error() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&ctrl('d'), &store);
    actions(layer.handle_key(&key(KeyCode::Enter), &store));
    // The response was an error: nothing is pending and no removal landed.
    layer.sync(&store);
    assert_eq!(layer.mode, Mode::List);
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("Failed to delete"),
        "{}",
        screen(&rows)
    );
}

#[test]
fn the_current_session_cannot_be_marked() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('x'), &store);
    assert!(layer.marks.is_empty());
    assert_eq!(layer.selected, 0, "a refused mark does not move the cursor");
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&ctrl('x'), &store);
    assert_eq!(layer.marks.len(), 1);
    layer.handle_key(&ctrl('d'), &store);
    let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
    assert!(
        matches!(sent.as_slice(), [Action::Send(Outgoing::SessionsRemove { paths, .. })] if paths.len() == 1)
    );
    assert!(
        layer.marks.is_empty(),
        "a confirmed delete clears the marks"
    );
}

#[test]
fn escape_closes_the_preview_then_clears_marks_then_the_query_then_the_picker() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Char(' ')), &store);
    assert_eq!(layer.mode, Mode::Preview);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(text.contains("First prompt"), "{text}");
    assert!(text.contains("Folder    ~/project"), "{text}");
    assert!(text.contains("Id        /s/current"), "{text}");
    layer.handle_key(&key(KeyCode::Esc), &store);
    assert_eq!(layer.mode, Mode::List);
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&ctrl('x'), &store);
    assert_eq!(layer.marks.len(), 1);
    layer.handle_key(&ctrl('c'), &store);
    assert!(layer.marks.is_empty());
    typed(&mut layer, &store, "old");
    layer.handle_key(&key(KeyCode::Esc), &store);
    assert!(layer.query.is_empty());
    let sent = actions(layer.handle_key(&key(KeyCode::Esc), &store));
    assert_eq!(sent, vec![Action::Overlay(OverlayAction::Close(3))]);
}

#[test]
fn search_filters_phrases_regexes_and_reports_errors() {
    let store = store(&[]);
    let mut layer = layer(&store);
    typed(&mut layer, &store, "\"old   chat\"");
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(
        text.contains("old chat") && !text.contains("Named work"),
        "{text}"
    );
    layer.query = "re:^/s/(b|d)\\b".into();
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(
        text.contains("Named work") && text.contains("old chat") && !text.contains("parser"),
        "{text}"
    );
    layer.query = "re:".into();
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(screen(&rows).contains("Invalid search: Empty regex · esc clears"));
    layer.query = "re:(".into();
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(
        screen(&rows).contains("Invalid search:"),
        "{}",
        screen(&rows)
    );
    layer.query = "zzzz".into();
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(screen(&rows).contains("No sessions match \"zzzz\" · esc clears"));
}

#[test]
fn typing_keeps_the_highlighted_session_and_the_sort_word_stays() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Down), &store);
    layer.handle_key(&key(KeyCode::Down), &store);
    assert_eq!(selected_title(&layer, &store), "forked idea");
    typed(&mut layer, &store, "i");
    assert_eq!(selected_title(&layer, &store), "forked idea");
    let (rows, _) = draw(&layer, &store, 100, 24);
    assert!(screen(&rows).contains("recent"), "{}", screen(&rows));
    layer.handle_key(&ctrl('s'), &store);
    assert_eq!(selected_title(&layer, &store), "forked idea");
}

#[test]
fn ctrl_backspace_erases_the_last_word_after_a_wide_space() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.query = "日本\u{3000}語".into();
    let erase = KeyEvent::new(KeyCode::Backspace, KeyModifiers::CONTROL);
    layer.handle_key(&erase, &store);
    assert_eq!(layer.query, "日本\u{3000}");
    layer.handle_key(&erase, &store);
    assert_eq!(layer.query, "");
}

#[test]
fn a_paste_searches_and_never_reaches_the_editor() {
    let store = store(&[]);
    let mut layer = layer(&store);
    assert_eq!(
        actions(layer.handle_paste("old\nchat", &store)),
        vec![Action::Send(Outgoing::SessionsSearch {
            picker: "pick-1".into(),
            scope: "current".into(),
            query: "old chat".into(),
        })]
    );
    assert_eq!(layer.query, "old chat");
}

#[test]
fn threaded_sort_draws_fork_art_under_its_root_and_every_width_stays_inside_the_frame() {
    let store = store(&[]);
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('s'), &store);
    assert_eq!(layer.sort, Sort::Relevance);
    layer.handle_key(&ctrl('s'), &store);
    assert_eq!(layer.sort, Sort::Threaded);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    // A first-level fork sits three columns in, under its parent (`ancestorContinues` starts with `false`).
    assert!(text.contains("   └─   forked idea"), "{text}");
    for width in [24u16, 40, 80, 140] {
        let (rows, _) = draw(&layer, &store, width, 24);
        assert!(
            rows.iter().all(|row| str_width(row) <= usize::from(width)),
            "width {width}"
        );
    }
}

#[test]
fn a_root_with_a_newer_fork_sorts_by_the_fork() {
    let mut store = store(&[]);
    store.overlay.data.sessions = Some(vec![
        info(
            "/s/a.jsonl",
            None,
            "newer root",
            "2023-11-14T21:00:00.000Z",
            None,
        ),
        info(
            "/s/b.jsonl",
            None,
            "older root",
            "2023-11-01T10:00:00.000Z",
            None,
        ),
        info(
            "/s/c.jsonl",
            None,
            "fresh fork",
            "2023-11-14T22:00:00.000Z",
            Some("/s/b.jsonl"),
        ),
    ]);
    let mut layer = layer(&store);
    layer.sort = Sort::Threaded;
    let titles: Vec<String> = layer
        .rows(&store, 80, 0.0)
        .unwrap_or_default()
        .iter()
        .map(|row| title_of(row.info, 80))
        .collect();
    assert_eq!(titles, ["older root", "fresh fork", "newer root"]);
}

#[test]
fn the_named_filter_ignores_generated_names() {
    let mut store = store(&[]);
    if let Some(sessions) = store.overlay.data.sessions.as_mut() {
        sessions[3].name = Some("Auto title".into());
        sessions[3].name_source = Some("generated".into());
    }
    let mut layer = layer(&store);
    layer.handle_key(&ctrl('n'), &store);
    let (rows, _) = draw(&layer, &store, 100, 24);
    let text = screen(&rows);
    assert!(
        text.contains("Named work") && !text.contains("Auto title"),
        "{text}"
    );
}

#[test]
fn rows_register_clicks_and_a_click_on_the_selected_row_resumes_it() {
    let store = store(&[]);
    let mut layer = layer(&store);
    let (_, view) = draw(&layer, &store, 100, 24);
    let rows = view
        .interact
        .regions()
        .iter()
        .filter(|region| matches!(region.target, crate::ui::interact::Target::ListRow { .. }))
        .count();
    assert_eq!(rows, 4);
    let click = |index| PointerEvent::Click {
        target: crate::ui::interact::Target::ListRow { layer: 3, index },
        pos: ratatui::layout::Position::new(0, 0),
    };
    assert!(actions(layer.handle_pointer(&click(2), &store)).is_empty());
    assert_eq!(layer.selected, 2);
    assert_eq!(actions(layer.handle_pointer(&click(2), &store)).len(), 1);
}

#[test]
fn hints_follow_the_node_order_and_drop_the_move_keys_first() {
    let store = store(&[]);
    let layer = layer(&store);
    let (rows, _) = draw(&layer, &store, 140, 24);
    let text = screen(&rows);
    assert!(
        text.contains(
            "enter resume · space preview · tab scope · ctrl+r rename · ctrl+x mark · ctrl+d delete · esc/ctrl+c close"
        ),
        "{text}"
    );
    assert!(
        !text.contains("↑/↓ move"),
        "the move keys drop first: {text}"
    );
    let (rows, _) = draw(&layer, &store, 60, 24);
    let text = screen(&rows);
    assert!(
        text.contains("enter resume · ctrl+d delete · esc/ctrl+c close"),
        "{text}"
    );
}

#[test]
fn threaded_resume_keeps_sessions_with_cyclic_parent_metadata_reachable() {
    let mut store = store(&[]);
    store.overlay.data.sessions = Some(vec![
        info("a", None, "one", NOW, Some("b")),
        info("b", None, "two", NOW, Some("a")),
        info("child", None, "three", NOW, Some("a")),
        info("root", None, "ordinary", NOW, None),
    ]);
    let mut layer = layer(&store);
    layer.sort = Sort::Threaded;
    assert_eq!(layer.paths(&store), ["root", "a", "b", "child"]);
    assert_eq!(layer.path_at(&store, 3).as_deref(), Some("child"));
}

#[test]
fn deep_resume_chains_keep_only_visible_ancestors() {
    let mut store = store(&[]);
    store.overlay.data.sessions = Some(
        (0usize..4096)
            .map(|i| {
                let parent = i.checked_sub(1).map(|p| p.to_string());
                info(&i.to_string(), None, "fork", NOW, parent.as_deref())
            })
            .collect(),
    );
    let mut layer = layer(&store);
    layer.sort = Sort::Threaded;
    let order = layer.ordered(&store, 3).unwrap();
    assert_eq!(order.nodes.len(), 4096);
    assert!(order.nodes.iter().all(|node| node.ancestors.len() <= 3));
    assert_eq!(tree_prefix(order.nodes.last().unwrap()), "…          └─ ");
    assert_eq!(layer.path_at(&store, 4095).as_deref(), Some("4095"));
}

#[test]
fn preview_mode_scrolls_long_messages_with_keys_and_wheel() {
    let mut store = store(&[]);
    let long = (1..=30)
        .map(|i| format!("line-{i:02}"))
        .collect::<Vec<_>>()
        .join(" ");
    store.overlay.data.sessions = Some(vec![info("/s/long.jsonl", Some("Long"), &long, NOW, None)]);
    let mut layer = layer(&store);
    layer.handle_key(&key(KeyCode::Char(' ')), &store);
    assert_eq!(layer.mode, Mode::Preview);
    let (top_rows, _) = draw(&layer, &store, 48, 12);
    let top_screen = screen(&top_rows);
    assert!(top_screen.contains("First prompt"), "{top_screen}");
    assert!(top_screen.contains("line-01"), "{top_screen}");
    assert!(!top_screen.contains("Folder"), "{top_screen}");
    // Scroll to bottom via End key.
    layer.handle_key(&key(KeyCode::End), &store);
    let (bot_rows, _) = draw(&layer, &store, 48, 12);
    let bot_screen = screen(&bot_rows);
    assert!(bot_screen.contains("Folder"), "{bot_screen}");
    assert!(!bot_screen.contains("First prompt"), "{bot_screen}");
}
