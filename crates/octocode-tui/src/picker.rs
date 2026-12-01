use ignore::WalkBuilder;
use nucleo_matcher::{
    Config, Matcher, Utf32Str,
    pattern::{CaseMatching, Normalization, Pattern},
};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PickerKind {
    File,
    Command,
}

#[derive(Debug, Clone)]
pub struct PickerItem {
    pub label: String,
    pub detail: String,
    pub insert: String,
}

#[derive(Debug, Clone)]
pub struct PickerState {
    pub kind: PickerKind,
    pub trigger_byte: usize,
    pub query: String,
    pub items: Vec<PickerItem>,
    pub selected: usize,
}

const SLASH_COMMANDS: &[(&str, &str)] = &[
    ("/help", "Show keyboard shortcuts"),
    ("/model", "Open model selector modal"),
    ("/clear", "Clear local transcript view"),
    ("/compact", "Compact conversation context"),
    ("/search", "Search transcript (Ctrl+F)"),
    ("/tools", "Toggle tool output expansion (Ctrl+O)"),
    ("/copy", "Copy last assistant reply (Ctrl+Y)"),
    ("/quit", "Exit Octocode TUI"),
];

pub fn index_workspace_files(root: &Path, limit: usize) -> Vec<String> {
    let mut files = Vec::new();
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .max_depth(Some(8))
        .build();

    for entry in walker.flatten() {
        if entry.file_type().is_some_and(|ft| ft.is_file())
            && let Ok(rel) = entry.path().strip_prefix(root)
            && let Some(s) = rel.to_str()
            && !s.starts_with(".git/")
        {
            files.push(s.to_string());
            if files.len() >= limit {
                break;
            }
        }
    }
    files.sort();
    files
}

pub fn fuzzy_match_files(files: &[String], query: &str, max_results: usize) -> Vec<PickerItem> {
    if query.is_empty() {
        return files
            .iter()
            .take(max_results)
            .map(|p| PickerItem {
                label: p.clone(),
                detail: String::new(),
                insert: format!("@{p} "),
            })
            .collect();
    }

    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
    let mut buf = Vec::new();
    let mut scored: Vec<(u32, &String)> = files
        .iter()
        .filter_map(|path| {
            let hay = Utf32Str::new(path, &mut buf);
            pattern.score(hay, &mut matcher).map(|score| (score, path))
        })
        .collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1)));
    scored
        .into_iter()
        .take(max_results)
        .map(|(_, path)| PickerItem {
            label: path.clone(),
            detail: String::new(),
            insert: format!("@{path} "),
        })
        .collect()
}

pub fn match_slash_commands(query: &str) -> Vec<PickerItem> {
    let q = query.to_lowercase();
    SLASH_COMMANDS
        .iter()
        .filter(|(cmd, _)| q.is_empty() || cmd.contains(&q))
        .map(|(cmd, desc)| PickerItem {
            label: (*cmd).to_string(),
            detail: (*desc).to_string(),
            insert: (*cmd).to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_ranks_matching_files() {
        let files = vec![
            "crates/octocode-tui/src/main.rs".to_string(),
            "crates/octocode-tui/src/picker.rs".to_string(),
            "README.md".to_string(),
        ];
        let hits = fuzzy_match_files(&files, "pick", 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].label, "crates/octocode-tui/src/picker.rs");
    }

    #[test]
    fn filters_slash_commands() {
        let hits = match_slash_commands("comp");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].label, "/compact");
    }
}
