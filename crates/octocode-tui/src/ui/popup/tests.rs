use super::*;
use crate::protocol::HostSettings;
use crate::store::reduce;
use ratatui::crossterm::event::KeyEventState;
use std::time::Instant;

fn key(code: KeyCode) -> KeyEvent {
    KeyEvent {
        code,
        modifiers: KeyModifiers::NONE,
        kind: KeyEventKind::Press,
        state: KeyEventState::NONE,
    }
}

fn entry(name: &str, description: &str) -> CommandEntry {
    CommandEntry {
        name: name.to_string(),
        description: description.to_string(),
        ..CommandEntry::default()
    }
}

fn ready() -> IndexStatus {
    IndexStatus {
        first_build: false,
        building: false,
        count: 0,
        age: Some(Duration::from_secs(1)),
    }
}

struct Rig {
    store: Store,
    view: ViewState,
}

impl Rig {
    fn new(files: &[&str]) -> Self {
        let mut store = Store::new();
        store.session.files = Arc::new(files.iter().map(|f| (*f).to_string()).collect());
        let view = ViewState::new();
        let mut rig = Self { store, view };
        rig.set_status(ready());
        rig
    }

    /// Puts the index in the state `status` describes, in the store the popup reads.
    fn set_status(&mut self, status: IndexStatus) {
        let base = Instant::now();
        self.store.now = base + status.age.unwrap_or_default();
        self.store.session.files_status = files::FilesStatus {
            built_at: status.age.map(|_| base),
            building: status.building,
            count: status.count,
        };
    }

    /// A rig whose working directory holds the given directories (scoped queries stat them).
    fn with_dirs(files: &[&str], dirs: &[&str], name: &str) -> Self {
        let mut rig = Self::new(files);
        let root =
            std::env::temp_dir().join(format!("octocode-popup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in dirs {
            std::fs::create_dir_all(root.join(dir)).expect("dir");
        }
        rig.store.session.meta.cwd = root.to_string_lossy().into_owned();
        rig
    }

    fn press(&mut self, event: KeyEvent) -> KeyOutcome {
        let outcome = handle_key(&mut self.view, &event, &self.store);
        match &outcome {
            KeyOutcome::Consumed(actions) => {
                for action in actions.clone() {
                    reduce(&mut self.store, action);
                }
            }
            KeyOutcome::Pass => {
                // The editor's own handling of a plain character.
                if let KeyCode::Char(ch) = event.code {
                    reduce(&mut self.store, Action::Editor(EditorAction::Insert(ch)));
                } else if event.code == KeyCode::Backspace {
                    reduce(&mut self.store, Action::Editor(EditorAction::Backspace));
                } else if event.code == KeyCode::Left {
                    reduce(&mut self.store, Action::Editor(EditorAction::Left));
                }
            }
        }
        self.view.popup.sync(&self.store);
        outcome
    }

    fn type_text(&mut self, text: &str) {
        for ch in text.chars() {
            self.press(key(KeyCode::Char(ch)));
        }
    }

    fn labels(&self) -> Vec<String> {
        self.view
            .popup
            .items
            .iter()
            .map(|i| i.label.clone())
            .collect()
    }
}

fn draw(rig: &mut Rig, width: u16, height: u16, editor: Rect) -> Vec<String> {
    let theme = Theme::default();
    let ctx = Ctx::new(&rig.store, &theme, Instant::now(), 0.0);
    let area = Rect::new(0, 0, width, height);
    let mut buf = Buffer::empty(area);
    rig.view.editor.area = editor;
    Popup.render(
        &ctx,
        Rect::new(0, 0, width, editor.y),
        &mut buf,
        &mut rig.view,
    );
    (0..height)
        .map(|y| {
            // A wide character fills its cell and the next one: read it once.
            let mut line = String::new();
            let mut x = 0u16;
            while x < width {
                let symbol = buf[(x, y)].symbol();
                x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
                line.push_str(symbol);
            }
            line.trim_end().to_string()
        })
        .collect()
}

#[test]
fn detects_every_trigger() {
    let commands = vec![
        CommandEntry {
            name: "model".into(),
            argument_values: vec!["a".into()],
            ..CommandEntry::default()
        },
        CommandEntry {
            name: "export".into(),
            argument_kind: Some("path".into()),
            ..CommandEntry::default()
        },
        entry("new", ""),
    ];
    let go = |before: &str, first: bool, mode| detect(before, first, mode, &commands, false, false);
    assert_eq!(
        go("@src", true, Mode::Natural),
        Some(Context::At("@src".into()))
    );
    assert_eq!(
        go("see (@src/m", true, Mode::Natural),
        Some(Context::At("@src/m".into()))
    );
    assert_eq!(
        go("x @\"my fi", true, Mode::Natural),
        Some(Context::At("@\"my fi".into()))
    );
    assert_eq!(go("mail@host", true, Mode::Natural), None);
    // Typing `@` after `=` or a quote is no trigger; Tab still lists it.
    assert_eq!(go("x=@a", true, Mode::Natural), None);
    assert_eq!(
        go("x=@a", true, Mode::Force),
        Some(Context::At("@a".into()))
    );
    assert_eq!(
        go("/he", true, Mode::Natural),
        Some(Context::CommandName("/he".into()))
    );
    // A `/name` starting a later line lists commands too (Enter there only inserts); its arguments open only
    // from an open list.
    assert_eq!(
        go("/he", false, Mode::Natural),
        Some(Context::CommandName("/he".into()))
    );
    assert_eq!(go("/model g", false, Mode::Natural), None);
    assert_eq!(
        go("/model g", false, Mode::Open),
        Some(Context::Argument {
            command: "model".into(),
            text: "g".into()
        })
    );
    assert_eq!(
        go("  /he", true, Mode::Natural),
        Some(Context::CommandName("/he".into()))
    );
    // `//note` and `/usr/bin` are text, not commands.
    assert_eq!(go("//note", true, Mode::Natural), None);
    assert_eq!(go("/usr/bin", true, Mode::Natural), None);
    assert_eq!(
        go("/usr/bin", true, Mode::Open),
        Some(Context::Path("/usr/bin".into()))
    );
    assert_eq!(
        go("/model g", true, Mode::Natural),
        Some(Context::Argument {
            command: "model".into(),
            text: "g".into()
        })
    );
    assert_eq!(go("/new x", true, Mode::Natural), None);
    assert_eq!(go("/nope x", true, Mode::Natural), None);
    assert_eq!(
        go("/export ./a", true, Mode::Natural),
        Some(Context::Argument {
            command: "export".into(),
            text: "./a".into()
        })
    );
    assert_eq!(
        go("use /sk", true, Mode::Natural),
        Some(Context::Skill("/sk".into()))
    );
    assert_eq!(go("a/b", true, Mode::Natural), None);
    assert_eq!(
        go("src/ma", true, Mode::Open),
        Some(Context::Path("src/ma".into()))
    );
    assert_eq!(
        go("foo", true, Mode::Force),
        Some(Context::Path("foo".into()))
    );
    assert_eq!(
        go("/he", true, Mode::Force),
        Some(Context::Path("/he".into()))
    );
}

#[test]
fn commands_fold_aliases_rank_exact_first_and_tag_sources() {
    let mut store = Store::new();
    store.session.commands = vec![
        CommandEntry {
            name: "new".into(),
            aliases: vec!["clear".into(), "reset".into()],
            description: "Start a new session".into(),
            ..CommandEntry::default()
        },
        // Listed too by an older host: it is an alias, no row of its own.
        entry("clear", "Clear"),
        CommandEntry {
            name: "review".into(),
            description: "Review a change".into(),
            argument_hint: Some("[path]".into()),
            source: CommandSource::Prompt,
            source_tag: Some("p".into()),
            ..CommandEntry::default()
        },
        CommandEntry {
            name: "skill:review-pr".into(),
            description: "Review PRs".into(),
            source: CommandSource::Skill,
            ..CommandEntry::default()
        },
        entry("revert", "Undo"),
    ];
    let menu = menu_commands(&store);
    let names: Vec<&str> = menu.iter().map(|row| row.name.as_str()).collect();
    assert_eq!(names, vec!["new", "review", "revert", "skill:review-pr"]);
    assert_eq!(menu[0].detail, "Start a new session · also /clear /reset");
    assert_eq!(menu[1].detail, "[p] Review a change · [path]");
    // An alias query lists its command; the exact name leads.
    let rows = command_rows(&menu, "clear");
    assert_eq!(menu[rows[0]].name, "new");
    let rows = command_rows(&menu, "revert");
    assert_eq!(menu[rows[0]].name, "revert");
    // A skill matches by its bare name and by its `skill:` name.
    let rows = command_rows(&menu, "review-pr");
    assert!(rows.iter().any(|&i| menu[i].name == "skill:review-pr"));
    let rows = command_rows(&menu, "skill:rev");
    assert!(rows.iter().any(|&i| menu[i].name == "skill:review-pr"));
}

#[test]
fn typing_a_slash_lists_commands_and_enter_runs_the_first() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![entry("compact", "Compact"), entry("model", "Pick a model")];
    rig.press(key(KeyCode::Char('/')));
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Command));
    assert_eq!(rig.labels(), vec!["compact", "model"]);
    rig.type_text("mod");
    assert_eq!(rig.labels(), vec!["model"]);
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if a.contains(&Action::Submit(SubmitKind::Default)))
    );
    assert!(!rig.view.popup.is_open());
}

