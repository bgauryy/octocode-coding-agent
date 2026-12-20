//! Drawing: row lines, details, hints, the preview and the layer's `render`.

use super::*;

impl SessionLayer {
    fn detail_line(&self, ctx: &Ctx<'_>, row: &Row<'_>, room: usize, width: usize) -> String {
        let info = row.info;
        let extras = row.extras;
        let current = Self::is_current(ctx.store, info);
        let narrow = width <= 80;
        // (text, drop priority: higher drops first; None stays)
        let mut parts: Vec<(String, Option<u8>)> = Vec::new();
        // What another live session is doing comes first and never drops.
        if !current
            && let Some(extras) = extras.filter(|extras| extras.live == Some(true))
            && let Some(activity) = extras.activity.as_deref()
        {
            parts.push((activity_badge(activity).1, None));
        }
        parts.push((format_age(row.modified, ctx.wall_ms), None));
        let time = session_time(info, row.modified, ctx.wall_ms);
        if !time.is_empty() {
            parts.push((time, Some(0)));
        }
        if row.transcript_only {
            parts.push(("matched in transcript".to_string(), None));
        }
        if self.scope_all && self.group_mode().is_none() && !info.cwd.is_empty() {
            let checkout = worktree_of(extras).map(checkout_label);
            let folder = plain(&home_tilde(ctx.store, &info.cwd));
            parts.push((folder_column(&folder, checkout, 40), Some(5)));
        }
        if self.show_path && !info.path.is_empty() {
            parts.push((plain(&home_tilde(ctx.store, &info.path)), Some(4)));
        }
        if let Some(extras) = extras {
            if let Some(branch) = extras.branch.as_deref().filter(|b| !b.is_empty()) {
                parts.push((plain(branch), Some(7)));
            }
            if let Some(checkout) = checkout_of(extras).filter(|c| !c.is_empty() && *c != "main") {
                parts.push((plain(checkout), Some(6)));
            }
            if let Some(cost) = extras.cost.as_deref().filter(|c| !c.is_empty()) {
                parts.push((plain(cost), Some(2)));
            }
            if let Some(children) = extras.children.filter(|n| *n > 0) {
                parts.push((crate::text::plural(children, "agent"), Some(3)));
            }
            if let Some(files) = extras.files.filter(|n| *n > 0)
                && !narrow
            {
                parts.push((crate::text::plural(files, "file"), Some(9)));
            }
            if !extras.items.is_empty() {
                parts.push((plain(&extras.items.join(" ")), None));
            }
            if let Some(agent) = extras.agent.as_deref().filter(|a| !a.is_empty()) {
                parts.push((plain(agent), Some(8)));
            }
        }
        parts.push((format!("{} msgs", info.message_count), Some(1)));
        let sep = glyphs::set().sep;
        let sep_width = str_width(sep);
        let mut widths: Vec<usize> = parts.iter().map(|(text, _)| str_width(text)).collect();
        let mut total_width: usize =
            widths.iter().sum::<usize>() + sep_width * parts.len().saturating_sub(1);
        while total_width > room {
            let worst = parts
                .iter()
                .enumerate()
                .filter_map(|(index, (_, drop))| drop.map(|drop| (index, drop)))
                .fold(None::<(usize, u8)>, |best, item| match best {
                    Some((_, drop)) if drop >= item.1 => best,
                    _ => Some(item),
                });
            match worst {
                Some((index, _)) => {
                    parts.remove(index);
                    let removed_w = widths.remove(index);
                    total_width = total_width.saturating_sub(removed_w);
                    if !parts.is_empty() {
                        total_width = total_width.saturating_sub(sep_width);
                    }
                }
                None => break,
            }
        }
        let joined = parts
            .iter()
            .map(|(text, _)| text.as_str())
            .collect::<Vec<_>>()
            .join(sep);
        truncate(&joined, room.max(1)).into_owned()
    }

