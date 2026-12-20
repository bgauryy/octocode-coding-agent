//! Keys and pointer events of the list, the preview, the rename field and the menus.

use super::*;

impl SessionLayer {
    fn resume_selected(&mut self, store: &Store) -> KeyOutcome {
        match self.path_at(store, self.selected) {
            Some(path) => KeyOutcome::action(self.answer(path, None)),
            None => KeyOutcome::consumed(),
        }
    }

    /// Opens the delete question for the marked rows, or for the selected one when none is marked (`DeleteFlow.ask`).
    fn start_delete(&mut self, store: &Store) -> KeyOutcome {
        if !self.marks.is_empty() {
            let mut paths: Vec<String> = self.marks.iter().cloned().collect();
            paths.sort();
            self.mode = Mode::Confirm(paths);
            return KeyOutcome::consumed();
        }
        let refusal = self.rows(store, 80, 0.0).ok().and_then(|rows| {
            rows.get(self.selected)
                .map(|row| Self::refusal(store, row).ok_or_else(|| row.info.path.clone()))
        });
        match refusal {
            Some(Ok(reason)) => self.status = Some(Status::error(reason)),
            Some(Err(path)) => self.mode = Mode::Confirm(vec![path]),
            None => {}
        }
        KeyOutcome::consumed()
    }

    /// Marks or unmarks the selected row and moves down, so repeating the key marks a run of rows
    /// (`DeleteFlow.toggleMark`); a row that cannot be deleted is not marked.
    fn toggle_mark(&mut self, store: &Store) {
        let Ok(rows) = self.rows(store, 80, 0.0) else {
            return;
        };
        let Some(row) = rows.get(self.selected) else {
            return;
        };
        let path = row.info.path.clone();
        if !self.marks.contains(&path) {
            if let Some(reason) = Self::refusal(store, row) {
                self.status = Some(Status::error(reason));
                return;
            }
            self.marks.insert(path);
        } else {
            self.marks.remove(&path);
        }
        self.selected = (self.selected + 1).min(rows.len().saturating_sub(1));
    }

    /// Edits the search box; a new search goes to the host too, which alone can match the sessions' messages.
    pub(super) fn edit_query(
        &mut self,
        store: &Store,
        edit: impl FnOnce(&mut String) -> bool,
    ) -> KeyOutcome {
        let mut query = self.query.clone();
        if !edit(&mut query) || query == self.query {
            return KeyOutcome::consumed();
        }
        self.keeping_selection(store, move |layer| layer.query = query);
        match self.search() {
            Some(action) => KeyOutcome::action(action),
            None => KeyOutcome::consumed(),
        }
    }

    pub(super) fn scope(&self) -> String {
        if self.scope_all { "all" } else { "current" }.to_string()
    }

    /// `sessions.list{picker, scope, query}` for the box's search; none for an empty box or a search that does not
    /// parse (its error shows instead).
    pub(super) fn search(&mut self) -> Option<Action> {
        if self.query.trim().is_empty() || parse_query(&self.query).is_err() {
            self.search_sent = None;
            return None;
        }
        self.search_sent = Some(self.query.clone());
        Some(Action::Send(Outgoing::SessionsSearch {
            picker: self.request_id.clone(),
            scope: self.scope(),
            query: self.query.clone(),
        }))
    }

    /// Remembers the highlighted session, so a reload or removal can find it again.
    pub(super) fn remember(&mut self, store: &Store) {
        if let Some(path) = self.path_at(store, self.selected) {
            self.selected_path = Some(path);
        }
    }