#[test]
fn tab_inserts_a_command_and_continues_with_its_arguments() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "effort".into(),
        argument_values: vec!["low".into(), "medium".into(), "high".into()],
        ..CommandEntry::default()
    }];
    rig.type_text("/eff");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/effort ");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Argument));
    assert_eq!(rig.labels(), vec!["low", "medium", "high"]);
    rig.type_text("m");
    assert_eq!(rig.labels(), vec!["medium"]);
    // Enter inserts the argument; it does not run the command (the text changes).
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if !a.contains(&Action::Submit(SubmitKind::Default)))
    );
    assert_eq!(rig.store.editor.text(), "/effort medium");
    // An argument typed in full runs on Enter.
    rig.view.popup.close();
    rig.store.editor.set_text("/effort hig");
    rig.type_text("h");
    assert_eq!(rig.labels(), vec!["high"]);
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if a.contains(&Action::Submit(SubmitKind::Default)))
    );
}

#[test]
fn at_lists_files_ranked_with_directories_before_files_when_empty() {
    let mut rig = Rig::new(&[
        "README.md",
        "src/",
        "src/main.rs",
        "src/ui/",
        "src/ui/popup.rs",
        "Cargo.toml",
    ]);
    rig.press(key(KeyCode::Char('@')));
    assert_eq!(rig.labels(), vec!["src/", "Cargo.toml", "README.md"]);
    rig.type_text("popup");
    assert_eq!(rig.labels(), vec!["popup.rs"]);
    let item = &rig.view.popup.items[0];
    assert_eq!(item.description, "src/ui/popup.rs");
    assert_eq!(item.matches, vec![0, 1, 2, 3, 4]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@src/ui/popup.rs ");
    assert!(!rig.view.popup.is_open());
}

#[test]
fn a_directory_drills_in_without_a_space() {
    let mut rig = Rig::with_dirs(
        &["src/", "src/main.rs", "src/ui/", "src/ui/popup.rs"],
        &["src/ui"],
        "drill",
    );
    rig.type_text("@sr");
    assert_eq!(rig.labels()[0], "src/");
    rig.press(key(KeyCode::Right));
    assert_eq!(rig.store.editor.text(), "@src/");
    // The list reopens on the directory's contents.
    assert_eq!(rig.view.popup.kind, Some(PopupKind::File));
    assert_eq!(rig.labels(), vec!["ui/", "main.rs"]);
    rig.type_text("pop");
    assert_eq!(rig.labels(), vec!["popup.rs"]);
    assert_eq!(rig.view.popup.items[0].description, "src/ui/popup.rs");
}

#[test]
fn names_with_spaces_insert_quoted() {
    let mut rig = Rig::new(&["my notes.txt", "other.md"]);
    rig.type_text("@my");
    assert_eq!(rig.view.popup.items[0].value, "@\"my notes.txt\"");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@\"my notes.txt\" ");
}

#[test]
fn enter_in_an_at_list_inserts_and_never_submits() {
    let mut rig = Rig::new(&["a.rs"]);
    rig.type_text("see @a");
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if !a.contains(&Action::Submit(SubmitKind::Default)))
    );
    assert_eq!(rig.store.editor.text(), "see @a.rs ");
}

#[test]
fn placeholder_rows_for_no_match_and_indexing() {
    let mut rig = Rig::new(&["a.rs"]);
    rig.type_text("@zzz");
    assert!(rig.view.popup.is_open());
    assert!(rig.view.popup.items.is_empty());
    assert_eq!(
        rig.view.popup.empty_text.as_deref(),
        Some("No files match \"zzz\"")
    );
    // Enter with nothing selected falls through to the editor (the prompt is sent).
    assert!(matches!(rig.press(key(KeyCode::Enter)), KeyOutcome::Pass));

    let mut rig = Rig::new(&[]);
    rig.set_status(IndexStatus {
        first_build: true,
        building: true,
        count: 12_345,
        age: None,
    });
    rig.press(key(KeyCode::Char('@')));
    assert_eq!(
        rig.view.popup.empty_text.as_deref(),
        Some("Indexing… 12 345 files")
    );
    assert!(rig.view.popup.indexing);
    // Enter waits for the index.
    assert!(matches!(rig.press(key(KeyCode::Enter)), KeyOutcome::Consumed(a) if a.is_empty()));
    rig.view.next_frame = None;
    let lines = draw(&mut rig, 60, 12, Rect::new(0, 2, 60, 3));
    assert!(lines[5].contains("Indexing… 12 345 files"), "{lines:?}");
    // The row asks for a frame in 150 ms to refresh its count, but not while the terminal is unfocused.
    assert_eq!(rig.view.next_frame, Some(INDEXING_TICK));
    rig.view.next_frame = None;
    rig.store.app.focused = false;
    draw(&mut rig, 60, 12, Rect::new(0, 2, 60, 3));
    assert_eq!(rig.view.next_frame, None);
    rig.store.app.focused = true;

    // The index lands: the list fills, and an idle list asks for no frame.
    rig.set_status(ready());
    rig.store.session.files = Arc::new(vec!["x.rs".to_string()]);
    rig.view.popup.sync(&rig.store);
    assert_eq!(rig.labels(), vec!["x.rs"]);
    assert!(!rig.view.popup.indexing);
    draw(&mut rig, 60, 12, Rect::new(0, 2, 60, 3));
    assert_eq!(rig.view.next_frame, None);
}

#[test]
fn a_stale_index_asks_the_store_for_a_refresh() {
    let mut rig = Rig::new(&["a.rs"]);
    rig.type_text("@a");
    assert!(!rig.view.popup.take_refresh(), "a fresh index");
    // Stale: the list asks, and the store decides.
    rig.set_status(IndexStatus {
        first_build: false,
        building: false,
        count: 0,
        age: Some(Duration::from_secs(12)),
    });
    rig.type_text("b");
    assert!(rig.view.popup.take_refresh(), "no match for ab");
    assert!(!rig.view.popup.take_refresh(), "taken once");
    // A build in flight is not asked again.
    rig.set_status(IndexStatus {
        first_build: false,
        building: true,
        count: 0,
        age: Some(Duration::from_secs(12)),
    });
    rig.type_text("c");
    assert!(!rig.view.popup.take_refresh());
}

#[test]
fn a_background_refresh_keeps_ranking_the_old_index() {
    // A background refresh keeps ranking the index it has: no `Indexing…` row and Enter is not held.
    let mut rig = Rig::new(&["a.rs"]);
    rig.set_status(IndexStatus {
        first_build: false,
        building: true,
        count: 3,
        age: Some(Duration::from_secs(30)),
    });
    rig.type_text("@a");
    assert_eq!(rig.labels(), vec!["a.rs"]);
    assert!(!rig.view.popup.indexing);
}