    /// The two lines of a row without the cursor; `width` is the list's (`renderSessionRow`).
    fn row_lines(
        &self,
        ctx: &Ctx<'_>,
        row: &Row<'_>,
        selected: bool,
        width: usize,
    ) -> Vec<Line<'static>> {
        let theme = ctx.theme;
        let info = row.info;
        let current = Self::is_current(ctx.store, info);
        let marked = self.marks.contains(&info.path);
        let confirming = matches!(&self.mode, Mode::Confirm(paths) if paths.contains(&info.path));
        let live = row.extras.filter(|extras| extras.live == Some(true));
        let shown = (!current)
            .then(|| {
                live.and_then(|extras| extras.activity.as_deref())
                    .map(activity_badge)
            })
            .flatten();
        let mark = if marked {
            Span::styled(
                glyphs::set().mark_delete.to_string(),
                theme.style(Token::Error),
            )
        } else if current {
            Span::styled(glyphs::set().mark_selected, theme.style(Token::Accent))
        } else if let Some((glyph, _, token)) = shown {
            Span::styled(glyph.to_string(), theme.style(token))
        } else if live.is_some() {
            Span::styled(
                glyphs::light(&UiState::Done).to_string(),
                theme.style(crate::theme::effects::state_token(&UiState::Done)),
            )
        } else {
            Span::raw(" ")
        };
        let title = {
            let own = title_of(info, 400);
            if !own.is_empty() {
                own
            } else if let Some(parent) = row.parent_title.as_deref() {
                format!("{} {parent}", glyphs::set().reason)
            } else {
                "(no prompt yet)".to_string()
            }
        };
        let indent = 2 + str_width(&row.prefix) + 2;
        let title = truncate(&title, width.saturating_sub(indent).max(1)).into_owned();
        let token = if confirming {
            Token::Error
        } else if current {
            Token::Accent
        } else {
            Token::Text
        };
        let title_style = if selected || has_name(info) {
            theme.bold(token)
        } else {
            theme.style(token)
        };
        let line1 = Line::from(vec![
            Span::styled(row.prefix.clone(), theme.style(Token::Dim)),
            mark,
            Span::raw(" "),
            Span::styled(title, title_style),
        ]);
        let detail = self.detail_line(ctx, row, width.saturating_sub(indent).max(1), width);
        let line2 = Line::from(vec![
            Span::raw(" ".repeat(indent.saturating_sub(2))),
            Span::styled(
                detail,
                theme.style(if confirming { Token::Error } else { Token::Dim }),
            ),
        ]);
        vec![line1, line2]
    }

    /// The hint line (`SessionSelectorHeader.renderFooter`): what Esc does now, in the order the list handles it.
    fn hint_bar(&self, store: &Store) -> Vec<Hint> {
        let cancel_key = key_text(store, cmd::SELECT_CANCEL);
        let cancel = if matches!(self.mode, Mode::Preview) {
            "close preview"
        } else if !self.marks.is_empty() {
            "clear marks"
        } else if !self.query.is_empty() {
            "clear search"
        } else {
            "close"
        };
        let mut hints = vec![
            move_hint(store, 11),
            hint(key_text(store, cmd::SELECT_CONFIRM), "resume", 0),
            hint(
                "space",
                if matches!(self.mode, Mode::Preview) {
                    "close preview"
                } else {
                    "preview"
                },
                6,
            ),
            hint(key_text(store, cmd::TAB), "scope", 3),
            hint(key_text(store, cmd::SESSION_RENAME), "rename", 7),
            hint(key_text(store, cmd::SESSION_MARK), "mark", 5),
            hint(key_text(store, cmd::SESSION_DELETE), "delete", 2),
        ];
        if !self.actions.is_empty() {
            hints.push(hint(key_text(store, cmd::SESSION_ACTIONS), "actions", 4));
        }
        hints.extend([
            hint(key_text(store, cmd::SESSION_TOGGLE_SORT), "sort", 8),
            hint(
                key_text(store, cmd::SESSION_TOGGLE_NAMED_FILTER),
                "named",
                9,
            ),
            hint(
                key_text(store, cmd::SESSION_TOGGLE_PATH),
                format!("path ({})", if self.show_path { "on" } else { "off" }),
                10,
            ),
            hint(cancel_key, cancel, 1),
        ]);
        hints
    }

    /// The detail view of one session (`renderPreview`).
    fn preview_lines(ctx: &Ctx<'_>, row: &Row<'_>, width: u16) -> Vec<Line<'static>> {
        let theme = ctx.theme;
        let info = row.info;
        let inner = usize::from(width).saturating_sub(2).max(1);
        let fit = |spans: Vec<Span<'static>>| -> Line<'static> {
            let mut line = vec![Span::raw(" ")];
            line.extend(truncate_line(&Line::from(spans), inner).spans);
            Line::from(line)
        };
        let field = |label: &str, value: String| {
            fit(vec![
                Span::styled(format!("{label:<9}"), theme.style(Token::Muted)),
                Span::styled(format!(" {value}"), theme.style(Token::Text)),
            ])
        };
        let title = title_of(info, 200);
        let mut lines = vec![
            fit(vec![Span::styled(
                if title.is_empty() {
                    "(no prompt yet)".to_string()
                } else {
                    title
                },
                theme.bold(Token::Text),
            )]),
            Line::default(),
        ];
        let prompt = crate::text::sanitize::sanitize_terminal_text(&info.first_message)
            .trim()
            .to_string();
        if !prompt.is_empty() {
            lines.push(fit(vec![Span::styled(
                "First prompt",
                theme.style(Token::Muted),
            )]));
            let mut wrapped = wrap_plain(
                &prompt,
                theme.style(Token::Text),
                u16::try_from(inner).unwrap_or(u16::MAX),
                &WrapOptions::default(),
            );
            wrapped.truncate(6);
            lines.extend(wrapped.into_iter().map(|line| fit(line.spans)));
            lines.push(Line::default());
        }
        let folder = plain(&home_tilde(ctx.store, &info.cwd));
        lines.push(field(
            "Folder",
            if folder.is_empty() {
                "(unknown)".to_string()
            } else {
                folder
            },
        ));
        if let Some(created) = known_start(info) {
            let span = format_duration_compact(duration_from_ms(row.modified - created));
            let at = civil_local(created);
            let when = format!(
                "{} {}, {}, {:02}:{:02}",
                at.month_name(),
                at.day,
                at.year,
                at.hour,
                at.minute
            );
            lines.push(field(
                "Started",
                if span.is_empty() {
                    when
                } else {
                    format!("{when}{}ran {span}", crate::theme::glyphs::set().sep)
                },
            ));
        }
        lines.push(field(
            "Active",
            format!(
                "{}{}{} msgs",
                format_age(row.modified, ctx.wall_ms),
                crate::theme::glyphs::set().sep,
                info.message_count
            ),
        ));
        let mut details: Vec<String> = Vec::new();
        if let Some(extras) = row.extras {
            if extras.live == Some(true) {
                details.push("running".to_string());
            }
            // The host's reading of the folder when it is a worktree, else the picker's own extras.
            let checkout = worktree_of(Some(extras))
                .filter(|worktree| *worktree != "main")
                .or(extras.checkout.as_deref());
            for item in [extras.branch.as_deref(), checkout, extras.cost.as_deref()]
                .into_iter()
                .flatten()
                .filter(|item| !item.is_empty())
            {
                details.push(plain(item));
            }
            if let Some(files) = extras.files.filter(|n| *n > 0) {
                details.push(crate::text::plural(files, "file"));
            }
            details.extend(extras.items.iter().map(|item| plain(item)));
            if let Some(agent) = extras.agent.as_deref().filter(|a| !a.is_empty()) {
                details.push(plain(agent));
            }
            if let Some(children) = extras.children.filter(|n| *n > 0) {
                details.push(crate::text::plural(children, "child agent"));
            }
        }
        if !details.is_empty() {
            lines.push(field("Details", details.join(glyphs::set().sep)));
        }
        lines.push(field("Id", plain(&info.id)));
        lines
    }
}