    fn key_in_list(&mut self, key: &KeyEvent, store: &Store, count: usize) -> KeyOutcome {
        let keys = &store.keymap;
        let empty_query = self.query.is_empty();
        if keys.is(cmd::TAB, key) {
            self.scope_all = !self.scope_all;
            self.awaiting = true;
            self.list_failed = false;
            self.seen_rev = store.overlay.data.sessions_rev;
            // With a search in the box, the other scope's rows come with their transcript matches.
            let list = self.search().unwrap_or_else(|| {
                Action::Send(Outgoing::SessionsListPicker {
                    picker: self.request_id.clone(),
                    scope: self.scope(),
                })
            });
            return KeyOutcome::action(list);
        }
        if keys.is(cmd::SESSION_TOGGLE_SORT, key) {
            self.keeping_selection(store, |layer| layer.sort = layer.sort.next());
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_TOGGLE_NAMED_FILTER, key) {
            self.keeping_selection(store, |layer| layer.named_only = !layer.named_only);
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_TOGGLE_PATH, key) {
            self.show_path = !self.show_path;
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_DELETE, key) {
            return self.start_delete(store);
        }
        if keys.is(cmd::SESSION_MARK, key) {
            self.toggle_mark(store);
            self.touched = true;
            return KeyOutcome::consumed();
        }
        if keys.is(cmd::SESSION_ACTIONS, key) {
            if !self.actions.is_empty() && count > 0 {
                self.mode = Mode::Actions(0);
            }
            return KeyOutcome::consumed();
        }
        // Ctrl+R names the highlighted session; not while the list loads (`onRenameSession`).
        if keys.is(cmd::SESSION_RENAME, key) {
            if !self.awaiting
                && let Ok(rows) = self.rows(store, 80, 0.0)
                && let Some(row) = rows.get(self.selected)
                && !row.info.path.is_empty()
            {
                let name = row.info.name.as_deref().map(plain).unwrap_or_default();
                let capped = cap_utf16(&name, MAX_NAME);
                self.mode = Mode::Rename {
                    path: row.info.path.clone(),
                    input: Box::new(std::cell::RefCell::new(
                        crate::ui::editor::line::LineInput::new("").with_value(&capped),
                    )),
                };
            }
            return KeyOutcome::consumed();
        }
        // Ctrl+Backspace deletes only with an empty query; with a query it erases the last word (`dropLastWord`).
        if keys.is(cmd::SESSION_DELETE_NONINVASIVE, key) {
            if empty_query {
                return self.start_delete(store);
            }
            return self.edit_query(store, |query| {
                let kept = query.trim_end().len();
                let cut = query[..kept]
                    .char_indices()
                    .rev()
                    .find(|(_, ch)| ch.is_whitespace())
                    .map_or(0, |(at, ch)| at + ch.len_utf8());
                query.truncate(cut);
                true
            });
        }
        // Space shows the preview; once a query is typed it is part of the query (`"exact phrase"`).
        if key.code == KeyCode::Char(' ')
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            && empty_query
        {
            if count > 0 {
                self.preview_scroll.set(0);
                self.mode = Mode::Preview;
            }
            return KeyOutcome::consumed();
        }
        // The cancel key drops the marks, then clears the query, then cancels.
        if is_cancel(store, key) {
            if !self.marks.is_empty() {
                self.marks.clear();
                return KeyOutcome::consumed();
            }
            if !self.query.is_empty() {
                return self.edit_query(store, |query| {
                    query.clear();
                    true
                });
            }
            return KeyOutcome::action(self.close());
        }
        match nav(
            store,
            key,
            &mut self.selected,
            count,
            self.window.page.get(),
        ) {
            Nav::Confirm => return self.resume_selected(store),
            Nav::Cancel => return KeyOutcome::action(self.close()),
            Nav::Moved => {
                self.touched = true;
                return KeyOutcome::consumed();
            }
            Nav::Other => {}
        }
        self.edit_query(store, |query| type_in(query, key))
    }
}