#[test]
fn a_miss_while_the_index_rebuilds_re_ranks_when_it_lands() {
    let mut rig = Rig::new(&["old.rs"]);
    rig.set_status(IndexStatus {
        first_build: false,
        building: true,
        count: 0,
        age: Some(Duration::from_secs(20)),
    });
    rig.type_text("@fresh");
    assert!(rig.view.popup.items.is_empty());
    assert_eq!(
        rig.view.popup.empty_text.as_deref(),
        Some("No files match \"fresh\"")
    );
    rig.view.next_frame = None;
    draw(&mut rig, 60, 12, Rect::new(0, 2, 60, 3));
    assert_eq!(rig.view.next_frame, Some(INDEXING_TICK));
    // The rebuilt index lands: the same query now lists the new file without another key.
    rig.set_status(ready());
    rig.store.session.files = Arc::new(vec!["fresh.rs".to_string(), "old.rs".to_string()]);
    rig.view.next_frame = None;
    let lines = draw(&mut rig, 60, 12, Rect::new(0, 2, 60, 3));
    assert!(lines[5].contains("fresh.rs"), "{lines:?}");
    assert_eq!(rig.view.next_frame, None);
}

#[test]
fn esc_closes_and_keeps_the_token_closed_until_the_cursor_leaves() {
    let mut rig = Rig::new(&["abc.rs", "abd.rs"]);
    rig.type_text("@ab");
    assert!(rig.view.popup.is_open());
    let outcome = rig.press(key(KeyCode::Esc));
    assert!(matches!(outcome, KeyOutcome::Consumed(a) if a.is_empty()));
    assert!(!rig.view.popup.is_open());
    rig.type_text("c");
    assert!(!rig.view.popup.is_open());
    // A space ends the token; a new `@` opens a new list.
    rig.type_text(" @a");
    assert!(rig.view.popup.is_open());
    // Esc with no list reaches the app.
    rig.press(key(KeyCode::Esc));
    assert!(matches!(rig.press(key(KeyCode::Esc)), KeyOutcome::Pass));
}

#[test]
fn the_list_does_not_open_after_cursor_moves_or_history_recall() {
    let mut rig = Rig::new(&["abc.rs"]);
    rig.store.editor.set_text("look at @ab");
    rig.press(key(KeyCode::Left));
    rig.press(key(KeyCode::Left));
    assert!(!rig.view.popup.is_open());
    // Typing inside the token opens it.
    rig.press(key(KeyCode::Char('c')));
    assert_eq!(rig.store.editor.text(), "look at @cab");
    assert!(rig.view.popup.is_open());
}

#[test]
fn up_down_and_ctrl_keys_wrap_the_selection() {
    let mut rig = Rig::new(&["a1", "a2", "a3"]);
    rig.type_text("@a");
    assert_eq!(rig.view.popup.selected, 0);
    rig.press(key(KeyCode::Up));
    assert_eq!(rig.view.popup.selected, 2);
    rig.press(key(KeyCode::Down));
    assert_eq!(rig.view.popup.selected, 0);
    let ctrl_n = KeyEvent {
        modifiers: KeyModifiers::CONTROL,
        ..key(KeyCode::Char('n'))
    };
    rig.press(ctrl_n);
    assert_eq!(rig.view.popup.selected, 1);
    let ctrl_p = KeyEvent {
        modifiers: KeyModifiers::CONTROL,
        ..key(KeyCode::Char('p'))
    };
    rig.press(ctrl_p);
    assert_eq!(rig.view.popup.selected, 0);
}

#[test]
fn a_mid_input_slash_lists_skills_only_and_enter_only_inserts() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![
        entry("review", "Review"),
        CommandEntry {
            name: "skill:review-pr".into(),
            description: "PR review".into(),
            source: CommandSource::Skill,
            ..CommandEntry::default()
        },
    ];
    rig.type_text("please use /re");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Skill));
    assert_eq!(rig.labels(), vec!["skill:review-pr"]);
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if !a.contains(&Action::Submit(SubmitKind::Default)))
    );
    assert_eq!(rig.store.editor.text(), "please use /skill:review-pr ");
}

#[test]
fn scoped_queries_filter_by_directory() {
    let mut rig = Rig::with_dirs(
        &[
            "lib/popup.rs",
            "src/",
            "src/main.rs",
            "src/ui/",
            "src/ui/popup.rs",
        ],
        &["src/ui"],
        "scope",
    );
    rig.type_text("@src/ui/pop");
    assert_eq!(rig.labels(), vec!["popup.rs"]);
    assert_eq!(rig.view.popup.items[0].description, "src/ui/popup.rs");
    rig.store.editor.set_text("");
    rig.type_text("@src/");
    assert_eq!(rig.labels(), vec!["ui/", "main.rs"]);
}

