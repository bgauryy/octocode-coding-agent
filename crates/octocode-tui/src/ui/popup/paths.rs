//! Path and argument helpers that build list rows.

use super::*;

/// The query's characters appear in order (the cheap test before the aligned match).
pub(super) fn contains_subsequence(path: &str, wanted: &[char], case_sensitive: bool) -> bool {
    let mut next = 0usize;
    for ch in path.chars() {
        let Some(&want) = wanted.get(next) else {
            return true;
        };
        let have = if case_sensitive {
            ch
        } else {
            ch.to_lowercase().next().unwrap_or(ch)
        };
        if have == want {
            next += 1;
        }
    }
    next >= wanted.len()
}

pub(super) fn home_dir(store: &Store) -> &str {
    store.session.meta.home.as_deref().unwrap_or("")
}

/// `at` clamped to the text and moved back to a character boundary.
pub(super) fn char_floor(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The editor text and its cursor (a character boundary).
pub(super) fn text_and_cursor(store: &Store) -> (&str, usize) {
    let text = store.editor.text();
    (text, char_floor(text, store.editor.buffer.cursor()))
}

pub(super) fn cwd_path(store: &Store) -> PathBuf {
    match store.session.cwd() {
        "" => PathBuf::from("."),
        cwd => PathBuf::from(cwd),
    }
}

pub(super) struct Scoped {
    pub(super) base_dir: PathBuf,
    pub(super) query: String,
    pub(super) display_base: String,
    /// The directory relative to the working directory when it is inside it (`""` for the directory itself).
    pub(super) inside: Option<String>,
}

/// `src/x`, `../x`, `~/x`, `/abs/x`: the directory part and the fuzzy rest (`resolveScopedFuzzyQuery`). `~/` needs
/// the host's home directory (`host.meta.home`); without one it is no scope.
pub(super) fn resolve_scoped(cwd: &Path, home: &str, raw: &str) -> Option<Scoped> {
    let normalized = files::to_display_path(raw);
    let slash = normalized.rfind('/')?;
    let display_base = normalized[..=slash].to_string();
    let query = normalized[slash + 1..].to_string();
    let base_dir = if let Some(rest) = display_base.strip_prefix("~/") {
        if home.is_empty() {
            return None;
        }
        Path::new(home).join(rest)
    } else if display_base.starts_with('/') {
        PathBuf::from(&display_base)
    } else {
        cwd.join(&display_base)
    };
    if files::is_directory(&base_dir) != Some(true) {
        return None;
    }
    let inside = lexical_relative(cwd, &base_dir);
    Some(Scoped {
        base_dir,
        query,
        display_base,
        inside,
    })
}

/// `target` below `base` (lexically, `.` and `..` resolved): the relative path, or `None` outside it.
fn lexical_relative(base: &Path, target: &Path) -> Option<String> {
    fn parts(path: &Path) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for part in path.to_string_lossy().split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    out.pop();
                }
                other => out.push(other.to_string()),
            }
        }
        out
    }
    let base = parts(base);
    let target = parts(target);
    target
        .strip_prefix(base.as_slice())
        .map(|rest| rest.join("/"))
}

pub(super) fn group_thousands(count: usize) -> String {
    let digits = count.to_string();
    let mut out = String::new();
    for (at, ch) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(' ');
        }
        out.push(ch);
    }
    out
}

pub(super) fn no_files_text(prefix: &str) -> String {
    let query = prefix[1..].strip_prefix('"').unwrap_or(&prefix[1..]);
    if query.is_empty() {
        "No files found".to_string()
    } else {
        format!("No files match \"{query}\"")
    }
}

pub(super) fn command_item(row: &MenuCommand) -> PopupItem {
    PopupItem {
        value: row.name.clone(),
        label: row.label.clone(),
        description: row.detail.clone(),
        kind: ItemKind::Command,
        matches: Vec::new(),
    }
}