impl Component for SessionLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        16
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let theme = ctx.theme;
        let list_width =
            usize::from(super::super::picker::MAX_WIDTH.min(area.width.saturating_sub(4)))
                .saturating_sub(4)
                .max(10);
        let rows_result = self.rows(ctx.store, list_width, ctx.wall_ms);
        let rows = rows_result.as_ref().map(Vec::as_slice).unwrap_or_default();
        // The actions menu and the rename field take the list's place, without the search line.
        let in_menu = matches!(self.mode, Mode::Actions(_) | Mode::Rename { .. });
        let content_rows = match &self.mode {
            Mode::Actions(_) => self.actions.len() + 2,
            Mode::Rename { .. } => 4,
            Mode::Preview => 14,
            _ => rows.len() * 2 + rows.iter().filter(|row| row.group.is_some()).count(),
        };
        let spec = FrameSpec {
            title: "Resume session",
            header_rows: 1,
            footer_rows: 0,
            search: !in_menu,
            content_rows: content_rows.clamp(4, 16),
        };
        let areas = open(ctx, area, &spec, buf);
        let inner_width = usize::from(areas.header.width);
        // Header facts, right-aligned.
        let facts = self.facts();
        let mut spans: Vec<Span<'static>> = Vec::new();
        for (index, (text, token)) in facts.iter().enumerate() {
            if index > 0 {
                spans.push(Span::styled(glyphs::set().sep, theme.style(Token::Muted)));
            }
            if self.awaiting
                && text.starts_with("loading")
                && let Some(loader) =
                    crate::ui::design::brand_loader_span(ctx, glyphs::Family::Braille)
            {
                spans.push(loader);
            }
            spans.push(Span::styled(text.clone(), theme.style(*token)));
        }
        let facts_line = truncate_line(&Line::from(spans), inner_width);
        let used = crate::text::line_width(&facts_line);
        let mut header = vec![Span::raw(" ".repeat(inner_width.saturating_sub(used)))];
        header.extend(facts_line.spans);
        draw_lines(areas.header, &[Line::from(header)], buf);
        if areas.search.height > 0 && !in_menu {
            let placeholder = format!(
                "re:<regex>{}\"exact phrase\"",
                crate::theme::glyphs::set().sep
            );
            draw_search(ctx, areas.search, &self.query, &placeholder, buf, view);
        }
        let body_width = usize::from(areas.body.width);
        let mut range = None;
        let total;
        match &self.mode {
            Mode::Preview => {
                if let Some(row) = rows.get(self.selected) {
                    let lines = Self::preview_lines(ctx, row, areas.body.width);
                    let visible = usize::from(areas.body.height).max(1);
                    let max_scroll = lines.len().saturating_sub(visible);
                    let scroll = self.preview_scroll.get().min(max_scroll);
                    self.preview_scroll.set(scroll);
                    self.preview_max_scroll.set(max_scroll);
                    self.preview_page.set(visible);
                    total = lines.len();
                    if !lines.is_empty() {
                        let end = (scroll + visible).min(lines.len()) - 1;
                        range = Some((scroll, end));
                    }
                    view.interact.add(
                        crate::ui::interact::Region::scrollable(
                            areas.body,
                            crate::ui::interact::Target::LayerBody { layer: self.id },
                        )
                        .accepts(crate::ui::interact::Accepts::SCROLL),
                    );
                    draw_lines(areas.body, &lines[scroll..], buf);
                } else {
                    total = 0;
                    self.preview_scroll.set(0);
                    self.preview_max_scroll.set(0);
                }
            }
            Mode::Actions(chosen) => {
                total = self.actions.len();
                let title = rows
                    .get(self.selected)
                    .map(|row| {
                        let own = title_of(row.info, 400);
                        if own.is_empty() {
                            "(no prompt yet)".to_string()
                        } else {
                            own
                        }
                    })
                    .unwrap_or_default();
                let mut menu: Vec<PickRow> = vec![
                    PickRow::heading(Line::from(Span::styled(
                        truncate(&title, body_width.saturating_sub(2)).into_owned(),
                        theme.bold(Token::Text),
                    ))),
                    PickRow::heading(Line::default()),
                ];
                menu.extend(self.actions.iter().enumerate().map(|(index, label)| {
                    let mut row = PickRow::item(
                        index,
                        vec![Line::from(Span::styled(
                            plain(label),
                            theme.style(Token::Text),
                        ))],
                    );
                    row.accent = vec![(0, false)];
                    row
                }));
                let spec = RowsSpec::new(&menu, *chosen, self.id);
                range = draw_rows(ctx, areas.body, &spec, &self.actions_window, buf, view);
            }
            Mode::Rename { input, .. } => {
                total = 0;
                draw_lines(
                    areas.body,
                    &[Line::from(Span::styled(
                        " Rename Session",
                        theme.bold(Token::Text),
                    ))],
                    buf,
                );
                view.cursor = None;
                if areas.body.height >= 3 && areas.body.width > 1 {
                    let input_rect = Rect {
                        x: areas.body.x + 1,
                        y: areas.body.y + 2,
                        width: areas.body.width.saturating_sub(1),
                        height: 1,
                    };
                    let hardware =
                        ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
                    let pos =
                        input
                            .borrow_mut()
                            .render(theme, buf, input_rect, ctx.focused, !hardware);
                    if ctx.focused {
                        view.cursor = pos.map(|position| crate::ui::CursorRequest { position });
                    }
                }
            }
            Mode::List | Mode::Confirm(_) | Mode::Deleting(_) | Mode::Renaming(_) => {
                total = rows.len();
                let recover = (!self.query.is_empty()).then_some("esc clears");
                if let Err(error) = &rows_result {
                    draw_lines(
                        areas.body,
                        &[empty_line(
                            ctx,
                            &format!("Invalid search: {error}"),
                            recover,
                        )],
                        buf,
                    );
                } else if self.awaiting && rows.is_empty() {
                    draw_lines(
                        areas.body,
                        &[crate::ui::design::loading_line(
                            ctx,
                            2,
                            &format!("Loading{}", crate::theme::glyphs::set().ellipsis),
                        )],
                        buf,
                    );
                } else if rows.is_empty() {
                    let (text, recover) = self.empty_text(ctx.store);
                    draw_lines(
                        areas.body,
                        &[empty_line(ctx, &text, recover.as_deref())],
                        buf,
                    );
                } else {
                    // Rows are built only when they are in view; a group label is a heading above its row.
                    let mut pick_rows: Vec<PickRow> = Vec::with_capacity(rows.len() * 2);
                    let mut row_of: Vec<usize> = Vec::with_capacity(rows.len() * 2);
                    for (index, row) in rows.iter().enumerate() {
                        if let Some(group) = &row.group {
                            pick_rows.push(PickRow::heading(Line::from(Span::styled(
                                truncate(group, body_width.saturating_sub(1).max(1)).into_owned(),
                                theme.bold(Token::Muted),
                            ))));
                            row_of.push(index);
                        }
                        pick_rows.push(PickRow::lazy(index, 2));
                        row_of.push(index);
                    }
                    let selected = self.selected;
                    let build = |at: usize| {
                        let index = row_of.get(at).copied().unwrap_or(0);
                        rows.get(index).map_or_else(Vec::new, |row| {
                            self.row_lines(ctx, row, index == selected, body_width)
                        })
                    };
                    let spec = RowsSpec {
                        fill: true,
                        build: Some(&build),
                        ..RowsSpec::new(&pick_rows, self.selected, self.id)
                    };
                    range = draw_rows(ctx, areas.body, &spec, &self.window, buf, view);
                }
            }
        }
        let hint_width = usize::from(areas.hint.width);
        let line = match &self.mode {
            Mode::Rename { .. } => hint_line(
                ctx,
                &[
                    hint(key_text(ctx.store, cmd::SELECT_CONFIRM), "save", 1),
                    hint(key_text(ctx.store, cmd::SELECT_CANCEL), "cancel", 0),
                ],
                hint_width,
                None,
            ),
            Mode::Confirm(paths) => {
                let what = if paths.len() == 1 {
                    "session".to_string()
                } else {
                    format!("{} sessions", paths.len())
                };
                Line::from(Span::styled(
                    format!(
                        "Delete {what}? {} confirm{}{} cancel",
                        key_text(ctx.store, cmd::SELECT_CONFIRM),
                        crate::theme::glyphs::set().sep,
                        key_text(ctx.store, cmd::SELECT_CANCEL)
                    ),
                    theme.style(Token::Error),
                ))
            }
            _ if self.status.is_some() => {
                let status = self.status.clone().unwrap_or(Status::info(""));
                Line::from(Span::styled(
                    status.text,
                    theme.style(if status.error {
                        Token::Error
                    } else {
                        Token::Accent
                    }),
                ))
            }
            Mode::Actions(_) => hint_line(
                ctx,
                &[
                    hint(key_text(ctx.store, cmd::SELECT_CONFIRM), "run", 1),
                    hint(key_text(ctx.store, cmd::SELECT_CANCEL), "back", 0),
                ],
                hint_width,
                None,
            ),
            _ => hint_line(
                ctx,
                &self.hint_bar(ctx.store),
                hint_width,
                position(range, total).as_deref(),
            ),
        };
        draw_lines(areas.hint, &[truncate_line(&line, hint_width)], buf);
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<std::time::Duration> {
        let busy = self.awaiting || matches!(self.mode, Mode::Deleting(_) | Mode::Renaming(_));
        busy.then(|| crate::ui::design::brand_loader_frame_in(ctx, glyphs::Family::Braille))
            .flatten()
    }
}

impl SessionLayer {
    /// What the list says when nothing is shown (`emptyFor`), with the one key that recovers.
    fn empty_text(&self, store: &Store) -> (String, Option<String>) {
        let what = if self.named_only {
            "named sessions"
        } else {
            "sessions"
        };
        if !self.query.trim().is_empty() {
            return (
                format!("No {what} match \"{}\"", self.query.trim()),
                Some("esc clears".to_string()),
            );
        }
        let recover = |command: &str, verb: &str| {
            let key = key_text(store, command);
            (!key.is_empty()).then(|| format!("{key} {verb}"))
        };
        match (self.named_only, self.scope_all) {
            (true, true) => (
                "No named sessions".to_string(),
                recover(cmd::SESSION_TOGGLE_NAMED_FILTER, "shows all"),
            ),
            (true, false) => (
                "No named sessions in this folder".to_string(),
                recover(cmd::SESSION_TOGGLE_NAMED_FILTER, "shows all"),
            ),
            (false, true) => ("No sessions found".to_string(), None),
            (false, false) => (
                "No sessions in this folder".to_string(),
                recover(cmd::TAB, "views all folders"),
            ),
        }
    }
}