#[test]
fn path_arguments_list_a_directory() {
    let dir = std::env::temp_dir().join(format!("octocode-popup-arg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("docs")).expect("dir");
    std::fs::write(dir.join("notes.md"), "x").expect("file");
    let mut rig = Rig::new(&[]);
    rig.store.session.meta.cwd = dir.to_string_lossy().into_owned();
    rig.store.session.commands = vec![CommandEntry {
        name: "import".into(),
        argument_kind: Some("path".into()),
        ..CommandEntry::default()
    }];
    rig.type_text("/import ");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Path));
    assert_eq!(rig.labels(), vec!["docs/", "notes.md"]);
    rig.type_text("no");
    assert_eq!(rig.labels(), vec!["notes.md"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/import notes.md");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn tab_forces_a_file_list_and_one_match_inserts_at_once() {
    let dir = std::env::temp_dir().join(format!("octocode-popup-tab-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(dir.join("unique-name.txt"), "x").expect("file");
    std::fs::write(dir.join("other.txt"), "x").expect("file");
    let mut rig = Rig::new(&[]);
    rig.store.session.meta.cwd = dir.to_string_lossy().into_owned();
    rig.store.editor.set_text("open uni");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "open unique-name.txt");
    rig.store.editor.set_text("open ");
    rig.press(key(KeyCode::Tab));
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.view.popup.items.len(), 2);
    // A command line without a space is not a path.
    rig.view.popup.close();
    rig.store.editor.set_text("/mod");
    let outcome = rig.press(key(KeyCode::Tab));
    assert!(matches!(outcome, KeyOutcome::Consumed(_)));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rows_follow_the_host_setting_and_scroll_with_a_position_foot() {
    let names: Vec<String> = (0..12).map(|n| format!("file{n:02}.rs")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let mut rig = Rig::new(&refs);
    rig.store.session.meta.settings = HostSettings {
        autocomplete_max_visible: 4,
        ..HostSettings::default()
    };
    rig.type_text("@file");
    let lines = draw(&mut rig, 70, 20, Rect::new(0, 2, 70, 3));
    // Box rows 2..5; the list starts under it, indented by the 2-column inset.
    assert!(lines[5].starts_with("  › file00.rs"), "{lines:?}");
    assert!(lines[8].contains("file03.rs"));
    assert!(
        lines[9].contains("1–4/12") && lines[9].contains("tab/enter insert · esc close"),
        "{lines:?}"
    );
    assert!(lines[10].is_empty());
    // Selecting past the window scrolls it, centred on the selection.
    for _ in 0..6 {
        rig.press(key(KeyCode::Down));
    }
    let lines = draw(&mut rig, 70, 20, Rect::new(0, 2, 70, 3));
    assert!(lines[9].contains("5–8/12"), "{lines:?}");
    assert!(
        lines.iter().any(|l| l.starts_with("  › file06.rs")),
        "{lines:?}"
    );
    // Out-of-range settings clamp.
    rig.store.session.meta.settings.autocomplete_max_visible = 99;
    assert_eq!(max_visible(&rig.store), 20);
    rig.store.session.meta.settings.autocomplete_max_visible = 1;
    assert_eq!(max_visible(&rig.store), 3);
    rig.store.session.meta.settings.autocomplete_max_visible = 0;
    assert_eq!(max_visible(&rig.store), 3);
    assert_eq!(
        max_visible(&Store::new()),
        5,
        "the host default `autocompleteMaxVisible`"
    );
}

#[test]
fn command_rows_align_a_description_column_and_fold_on_narrow_widths() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![
        entry("compact", "Compact the conversation to free context"),
        entry("model", "Pick a model"),
    ];
    rig.press(key(KeyCode::Char('/')));
    let lines = draw(&mut rig, 80, 14, Rect::new(0, 4, 80, 3));
    assert!(
        lines[7].starts_with("  › compact     Compact the conversation"),
        "{lines:?}"
    );
    assert!(
        lines[8].starts_with("    model       Pick a model"),
        "{lines:?}"
    );
    // Narrow: no description column.
    let lines = draw(&mut rig, 30, 14, Rect::new(0, 4, 30, 3));
    assert!(lines[7].trim_end().ends_with("› compact"), "{lines:?}");
    assert!(!lines[7].contains("Compact the"));
    // Very narrow: the box has no inset and nothing overflows the width.
    let lines = draw(&mut rig, 12, 14, Rect::new(0, 4, 12, 3));
    assert!(lines.iter().all(|l| str_width(l) <= 12), "{lines:?}");
}

#[test]
fn wide_characters_and_emoji_stay_inside_the_list() {
    let mut rig = Rig::new(&["zzdocs/", "zzdocs/日本語のメモ.md", "zzdocs/🦀crab.rs"]);
    rig.type_text("@zzdocs/");
    assert_eq!(rig.view.popup.items.len(), 2);
    for width in [60u16, 24, 14] {
        let lines = draw(&mut rig, width, 12, Rect::new(0, 2, width, 3));
        assert!(
            lines.iter().all(|l| str_width(l) <= usize::from(width)),
            "{lines:?}"
        );
        assert!(
            lines.iter().any(|l| l.contains('日') || l.contains('🦀')),
            "{lines:?}"
        );
    }
}

#[test]
fn the_list_sits_above_the_box_when_nothing_fits_below() {
    let mut rig = Rig::new(&["a.rs", "b.rs"]);
    rig.type_text("@");
    // The box (rows 9..12) ends on the last row: the two rows and the hint go right above it (rows 6..9).
    let lines = draw(&mut rig, 50, 12, Rect::new(0, 9, 50, 3));
    assert!(lines[6].starts_with("  › a.rs"), "{lines:?}");
    assert!(lines[7].starts_with("    b.rs"), "{lines:?}");
    assert!(
        lines[8].contains("tab/enter insert · esc close"),
        "{lines:?}"
    );
    assert!(lines[5].is_empty(), "{lines:?}");
    // Neither below nor above fits the full list, but 1 row above clips cleanly instead of disappearing.
    rig.view.interact = crate::ui::InteractionRegistry::default();
    let lines = draw(&mut rig, 50, 4, Rect::new(0, 1, 50, 3));
    assert!(lines[0].starts_with("  › a.rs"), "{lines:?}");
    assert!(rig.view.interact.by_target(&Target::PopupItem(0)).is_some());
    // With 0 rows both above and below, nothing is drawn and nothing is clickable.
    rig.view.interact = crate::ui::InteractionRegistry::default();
    let lines = draw(&mut rig, 50, 3, Rect::new(0, 0, 50, 3));
    assert!(lines.iter().all(String::is_empty), "{lines:?}");
    assert!(rig.view.interact.by_target(&Target::PopupItem(0)).is_none());
}

#[test]
fn rows_register_clickable_regions_and_a_click_accepts() {
    let mut rig = Rig::new(&["a.rs", "b.rs"]);
    rig.type_text("@");
    draw(&mut rig, 50, 12, Rect::new(0, 2, 50, 3));
    for target in [Target::PopupItem(0), Target::PopupItem(1), Target::Popup] {
        assert!(rig.view.interact.by_target(&target).is_some(), "{target:?}");
    }
    let actions = accept_index(&mut rig.view, 1, &rig.store);
    for action in actions {
        reduce(&mut rig.store, action);
    }
    assert_eq!(rig.store.editor.text(), "@b.rs ");
    assert!(!rig.view.popup.is_open());
}

#[test]
fn untrusted_labels_are_drawn_on_one_clean_line() {
    assert_eq!(clean_line("a\x1b[31mred\x1b[0m\nb\u{202e}c"), "ared bc");
    assert_eq!(group_thousands(1234567), "1 234 567");
    assert_eq!(group_thousands(12), "12");
}

#[test]
fn the_index_narrows_while_the_query_extends() {
    let mut rig = Rig::new(&["src/alpha.rs", "src/beta.rs", "alpine.md"]);
    rig.type_text("@al");
    assert_eq!(rig.labels().len(), 2);
    let cached = rig.view.popup.narrow.matched.len();
    assert_eq!(cached, 2);
    rig.type_text("ph");
    assert_eq!(rig.labels(), vec!["alpha.rs"]);
    // Backspacing widens again.
    rig.press(key(KeyCode::Backspace));
    rig.press(key(KeyCode::Backspace));
    assert_eq!(rig.labels().len(), 2);
}

#[test]
fn a_paste_closes_the_list_and_a_click_keeps_it_in_step() {
    let mut rig = Rig::new(&["abc.rs"]);
    rig.type_text("@ab");
    assert!(rig.view.popup.is_open());
    reduce(
        &mut rig.store,
        Action::Editor(EditorAction::Paste("c".into())),
    );
    rig.view.popup.sync(&rig.store);
    assert_eq!(rig.store.editor.text(), "@abc");
    assert!(!rig.view.popup.is_open());
    // A click that only moves the cursor re-reads the token under it.
    rig.type_text(" @a");
    assert!(rig.view.popup.is_open());
    reduce(&mut rig.store, Action::Editor(EditorAction::SetCursor(3)));
    rig.view.popup.sync(&rig.store);
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.view.popup.prefix, "@ab");
}

#[test]
fn a_character_delete_reopens_a_list_and_a_space_opens_none() {
    let mut rig = Rig::new(&["a.rs"]);
    rig.type_text("@a");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@a.rs ");
    assert!(!rig.view.popup.is_open());
    rig.press(key(KeyCode::Backspace));
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.labels(), vec!["a.rs"]);

    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "model".into(),
        argument_values: vec!["gpt".into(), "glm".into()],
        ..CommandEntry::default()
    }];
    rig.type_text("/model");
    rig.press(key(KeyCode::Esc));
    assert!(!rig.view.popup.is_open());
    // A space typed with no list is no trigger; a letter in the command is.
    rig.type_text(" ");
    assert!(!rig.view.popup.is_open());
    rig.type_text("g");
    assert_eq!(rig.labels(), vec!["gpt", "glm"]);
}

#[test]
fn an_esc_dismissal_ends_once_the_cursor_leaves_the_token() {
    let mut rig = Rig::new(&["abc.rs"]);
    rig.type_text("@ab");
    rig.press(key(KeyCode::Esc));
    rig.type_text(" hello");
    for _ in 0..6 {
        rig.press(key(KeyCode::Left));
    }
    // Back inside `@ab`: the mark cleared when the cursor left, so typing opens the list again.
    rig.press(key(KeyCode::Char('c')));
    assert_eq!(rig.store.editor.text(), "@abc hello");
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.labels(), vec!["abc.rs"]);
}

#[test]
fn ctrl_c_closes_only_the_list_and_shift_ctrl_p_stays_the_model_cycle() {
    let mut rig = Rig::new(&["a1", "a2"]);
    rig.type_text("@a");
    let ctrl_c = KeyEvent {
        modifiers: KeyModifiers::CONTROL,
        ..key(KeyCode::Char('c'))
    };
    // The first Ctrl+C closes the open list as Esc does; the draft stays and nothing reaches the app.
    assert!(matches!(
        handle_key(&mut rig.view, &ctrl_c, &rig.store),
        KeyOutcome::Consumed(actions) if actions.is_empty()
    ));
    assert!(!rig.view.popup.is_open());
    assert_eq!(rig.store.editor.text(), "@a");
    // With the list closed, Ctrl+C is the app's (clear, then exit).
    assert!(matches!(
        handle_key(&mut rig.view, &ctrl_c, &rig.store),
        KeyOutcome::Pass
    ));
    // A new trigger character opens a list again.
    rig.type_text(" @a");
    assert!(rig.view.popup.is_open());
    let shift_ctrl_p = KeyEvent {
        modifiers: KeyModifiers::CONTROL | KeyModifiers::SHIFT,
        ..key(KeyCode::Char('p'))
    };
    assert!(matches!(
        handle_key(&mut rig.view, &shift_ctrl_p, &rig.store),
        KeyOutcome::Pass
    ));
    assert_eq!(rig.view.popup.selected, 0);
    // Escape (`tui.select.cancel`, yielding `app.interrupt`) is the list's.
    assert!(
        matches!(handle_key(&mut rig.view, &key(KeyCode::Esc), &rig.store), KeyOutcome::Consumed(a) if a.is_empty())
    );
    assert!(!rig.view.popup.is_open());
}

