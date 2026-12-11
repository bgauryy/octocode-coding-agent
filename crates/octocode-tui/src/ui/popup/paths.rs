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
        label: clean_line(&row.name),
        description: row.detail.clone(),
        kind: ItemKind::Command,
        matches: Vec::new(),
    }
}

/// Argument rows: values starting with the text; with none, a fuzzy match. `/help` lists the commands themselves.
pub(super) fn argument_items(store: &Store, entry: &CommandEntry, text: &str) -> Vec<PopupItem> {
    let plain = |value: &str, description: &str| PopupItem {
        value: value.to_string(),
        label: clean_line(value),
        description: clean_line(description).trim().to_string(),
        kind: ItemKind::Plain,
        matches: Vec::new(),
    };
    if entry.argument_values.is_empty() {
        if entry.name != "help" {
            return Vec::new();
        }
        let menu = menu_commands(store);
        let names: Vec<&str> = menu.iter().map(|row| row.name.as_str()).collect();
        return fuzzy::fuzzy_filter(&names, text)
            .into_iter()
            .map(|index| {
                let command = &store
                    .session
                    .commands
                    .iter()
                    .find(|c| c.name == menu[index].name);
                plain(
                    &menu[index].name,
                    command.map_or("", |command| command.description.as_str()),
                )
            })
            .collect();
    }
    let starting: Vec<&String> = entry
        .argument_values
        .iter()
        .filter(|value| value.starts_with(text))
        .collect();
    if !starting.is_empty() {
        return starting.into_iter().map(|value| plain(value, "")).collect();
    }
    fuzzy::fuzzy_filter(&entry.argument_values, text)
        .into_iter()
        .map(|index| plain(&entry.argument_values[index], ""))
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
        None => segment.chars().any(char::is_whitespace),
    };
    !ended
}