/// Argument rows: values starting with the text; with none, a fuzzy match. `/help` lists the commands themselves.
pub(super) fn argument_items(
    store: &Store,
    command_name: &str,
    entry: Option<&CommandEntry>,
    text: &str,
) -> Vec<PopupItem> {
    let sep = crate::theme::glyphs::set().sep;
    let plain = |value: &str, description: &str| PopupItem {
        value: value.to_string(),
        label: clean_line(value),
        description: clean_line(description).trim().to_string(),
        kind: ItemKind::Plain,
        matches: Vec::new(),
    };
    if command_name == "model" && !store.session.models.is_empty() {
        const MODEL_FLAGS: &[(&str, &str)] = &[
            ("--set-default", "save model as startup default"),
            ("--local", "save only for this workspace"),
        ];
        // Split completed whitespace-delimited tokens from the active token being typed.
        let (head_prefix, active) = match text.rfind(char::is_whitespace) {
            Some(ws) => {
                let ws_end = ws + text[ws..].chars().next().map_or(1, char::len_utf8);
                (&text[..ws_end], &text[ws_end..])
            }
            None => ("", text),
        };
        let prior_tokens: Vec<&str> = head_prefix.split_whitespace().collect();
        let has_model_token = prior_tokens.iter().any(|tok| !tok.starts_with('-'));
        // After a model is already chosen (`head_prefix` has a non-flag token), only offer remaining
        // `--...` flags once the user starts typing `-`; a plain trailing space closes cleanly so Enter runs.
        if has_model_token {
            if !active.starts_with('-') {
                return Vec::new();
            }
            let lower_flag = active.to_lowercase();
            return MODEL_FLAGS
                .iter()
                .filter(|(flag, _)| {
                    !prior_tokens.contains(flag) && flag.starts_with(lower_flag.as_str())
                })
                .map(|(flag, desc)| plain(&format!("{head_prefix}{flag}"), desc))
                .collect();
        }
        // If typing a flag (`--set` / `--l`) before choosing a model, list only matching flags without
        // polluting with unrelated models.
        if active.starts_with('-') {
            let lower_flag = active.to_lowercase();
            return MODEL_FLAGS
                .iter()
                .filter(|(flag, _)| {
                    !prior_tokens.contains(flag) && flag.starts_with(lower_flag.as_str())
                })
                .map(|(flag, desc)| plain(&format!("{head_prefix}{flag} "), desc))
                .collect();
        }
        let lower = active.to_lowercase();
        let current = store
            .session
            .model
            .as_ref()
            .map(|m| (m.provider.as_str(), m.id.as_str()));
        let mut ranked: Vec<(usize, i32, PopupItem)> = Vec::new();
        for (idx, model) in store.session.models.iter().enumerate() {
            let full = format!("{}/{}", model.provider, model.id);
            let matched = lower.is_empty()
                || full.to_lowercase().contains(&lower)
                || model.id.to_lowercase().contains(&lower)
                || model.name.to_lowercase().contains(&lower)
                || model.provider.to_lowercase().contains(&lower);
            if !matched {
                continue;
            }
            let is_cur = current == Some((model.provider.as_str(), model.id.as_str()));
            let is_def = model
                .badges
                .contains(&crate::protocol::ModelBadge::StartupDefault);
            let mut tags: Vec<&str> = Vec::new();
            if is_cur {
                tags.push("active");
            }
            if is_def {
                tags.push("default");
            }
            let mut desc = if !model.name.is_empty() && !model.name.eq_ignore_ascii_case(&model.id)
            {
                model.name.clone()
            } else {
                model.provider.clone()
            };
            if !tags.is_empty() {
                desc.push_str(sep);
                desc.push_str(&tags.join(sep));
            }
            let score = if !lower.is_empty() && full.to_lowercase().starts_with(&lower) {
                0
            } else if !lower.is_empty() && model.id.to_lowercase().starts_with(&lower) {
                1
            } else if is_cur {
                2
            } else if is_def {
                3
            } else {
                4
            };
            let value = format!("{head_prefix}{full}");
            let mut row = plain(&value, &desc);
            row.label = clean_line(&full);
            ranked.push((idx, score, row));
        }
        let mut extra_from_entry: Vec<&str> = Vec::new();
        if let Some(entry) = entry {
            for val in &entry.argument_values {
                if !store
                    .session
                    .models
                    .iter()
                    .any(|m| format!("{}/{}", m.provider, m.id) == *val)
                {
                    extra_from_entry.push(val.as_str());
                }
            }
        }
        ranked.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        let mut items: Vec<PopupItem> = ranked.into_iter().map(|(_, _, item)| item).collect();
        for extra in extra_from_entry {
            if lower.is_empty() || extra.to_lowercase().contains(&lower) {
                let mut row = plain(&format!("{head_prefix}{extra}"), "");
                row.label = clean_line(extra);
                items.push(row);
            }
        }
        return items;
    }
    if command_name == "help" && entry.is_none_or(|entry| entry.argument_values.is_empty()) {
        let menu = menu_commands(store);
        let names: Vec<&str> = menu.iter().map(|row| row.name.as_str()).collect();
        return fuzzy::fuzzy_filter(&names, text)
            .into_iter()
            .map(|index| {
                let desc = store
                    .session
                    .commands
                    .get(menu[index].index)
                    .map(|command| command.description.as_str())
                    .unwrap_or_else(|| menu[index].detail.as_str());
                plain(&menu[index].name, desc)
            })
            .collect();
    }
    let Some(entry) = entry else {
        return Vec::new();
    };
    if entry.argument_values.is_empty() {
        return Vec::new();
    }
    let has_ws = text.chars().any(char::is_whitespace);
    let candidates: Vec<&String> = entry
        .argument_values
        .iter()
        .filter(|value| !has_ws || value.chars().any(char::is_whitespace))
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let lower_text = text.to_lowercase();
    let mut exact_prefix: Vec<&String> = Vec::new();
    let mut folded_prefix: Vec<&String> = Vec::new();
    for value in &candidates {
        if value.starts_with(text) {
            exact_prefix.push(value);
        } else if value.to_lowercase().starts_with(&lower_text) {
            folded_prefix.push(value);
        }
    }
    if !exact_prefix.is_empty() || !folded_prefix.is_empty() {
        return exact_prefix
            .into_iter()
            .chain(folded_prefix)
            .map(|value| plain(value, ""))
            .collect();
    }
    let candidate_strs: Vec<&str> = candidates.iter().map(|value| value.as_str()).collect();
    fuzzy::fuzzy_filter(&candidate_strs, text)
        .into_iter()
        .map(|index| plain(candidates[index], ""))
        .collect()
}

/// The first row whose value is the prefix, else the first whose value starts with it.
pub(super) fn best_match(items: &[PopupItem], prefix: &str) -> Option<usize> {
    if prefix.is_empty() {
        return None;
    }
    if let Some(exact) = items.iter().position(|item| item.value == prefix) {
        return Some(exact);
    }
    items.iter().position(|item| item.value.starts_with(prefix))
}

/// True while the cursor is on the dismissed `@` token, after its `@` and before it ends.
pub(super) fn inside_token(text: &str, start: usize, cursor: usize) -> bool {
    if cursor <= start || !text.is_char_boundary(start) || !text[start..].starts_with('@') {
        return false;
    }
    let segment = &text[start..cursor];
    let ended = match segment.strip_prefix("@\"") {
        Some(rest) => rest.contains('"'),
        None => segment[1..].chars().any(is_delimiter),
    };
    !ended
}