#[test]
fn accepting_an_argument_or_a_single_forced_match_lists_nothing_more() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "effort".into(),
        argument_values: vec!["low".into(), "medium".into(), "high".into()],
        ..CommandEntry::default()
    }];
    rig.type_text("/effort m");
    assert_eq!(rig.labels(), vec!["medium"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/effort medium");
    assert!(!rig.view.popup.is_open());

    let mut rig = Rig::new(&["zdir/"]);
    rig.store.editor.set_text("@zd");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@zdir/");
    assert!(!rig.view.popup.is_open());
}

#[test]
fn a_quoted_directory_keeps_its_closing_quote_after_the_cursor() {
    let mut rig = Rig::with_dirs(&["my dir/", "my dir/notes.txt"], &["my dir"], "quoted");
    rig.type_text("@my");
    let dir = rig
        .view
        .popup
        .items
        .iter()
        .position(|item| item.kind == ItemKind::Directory)
        .expect("directory row");
    assert_eq!(rig.view.popup.items[dir].value, "@\"my dir/\"");
    for action in accept_index(&mut rig.view, dir, &rig.store) {
        reduce(&mut rig.store, action);
    }
    rig.view.popup.sync(&rig.store);
    assert_eq!(rig.store.editor.text(), "@\"my dir/\"");
    assert_eq!(rig.store.editor.buffer.cursor(), "@\"my dir/".len());
    // The list drilled in; a file then closes the one quote.
    assert_eq!(rig.labels(), vec!["notes.txt"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@\"my dir/notes.txt\" ");
}

#[test]
fn the_wheel_moves_one_row_and_stops_at_the_ends() {
    let mut rig = Rig::new(&["a1", "a2", "a3"]);
    rig.type_text("@a");
    rig.view.popup.scroll(-3);
    assert_eq!(rig.view.popup.selected, 0);
    for _ in 0..5 {
        rig.view.popup.scroll(1);
    }
    assert_eq!(rig.view.popup.selected, 2);
    rig.view.popup.scroll(-1);
    assert_eq!(rig.view.popup.selected, 1);
}

#[test]
fn the_list_follows_the_editor_padding() {
    let mut rig = Rig::new(&["a.rs"]);
    rig.store.session.meta.settings.editor_padding_x = 2;
    rig.type_text("@");
    // Inside the box (2) and its padding (2): column 4, and four columns narrower on each side.
    let lines = draw(&mut rig, 30, 12, Rect::new(0, 2, 30, 3));
    assert!(lines[5].starts_with("    › a.rs"), "{lines:?}");
    let region = rig
        .view
        .interact
        .by_target(&Target::PopupItem(0))
        .expect("row region");
    assert_eq!((region.rect.x, region.rect.width), (4, 22));
    // Unboxed and narrow: the padding is clamped to the width.
    let lines = draw(&mut rig, 6, 12, Rect::new(0, 2, 6, 3));
    assert!(lines.iter().all(|l| str_width(l) <= 6), "{lines:?}");
}

#[test]
fn argument_rows_use_the_fixed_column_and_command_rows_the_fitted_one() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![
        entry("help", ""),
        entry("compact", "Compact the conversation"),
        entry("model", "Pick a model"),
    ];
    rig.type_text("/");
    let lines = draw(&mut rig, 80, 14, Rect::new(0, 4, 80, 3));
    assert_eq!(lines[8].find("Compact the"), Some(16), "{lines:?}");
    rig.type_text("help ");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Argument));
    let lines = draw(&mut rig, 80, 14, Rect::new(0, 4, 80, 3));
    assert_eq!(lines[8].find("Compact the"), Some(36), "{lines:?}");
}

#[test]
fn a_home_scope_needs_the_hosts_home_directory() {
    // Without `host.meta.home`, `~/src/` is no scope (it must not read as `./src/`).
    let mut rig = Rig::new(&["src/", "src/main.rs"]);
    rig.store.session.meta.home = None;
    rig.type_text("@~/src/");
    assert!(rig.view.popup.items.is_empty(), "{:?}", rig.labels());
    assert_eq!(
        rig.view.popup.empty_text.as_deref(),
        Some("No files match \"~/src/\"")
    );
}

#[test]
fn a_stale_prefix_never_edits_the_wrong_text() {
    let mut rig = Rig::new(&["日本.md"]);
    rig.type_text("@日");
    assert!(rig.view.popup.is_open());
    // The text changes behind the popup's back (no sync): accepting re-reads it and stays on char boundaries.
    rig.store.editor.set_text("x");
    let actions = accept_index(&mut rig.view, 0, &rig.store);
    assert!(actions.is_empty());
    assert_eq!(rig.store.editor.text(), "x");
    // A cursor inside a wide character, or a prefix the text no longer ends in, gives no edit (and no panic).
    let popup = PopupState {
        prefix: "@日".into(),
        kind: Some(PopupKind::File),
        ..PopupState::default()
    };
    assert!(
        popup
            .completion_edit(&rig_item("@日本.md"), "ab@日", 5)
            .is_none()
    );
    assert!(
        popup
            .completion_edit(&rig_item("@日本.md"), "ab@x", 4)
            .is_none()
    );
    let edit = popup
        .completion_edit(&rig_item("@日本.md"), "ab@日", 6)
        .expect("edit");
    assert_eq!(
        (edit.start, edit.end, edit.text.as_str()),
        (2, 6, "@日本.md ")
    );
}

fn rig_item(value: &str) -> PopupItem {
    PopupItem {
        value: value.to_string(),
        label: value.to_string(),
        description: String::new(),
        kind: ItemKind::File,
        matches: Vec::new(),
    }
}

fn host_frame(rig: &mut Rig, value: serde_json::Value) {
    let frame = crate::protocol::decode_host_line(&value.to_string()).expect("decodes");
    reduce(&mut rig.store, Action::Host(frame));
    rig.view.popup.sync(&rig.store);
}

fn type_bang(rig: &mut Rig, text: &str) {
    for ch in text.chars() {
        rig.press(key(KeyCode::Char(ch)));
    }
}

fn complete_id(rig: &mut Rig) -> String {
    let KeyOutcome::Consumed(actions) = handle_key(&mut rig.view, &key(KeyCode::Tab), &rig.store)
    else {
        panic!("tab passed");
    };
    let mut id = None;
    for action in actions {
        for effect in reduce(&mut rig.store, action) {
            if let crate::store::Effect::Send(crate::protocol::ClientFrame::EditorComplete {
                id: sent,
                ..
            }) = effect
            {
                id = Some(sent);
            }
        }
    }
    id.expect("tab on a `!` line asks the host")
}

#[test]
fn tab_on_a_shell_line_asks_the_host_and_shows_its_rows() {
    let mut rig = Rig::new(&["src/main.rs"]);
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.watch", "change": false, "complete": true }),
    );
    type_bang(&mut rig, "!git s");
    let id = complete_id(&mut rig);
    assert!(!rig.view.popup.is_open(), "the list waits for the host");
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.completions", "id": id, "prefix": "s",
        "items": [{ "label": "status", "insert": "status", "description": "git status" },
                  { "label": "stash", "insert": "stash" }] }),
    );
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Shell));
    assert_eq!(rig.view.popup.items.len(), 2);
    rig.press(key(KeyCode::Down));
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "!git stash");
    assert!(!rig.view.popup.is_open());
}