impl SessionLayer {
    pub(super) fn key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        let cancel = is_cancel(store, key);
        let confirm =
            store.keymap.command(crate::keymap::KeyContext::List, key) == Some(cmd::SELECT_CONFIRM);
        if !matches!(self.mode, Mode::Deleting(_) | Mode::Renaming(_)) {
            self.status = None;
        }
        let count = self.count(store);
        self.selected = self.selected.min(count.saturating_sub(1));
        match self.mode.clone() {
            // Any key but Enter and the cancel key is ignored while asking.
            Mode::Confirm(paths) => {
                if confirm {
                    // A confirmed delete also clears the marks (`DeleteFlow.answer`).
                    self.marks.clear();
                    self.mode = Mode::Deleting(paths.len());
                    let set = crate::theme::glyphs::set();
                    self.status = Some(Status::info(format!(
                        "{}{}{}{} close (continues)",
                        if paths.len() == 1 {
                            "Deleting session".to_string()
                        } else {
                            format!("Deleting {} sessions", paths.len())
                        },
                        set.ellipsis,
                        set.sep,
                        key_text(store, cmd::SELECT_CANCEL)
                    )));
                    return KeyOutcome::action(Action::Send(Outgoing::SessionsRemove {
                        picker: self.request_id.clone(),
                        paths,
                    }));
                }
                if cancel {
                    self.mode = Mode::List;
                }
                KeyOutcome::consumed()
            }
            Mode::Deleting(_) | Mode::Renaming(_) => {
                if cancel {
                    return KeyOutcome::action(self.close());
                }
                KeyOutcome::consumed()
            }
            Mode::Rename { path, input } => {
                let event = input.borrow_mut().handle_key(key, &store.keymap);
                match event {
                    crate::ui::editor::line::LineEvent::Cancel => {
                        self.mode = Mode::List;
                    }
                    crate::ui::editor::line::LineEvent::Submit => {
                        // An empty name is not sent; the field stays open (`confirmRename`).
                        let name = input.borrow().value().trim().to_string();
                        if !name.is_empty() {
                            self.mode = Mode::Renaming(store.overlay.data.sessions_rev);
                            let set = crate::theme::glyphs::set();
                            self.status = Some(Status::info(format!(
                                "Renaming session{}{}{} close (continues)",
                                set.ellipsis,
                                set.sep,
                                key_text(store, cmd::SELECT_CANCEL)
                            )));
                            return KeyOutcome::action(Action::Send(Outgoing::SessionsRename {
                                picker: self.request_id.clone(),
                                path,
                                name,
                            }));
                        }
                        self.mode = Mode::Rename { path, input };
                    }
                    crate::ui::editor::line::LineEvent::Changed => {
                        {
                            let mut guard = input.borrow_mut();
                            if guard.value().encode_utf16().count() > MAX_NAME {
                                let capped = cap_utf16(guard.value(), MAX_NAME);
                                guard.set_value(&capped);
                            }
                        }
                        self.mode = Mode::Rename { path, input };
                    }
                    crate::ui::editor::line::LineEvent::Ignored => {
                        self.mode = Mode::Rename { path, input };
                    }
                }
                KeyOutcome::consumed()
            }
            Mode::Preview => {
                if cancel || key.code == KeyCode::Char(' ') {
                    self.mode = Mode::List;
                } else if confirm {
                    return self.resume_selected(store);
                } else {
                    let max = self.preview_max_scroll.get();
                    let page = self.preview_page.get().max(1);
                    let cur = self.preview_scroll.get();
                    let next = match store.keymap.command(crate::keymap::KeyContext::List, key) {
                        Some(cmd::SELECT_UP) => Some(cur.saturating_sub(1)),
                        Some(cmd::SELECT_DOWN) => Some((cur + 1).min(max)),
                        Some(cmd::SELECT_PAGE_UP) => Some(cur.saturating_sub(page)),
                        Some(cmd::SELECT_PAGE_DOWN) => Some((cur + page).min(max)),
                        Some(cmd::SELECT_HOME) => Some(0),
                        Some(cmd::SELECT_END) => Some(max),
                        _ => match key.code {
                            KeyCode::Char('k') => Some(cur.saturating_sub(1)),
                            KeyCode::Char('j') => Some((cur + 1).min(max)),
                            _ => None,
                        },
                    };
                    if let Some(next) = next {
                        self.preview_scroll.set(next);
                    }
                }
                KeyOutcome::consumed()
            }
            Mode::Actions(mut chosen) => {
                if cancel {
                    self.mode = Mode::List;
                    return KeyOutcome::consumed();
                }
                let count = self.actions.len();
                match nav(store, key, &mut chosen, count, 8) {
                    Nav::Moved => self.mode = Mode::Actions(chosen),
                    Nav::Confirm => {
                        let label = self.actions.get(chosen).cloned();
                        if let (Some(label), Some(path)) =
                            (label, self.path_at(store, self.selected))
                        {
                            return KeyOutcome::action(self.answer(path, Some(label)));
                        }
                    }
                    Nav::Cancel | Nav::Other => {}
                }
                KeyOutcome::consumed()
            }
            Mode::List => self.key_in_list(key, store, count),
        }
    }

    pub(super) fn pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        match self.mode.clone() {
            // A press selects, a click on the selected session resumes it.
            Mode::List => {
                let count = self.count(store);
                if let Some((index, _)) = row_click(event, self.id) {
                    if index >= count {
                        return KeyOutcome::consumed();
                    }
                    let was_selected = index == self.selected;
                    self.selected = index;
                    self.touched = true;
                    if was_selected {
                        return self.resume_selected(store);
                    }
                    return KeyOutcome::consumed();
                }
                if wheel(event, &mut self.selected, count) {
                    self.touched = true;
                }
                KeyOutcome::consumed()
            }
            // The actions menu takes no mouse in Node: a click only highlights, the keyboard runs an action.
            Mode::Actions(mut chosen) => {
                let count = self.actions.len();
                if let Some((index, _)) = row_click(event, self.id) {
                    if index < count {
                        self.mode = Mode::Actions(index);
                    }
                } else if wheel(event, &mut chosen, count) {
                    self.mode = Mode::Actions(chosen);
                }
                KeyOutcome::consumed()
            }
            Mode::Preview => {
                if let PointerEvent::Scroll { dy, .. } = event
                    && *dy != 0
                {
                    let max = self.preview_max_scroll.get();
                    let cur = self.preview_scroll.get();
                    let next = if *dy > 0 {
                        (cur + 1).min(max)
                    } else {
                        cur.saturating_sub(1)
                    };
                    self.preview_scroll.set(next);
                }
                KeyOutcome::consumed()
            }
            // The delete question takes no clicks: a click never answers a destructive question.
            _ => KeyOutcome::consumed(),
        }
    }

    /// Follows the store: a list or a removal that landed, or a request that ended without one.
    pub(super) fn follow(&mut self, store: &Store) {
        let data = &store.overlay.data;
        if data.sessions_rev != self.seen_rev {
            // A list landed (another may still be on its way after a second Tab).
            self.seen_rev = data.sessions_rev;
            let before = self.selected_path.clone();
            // A new scope waits for its last listing; a search's answer while typing never blanks the rows.
            let pending = store.requests.has(&Purpose::SessionsList);
            self.awaiting = self.awaiting && pending;
            // The last answer is the last search's; one that lands while a newer search is out answers an older one.
            self.searched = if pending {
                None
            } else {
                self.search_sent.clone()
            };
            self.list_failed = false;
            let paths = self.paths(store);
            self.selected = if self.touched {
                before
                    .and_then(|path| paths.iter().position(|known| *known == path))
                    .unwrap_or_else(|| self.selected.min(paths.len().saturating_sub(1)))
            } else {
                0
            };
            if !self.marks.is_empty() {
                let visible: HashSet<_> = paths.into_iter().collect();
                self.marks.retain(|path| visible.contains(path.as_str()));
            }
        } else if self.awaiting && !store.requests.has(&Purpose::SessionsList) {
            // The request ended without a list: the host answered with an error (shown as a notice).
            self.awaiting = false;
            self.list_failed = true;
            self.status = Some(Status::error("Failed to load sessions"));
        }
        if data.session_removal_rev != self.seen_removal {
            self.seen_removal = data.session_removal_rev;
            self.apply_removal(store);
        } else if matches!(self.mode, Mode::Deleting(_))
            && !store.requests.has(&Purpose::SessionsRemove)
        {
            // The removal ended without an answer: the host refused it (its reason is a notice).
            self.mode = Mode::List;
            self.status = Some(Status::error("Failed to delete"));
        }
        if let Mode::Renaming(sent_rev) = self.mode
            && !store.requests.has(&Purpose::SessionsRename)
        {
            // The renamed row replaced the listed one; an answer without it is a refusal (its reason is a notice).
            self.mode = Mode::List;
            self.status =
                (data.sessions_rev == sent_rev).then(|| Status::error("Failed to rename"));
        }
    }
}