#[test]
fn the_shell_list_closes_when_the_draft_changes() {
    let mut rig = Rig::new(&[]);
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.watch", "change": false, "complete": true }),
    );
    type_bang(&mut rig, "!ls ");
    let id = complete_id(&mut rig);
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.completions", "id": id, "prefix": "",
        "items": [{ "label": "a", "insert": "a" }, { "label": "b", "insert": "b" }] }),
    );
    assert!(rig.view.popup.is_open());
    rig.press(key(KeyCode::Char('z')));
    assert!(!rig.view.popup.is_open());
}

#[test]
fn an_answer_without_rows_falls_back_to_the_file_list() {
    let mut rig = Rig::with_dirs(&["src/main.rs", "src/lib.rs"], &["src"], "shell-fallback");
    let cwd = std::path::PathBuf::from(rig.store.session.cwd());
    std::fs::write(cwd.join("src/main.rs"), "").expect("main.rs");
    std::fs::write(cwd.join("src/lib.rs"), "").expect("lib.rs");
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.watch", "change": false, "complete": true }),
    );
    type_bang(&mut rig, "!cat src/");
    let id = complete_id(&mut rig);
    host_frame(
        &mut rig,
        serde_json::json!({ "type": "editor.completions", "id": id, "prefix": "src/", "items": [] }),
    );
    assert!(rig.view.popup.is_open());
    assert_ne!(rig.view.popup.kind, Some(PopupKind::Shell));
    let _ = std::fs::remove_dir_all(&cwd);
}

#[test]
fn without_a_host_provider_tab_on_a_shell_line_stays_local() {
    let mut rig = Rig::new(&[]);
    type_bang(&mut rig, "!ls ");
    let KeyOutcome::Consumed(actions) = handle_key(&mut rig.view, &key(KeyCode::Tab), &rig.store)
    else {
        panic!("tab passed");
    };
    assert!(!actions.iter().any(|a| matches!(a, Action::Extension(_))));
}

#[test]
fn the_menu_is_built_once_per_catalog() {
    let mut store = Store::default();
    store.session.commands = vec![entry("compact", "Compact"), entry("model", "Pick a model")];
    let first = menu_commands(&store);
    assert!(
        std::rc::Rc::ptr_eq(&first, &menu_commands(&store)),
        "a keystroke reuses the menu"
    );
    store.session.commands.push(entry("new", "Start"));
    let next = menu_commands(&store);
    assert!(!std::rc::Rc::ptr_eq(&first, &next));
    assert_eq!(next.len(), 3, "a changed catalog builds again");
}

#[test]
#[ignore = "manual large workspace autocomplete measurement"]
fn large_index_typing_cost() {
    let mut rig = Rig::new(&[]);
    rig.store.session.files = Arc::new(
        (0..30_000)
            .map(|n| format!("src/package{n:05}/agent.rs"))
            .collect(),
    );
    let mut elapsed = Vec::new();
    for ch in "@agent".chars() {
        let start = Instant::now();
        rig.press(key(KeyCode::Char(ch)));
        elapsed.push(start.elapsed().as_micros());
    }
    let start = Instant::now();
    wait_for_ranking(&mut rig);
    assert_eq!(rig.view.popup.items.len(), MAX_PATH_SUGGESTIONS);
    println!(
        "autocomplete: key handling us {elapsed:?}, remaining wait us {}",
        start.elapsed().as_micros()
    );
}

fn wait_for_ranking(rig: &mut Rig) {
    let start = Instant::now();
    while rig.view.popup.indexing {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "file search did not settle"
        );
        std::thread::sleep(Duration::from_millis(1));
        rig.view.popup.sync(&rig.store);
    }
}

#[test]
fn large_rankings_follow_the_current_query_and_index_only() {
    let mut rig = Rig::new(&[]);
    let make_index = |name: &str| {
        let mut paths = (0..3_000)
            .map(|n| format!("docs/file{n:04}.rs"))
            .collect::<Vec<_>>();
        paths.push(format!("source/{name}.rs"));
        Arc::new(paths)
    };
    rig.store.session.files = make_index("needle");
    rig.type_text("@needle");
    assert!(rig.view.popup.indexing);
    assert!(rig.view.popup.items.is_empty());
    // Exercise the pending snapshot before the next sync can collect the background result.
    assert_eq!(
        keys::confirm(&mut rig.view, &rig.store),
        KeyOutcome::consumed()
    );
    assert_eq!(rig.store.editor.text(), "@needle");
    wait_for_ranking(&mut rig);
    assert_eq!(rig.labels(), vec!["needle.rs"]);
    rig.store.session.files = make_index("needle2");
    rig.view.popup.sync(&rig.store);
    assert!(rig.view.popup.items.is_empty());
    wait_for_ranking(&mut rig);
    assert_eq!(rig.labels(), vec!["needle2.rs"]);
    rig.press(key(KeyCode::Backspace));
    rig.press(key(KeyCode::Esc));
    assert!(!rig.view.popup.is_open());
    rig.type_text(" @file0010");
    wait_for_ranking(&mut rig);
    assert_eq!(rig.labels(), vec!["file0010.rs"]);
}

#[test]
fn slash_model_space_completes_models_from_session_models_without_duplicate_argument_values() {
    let mut rig = Rig::new(&[]);
    rig.store.session.models = vec![
        crate::protocol::ModelOption {
            provider: "gemini-custom".into(),
            id: "gemini-4-carbon".into(),
            name: "Gemini 4 Carbon".into(),
            badges: vec![crate::protocol::ModelBadge::StartupDefault],
            ..crate::protocol::ModelOption::default()
        },
        crate::protocol::ModelOption {
            provider: "anthropic-custom".into(),
            id: "claude-sonnet-5-5".into(),
            name: "Claude Sonnet 5.5".into(),
            ..crate::protocol::ModelOption::default()
        },
    ];
    rig.store.session.model = Some(crate::protocol::Model {
        provider: "anthropic-custom".into(),
        id: "claude-sonnet-5-5".into(),
        name: "Claude Sonnet 5.5".into(),
        input: Vec::new(),
        thinking_level: None,
        thinking_levels: None,
        billing: None,
        kind: None,
    });
    rig.type_text("/model ");
    assert!(rig.view.popup.is_open());
    assert_eq!(
        rig.labels(),
        vec![
            "anthropic-custom/claude-sonnet-5-5",
            "gemini-custom/gemini-4-carbon",
        ]
    );
    assert!(rig.view.popup.items[0].description.contains("active"));
    assert!(rig.view.popup.items[1].description.contains("default"));
    rig.type_text("--set");
    assert_eq!(rig.labels()[0], "--set-default ");
}

#[test]
fn clicking_slash_model_in_command_popup_opens_model_picker_modal_even_when_models_exist() {
    let mut rig = Rig::new(&[]);
    rig.store.session.models = vec![crate::protocol::ModelOption {
        provider: "gemini-custom".into(),
        id: "gemini-4-carbon".into(),
        name: "Gemini 4 Carbon".into(),
        ..crate::protocol::ModelOption::default()
    }];
    rig.type_text("/mod");
    assert!(rig.view.popup.is_open());
    let model_idx = rig
        .view
        .popup
        .items
        .iter()
        .position(|item| item.value == "model")
        .expect("/model in popup");
    let actions = click_index(&mut rig.view, model_idx, &rig.store);
    for action in actions {
        reduce(&mut rig.store, action);
    }
    assert_eq!(
        rig.store.overlay.stack().last().map(|entry| &entry.kind),
        Some(&crate::store::OverlayKind::ModelPicker)
    );
    assert!(rig.store.editor.text().is_empty());
}

#[test]
fn tab_then_enter_on_slash_model_opens_model_picker_modal_instead_of_inserting_first_arg() {
    let mut rig = Rig::new(&[]);
    rig.store.session.models = vec![crate::protocol::ModelOption {
        provider: "gemini-custom".into(),
        id: "gemini-4-carbon".into(),
        name: "Gemini 4 Carbon".into(),
        ..crate::protocol::ModelOption::default()
    }];
    rig.type_text("/mod");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/model ");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Argument));
    rig.press(key(KeyCode::Enter));
    assert_eq!(
        rig.store.overlay.stack().last().map(|entry| &entry.kind),
        Some(&crate::store::OverlayKind::ModelPicker)
    );
    assert!(rig.store.editor.text().is_empty());
}

#[test]
fn tab_down_up_enter_on_slash_model_selects_row_zero_when_explicitly_navigated() {
    let mut rig = Rig::new(&[]);
    rig.store.session.models = vec![
        crate::protocol::ModelOption {
            provider: "gemini-custom".into(),
            id: "gemini-4-carbon".into(),
            name: "Gemini 4 Carbon".into(),
            ..crate::protocol::ModelOption::default()
        },
        crate::protocol::ModelOption {
            provider: "anthropic-custom".into(),
            id: "claude-sonnet-5-5".into(),
            name: "Claude Sonnet 5.5".into(),
            ..crate::protocol::ModelOption::default()
        },
    ];
    rig.type_text("/mod");
    rig.press(key(KeyCode::Tab));
    rig.press(key(KeyCode::Down));
    rig.press(key(KeyCode::Up));
    assert_eq!(rig.view.popup.selected, 0);
    rig.press(key(KeyCode::Enter));
    assert_eq!(
        rig.store.editor.text(),
        "/model gemini-custom/gemini-4-carbon"
    );
    assert!(rig.store.overlay.stack().is_empty());
}

#[test]
fn first_char_at_on_unstarted_index_never_hangs_on_indexing_and_apply_meta_starts_first_index() {
    let mut store = Store::new();
    // Simulate `has_lazy_host` pre-populating `cwd` before `host.meta` arrives.
    store.session.meta.cwd = "/workspace".to_string();
    let mut view = ViewState::new();
    let _ = handle_key(&mut view, &key(KeyCode::Char('@')), &store);
    reduce(&mut store, Action::Editor(EditorAction::Insert('@')));
    view.popup.sync(&store);
    assert!(view.popup.is_open());
    assert!(
        !view.popup.indexing,
        "an unstarted index must not block Enter forever"
    );
    assert_eq!(view.popup.empty_text.as_deref(), Some("No files found"));
    assert_eq!(confirm(&mut view, &store), KeyOutcome::Pass);

    // When `host.meta` arrives with the same pre-seeded `cwd`, it still starts the missing first build.
    let frame = crate::protocol::decode_host_line(
        &serde_json::json!({ "type": "host.meta", "version": "1", "cwd": "/workspace" })
            .to_string(),
    )
    .expect("decodes");
    let effects = reduce(&mut store, Action::Host(frame));
    assert!(store.session.files_status.building);
    assert!(effects.iter().any(|effect| matches!(
        effect,
        crate::store::Effect::IndexFiles { root } if root == std::path::Path::new("/workspace")
    )));
}

#[test]
fn empty_at_query_and_directory_drill_rank_synchronously_above_inline_limit() {
    let mut paths: Vec<String> = (0..2_500).map(|n| format!("docs/file{n:04}.md")).collect();
    paths.push("README.md".to_string());
    paths.push("docs/".to_string());
    paths.sort();
    let mut rig = Rig::with_dirs(&[], &["docs"], "sync-empty-at");
    let cwd = std::path::PathBuf::from(rig.store.session.cwd()).clone();
    rig.store.session.files = Arc::new(paths);
    rig.press(key(KeyCode::Char('@')));
    assert!(
        !rig.view.popup.indexing,
        "bare `@` on >1024 files ranks synchronously on the first frame"
    );
    assert_eq!(rig.labels(), vec!["docs/", "README.md"]);
    rig.type_text("docs/");
    assert!(!rig.view.popup.indexing);
    assert_eq!(rig.view.popup.items.len(), MAX_PATH_SUGGESTIONS);
    let _ = std::fs::remove_dir_all(cwd);
}

#[test]
fn noop_sync_and_modifier_keys_preserve_armed_trigger_on_first_char() {
    let mut rig = Rig::new(&["src/lib.rs"]);
    // Sync initial empty buffer so `synced` matches the pre-edit state.
    rig.view.popup.sync(&rig.store);
    let _ = handle_key(&mut rig.view, &key(KeyCode::Char('@')), &rig.store);
    // An extra sync before the editor action reduces (or a Kitty Shift modifier event) must not
    // clear `keyed`/`armed`.
    rig.view.popup.sync(&rig.store);
    let shift = KeyEvent {
        code: KeyCode::Modifier(ratatui::crossterm::event::ModifierKeyCode::LeftShift),
        modifiers: KeyModifiers::SHIFT,
        kind: KeyEventKind::Press,
        state: KeyEventState::NONE,
    };
    let _ = handle_key(&mut rig.view, &shift, &rig.store);
    reduce(&mut rig.store, Action::Editor(EditorAction::Insert('@')));
    rig.view.popup.sync(&rig.store);
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.labels(), vec!["lib.rs"]);
    assert_eq!(rig.view.popup.items[0].description, "src/lib.rs");
}

#[test]
fn completing_at_or_slash_before_existing_space_avoids_double_spaces_and_handles_extra_spaces() {
    let mut rig = Rig::new(&["README.md"]);
    rig.store.editor.set_text(" explain this");
    reduce(&mut rig.store, Action::Editor(EditorAction::SetCursor(0)));
    rig.press(key(KeyCode::Char('@')));
    assert_eq!(rig.labels(), vec!["README.md"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "@README.md explain this");

    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "effort".into(),
        argument_values: vec!["low".into(), "high".into()],
        ..CommandEntry::default()
    }];
    rig.type_text("/effort   h");
    assert_eq!(rig.labels(), vec!["high"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/effort   high");
}

#[test]
fn comma_and_semicolon_allow_natural_at_triggers_and_end_dismissed_tokens() {
    let mut rig = Rig::new(&["alpha.rs", "beta.rs"]);
    rig.type_text("@alpha.rs");
    rig.press(key(KeyCode::Esc));
    assert!(!rig.view.popup.is_open());
    rig.type_text(",@b");
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.labels(), vec!["beta.rs"]);
}

#[test]
fn same_length_catalog_update_refreshes_open_slash_argument_popup() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "octocode".into(),
        description: "Run CLI".into(),
        argument_values: Vec::new(),
        ..CommandEntry::default()
    }];
    rig.type_text("/octocode ");
    assert!(!rig.view.popup.is_open());
    // Warm CLI help finishes and updates `argument_values` without changing `commands.len()`.
    rig.store.session.commands[0].argument_values =
        vec!["status".into(), "backlog".into(), "context".into()];
    rig.view.popup.sync(&rig.store);
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Argument));
    assert_eq!(rig.labels(), vec!["status", "backlog", "context"]);
}

#[test]
fn slash_aliases_complete_arguments_and_multi_alias_rows_never_cross_match() {
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![
        CommandEntry {
            name: "effort".into(),
            aliases: vec!["thinking".into()],
            argument_values: vec!["low".into(), "medium".into(), "high".into()],
            ..CommandEntry::default()
        },
        CommandEntry {
            name: "new".into(),
            aliases: vec!["clear".into(), "reset".into()],
            ..CommandEntry::default()
        },
    ];
    rig.type_text("/thinking ");
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Argument));
    assert_eq!(rig.labels(), vec!["low", "medium", "high"]);

    rig.view.popup.close();
    rig.store.editor.set_text("");
    rig.type_text("/cert");
    assert!(
        !rig.labels().contains(&"new".to_string()),
        "`cert` must not fuzzy-match across `clear` + `reset`"
    );
}

#[test]
fn enter_on_absolute_path_argument_or_required_arg_command_inserts_without_premature_submit() {
    let dir = std::env::temp_dir().join(format!("octocode-popup-abs-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    std::fs::write(dir.join("session.jsonl"), "x").expect("file");
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "import".into(),
        argument_hint: Some("<path>".into()),
        argument_kind: Some("path".into()),
        ..CommandEntry::default()
    }];
    rig.type_text("/imp");
    // Enter on `/import` (`<path>` required) inserts `/import ` and opens path completion instead of submitting bare.
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if !a.contains(&Action::Submit(SubmitKind::Default)))
    );
    assert_eq!(rig.store.editor.text(), "/import ");

    let abs_prefix = format!("{}/ses", dir.display());
    rig.type_text(&abs_prefix);
    assert_eq!(rig.view.popup.kind, Some(PopupKind::Path));
    assert_eq!(rig.labels(), vec!["session.jsonl"]);
    let outcome = rig.press(key(KeyCode::Enter));
    assert!(
        matches!(&outcome, KeyOutcome::Consumed(a) if !a.contains(&Action::Submit(SubmitKind::Default))),
        "Enter on an absolute path argument must insert the path, not submit prematurely"
    );
    assert_eq!(
        rig.store.editor.text(),
        format!("/import {}/session.jsonl", dir.display())
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn slash_model_flags_and_trailing_space_arguments_preserve_prior_tokens() {
    let mut rig = Rig::new(&[]);
    rig.store.session.models = vec![
        crate::protocol::ModelOption {
            provider: "anthropic-custom".into(),
            id: "claude-sonnet-5-5".into(),
            name: "Claude Sonnet 5.5".into(),
            ..crate::protocol::ModelOption::default()
        },
        crate::protocol::ModelOption {
            provider: "gemini-custom".into(),
            id: "gemini-4-carbon".into(),
            name: "Gemini 4 Carbon".into(),
            ..crate::protocol::ModelOption::default()
        },
    ];
    rig.type_text("/model --set");
    assert_eq!(rig.labels(), vec!["--set-default "]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "/model --set-default ");
    rig.type_text("claude");
    assert_eq!(rig.labels(), vec!["anthropic-custom/claude-sonnet-5-5"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(
        rig.store.editor.text(),
        "/model --set-default anthropic-custom/claude-sonnet-5-5"
    );
    // Trailing space closes cleanly; starting a second flag offers remaining flags.
    rig.type_text(" ");
    assert!(!rig.view.popup.is_open());
    rig.type_text("--l");
    assert_eq!(
        rig.labels(),
        vec!["--set-default anthropic-custom/claude-sonnet-5-5 --local"]
    );
    // Multi-byte Unicode whitespace (U+3000 ideographic space, U+00A0 NBSP) splits on char boundaries without panicking.
    rig.view.popup.close();
    rig.store.editor.set_text("");
    rig.type_text("/model --set-default\u{3000}gem");
    assert_eq!(rig.labels(), vec!["gemini-custom/gemini-4-carbon"]);
    rig.press(key(KeyCode::Tab));
    assert_eq!(
        rig.store.editor.text(),
        "/model --set-default\u{3000}gemini-custom/gemini-4-carbon"
    );

    // Single-word `argument_values` close after a space instead of eating a second flag/word on Enter.
    let mut rig = Rig::new(&[]);
    rig.store.session.commands = vec![CommandEntry {
        name: "effort".into(),
        argument_values: vec!["low".into(), "medium".into(), "high".into()],
        ..CommandEntry::default()
    }];
    rig.type_text("/effort medium ");
    assert!(!rig.view.popup.is_open());
    rig.type_text("--local");
    assert!(!rig.view.popup.is_open());
}

#[test]
fn fallback_commands_cover_slash_menu_order_aliases_and_help_before_host_catalog() {
    let mut rig = Rig::new(&[]);
    rig.press(key(KeyCode::Char('/')));
    assert_eq!(rig.labels()[0], "help");
    rig.type_text("thinking");
    assert_eq!(rig.labels()[0], "effort");
    rig.view.popup.close();
    rig.store.editor.set_text("");
    rig.type_text("/clear");
    assert_eq!(rig.labels()[0], "new");
    rig.view.popup.close();
    rig.store.editor.set_text("");
    rig.type_text("/octo");
    assert_eq!(rig.labels()[0], "octocode");
    rig.view.popup.close();
    rig.store.editor.set_text("");
    rig.type_text("/help st");
    assert!(rig.labels().contains(&"status".to_string()));
}

#[test]
fn short_terminal_popup_flip_leaves_no_dead_gap_below_editor() {
    let names: Vec<String> = (0..8).map(|n| format!("file{n}.rs")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let mut rig = Rig::new(&refs);
    rig.type_text("@");
    let theme = Theme::default();
    let area = Rect::new(0, 0, 60, 10);
    let mut buf = Buffer::empty(area);
    crate::ui::render_root(
        &rig.store,
        &theme,
        &mut rig.view,
        area,
        &mut buf,
        Instant::now(),
        0.0,
    );
    // Editor sits directly above the 2-row footer with no dead gap row reserved below it,
    // and the popup flips cleanly into the rows above the editor.
    let footer_top = area.height.saturating_sub(2);
    assert_eq!(
        rig.view.editor.area.bottom(),
        footer_top,
        "editor area {:?} should sit flush against footer row {footer_top}",
        rig.view.editor.area
    );
    assert!(rig.view.interact.by_target(&Target::PopupItem(0)).is_some());
}

fn with_skill(files: &[&str]) -> Rig {
    let mut rig = Rig::new(files);
    rig.store.session.commands = vec![
        entry("review", "Review"),
        CommandEntry {
            name: "skill:messages-tmproxy".into(),
            description: "Messages".into(),
            source: CommandSource::Skill,
            ..CommandEntry::default()
        },
    ];
    rig
}

#[test]
fn a_top_level_folder_is_not_taken_for_a_skill_or_a_command() {
    for draft in ["what is in /tmp", "/tmp"] {
        let mut rig = with_skill(&[]);
        rig.type_text(draft);
        assert!(!rig.view.popup.is_open(), "{draft}");
        assert_eq!(rig.press(key(KeyCode::Enter)), KeyOutcome::Pass, "{draft}");
        assert_eq!(rig.store.editor.text(), draft);
    }
    // A skill whose name starts with the word is still offered, whatever folders exist.
    let mut rig = with_skill(&[]);
    rig.store.session.commands[1].name = "skill:tmp-cleaner".into();
    rig.type_text("use /tmp");
    assert_eq!(rig.labels(), vec!["skill:tmp-cleaner"]);
}

#[test]
fn a_shell_line_lists_no_skills_or_commands() {
    for draft in ["!ls /", "!ls /mes", "!!ls /mes", "!cd x\n/rev"] {
        let mut rig = with_skill(&[]);
        rig.type_text(draft);
        assert!(!rig.view.popup.is_open(), "{draft}");
    }
}

#[test]
fn a_file_accepted_in_a_shell_line_is_a_path_the_shell_can_open() {
    for (files, draft, wanted) in [
        (&["v20/notes.md"][..], "!cat @v20/no", "!cat v20/notes.md "),
        (&["my file.txt"][..], "!cat @my", "!cat 'my file.txt' "),
        (&["my file.txt"][..], "!cat @\"my", "!cat 'my file.txt' "),
        (&["a$b.txt"][..], "!!cat @a", "!!cat 'a$b.txt' "),
        (&["v20/", "v20/notes.md"][..], "!ls @v20", "!ls v20/"),
    ] {
        let mut rig = Rig::new(files);
        rig.type_text(draft);
        rig.press(key(KeyCode::Tab));
        assert_eq!(rig.store.editor.text(), wanted, "{draft}");
    }
    // A prompt keeps its `@` mention.
    let mut rig = Rig::new(&["v20/notes.md"]);
    rig.type_text("read @v20/no");
    rig.press(key(KeyCode::Tab));
    assert_eq!(rig.store.editor.text(), "read @v20/notes.md ");
}

#[test]
fn enter_runs_a_shell_line_until_a_row_is_chosen() {
    let files = &["src/types/node.ts", "src/types/web.ts"];
    let mut rig = Rig::new(files);
    rig.type_text("!npm i @types/node");
    assert!(rig.view.popup.is_open());
    assert_eq!(rig.press(key(KeyCode::Enter)), KeyOutcome::Pass);
    assert_eq!(rig.store.editor.text(), "!npm i @types/node");
    assert!(!rig.view.popup.is_open());

    // Moving to a row chooses it.
    let mut rig = Rig::new(files);
    rig.type_text("!cat @types");
    rig.press(key(KeyCode::Down));
    let row = rig.view.popup.items[rig.view.popup.selected].value.clone();
    rig.press(key(KeyCode::Enter));
    assert_eq!(rig.store.editor.text(), format!("!cat {row} "));
}
