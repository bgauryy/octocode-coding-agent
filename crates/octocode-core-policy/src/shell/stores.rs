//! The places a shell write may never change and the ones that outlive the session (`permission/file-access.ts`
//! `stateFolderRefusal`, `runsLater` and `changesOnlyWorkspace`; `permission/memory-files.ts` `memoryFileRefusal`). Names
//! compare folded, as a case-insensitive volume opens them; the facts come from the host (where the stores are on this
//! machine), the lists from `fixtures/shell-tables.json`.

use super::tables::TABLES;
use crate::fold_name::fold_name;
use crate::paths::{canonical_path, is_within};
use octocode_core_contracts::gate::ShellModeFacts;
use std::path::Path;

const AGENT_PARENT: &str = ".octocode";
const AGENT_FOLDER: &str = "agent";
const TEMP_FOLDER: &str = "temp";
const TMP_FOLDER: &str = "tmp";

/// Octocode's private state directly under `.octocode/agent/` (`agentStateEntry`), folded name given.
fn agent_state_entry(name: &str) -> bool {
    TABLES.agent_state_names.contains(name) || name.starts_with(&TABLES.agent_state_prefix)
}

/// Whether `entry`, directly under `.octocode/agent/`, is not data (`loadedFromAgentDir`).
fn loaded_from_agent_dir(entry: &str) -> bool {
    let name = fold_name(entry);
    agent_state_entry(&name) || TABLES.agent_not_data_names.contains(&name)
}

/// Whether `parts` (a folded canonical path, split) runs through a workspace's `.octocode/agent/` state.
fn workspace_state(parts: &[&str]) -> bool {
    parts.iter().enumerate().any(|(at, name)| {
        *name == AGENT_PARENT
            && parts.get(at + 1) == Some(&AGENT_FOLDER)
            && (parts
                .get(at + 2)
                .is_some_and(|entry| agent_state_entry(entry))
                || (parts.get(at + 2) == Some(&TEMP_FOLDER)
                    && parts.get(at + 3) == Some(&"sessions")))
    })
}

/// Whether `folded` is in the `tmp/` or `temp/` (not `temp/sessions/`) scratch of a global agent state folder.
fn global_scratch(folded: &str, scratch: &[String]) -> bool {
    let Some(store) = scratch
        .iter()
        .find(|root| is_within(Path::new(folded), Path::new(root.as_str())))
    else {
        return false;
    };
    let rest = &folded[store.len()..];
    let mut parts = rest.split('/').filter(|part| !part.is_empty());
    let folder = parts.next();
    let next = parts.next();
    folder.is_some_and(|folder| {
        (folder == TMP_FOLDER || folder == TEMP_FOLDER)
            && !(folder == TEMP_FOLDER && next == Some("sessions"))
    })
}

fn folded_all(paths: &[String]) -> Vec<String> {
    paths.iter().map(|path| fold_name(path)).collect()
}

/// The canonical path of `file` when a change to it is refused as a change to Octocode's state or a credential store it
/// reads, in every mode; `None` when it may be changed.
pub(crate) fn state_folder_refusal(facts: &ShellModeFacts, file: &Path) -> Option<String> {
    let real = canonical_path(file);
    let real_text = real.to_string_lossy().into_owned();
    let folded = fold_name(&real_text);
    let parts: Vec<&str> = folded.split('/').collect();
    let scratch = folded_all(&facts.stores.scratch);
    let in_state = workspace_state(&parts);
    if !in_state && global_scratch(&folded, &scratch) {
        return None;
    }
    if !in_state {
        let always = folded_all(&facts.stores.always);
        let within = |stores: &[String]| {
            stores
                .iter()
                .any(|store| is_within(Path::new(&folded), Path::new(store)))
        };
        if !within(&always) {
            if !within(&folded_all(&facts.stores.homes)) {
                return None;
            }
            if facts
                .own_worktree
                .as_deref()
                .is_some_and(|own| is_within(&real, Path::new(own)))
            {
                return None;
            }
        }
    }
    Some(real_text)
}

/// Whether `file` is one of the curated `MEMORY.md` files.
pub(crate) fn memory_file_refusal(facts: &ShellModeFacts, file: &Path) -> bool {
    let name = file
        .file_name()
        .map(|name| fold_name(&name.to_string_lossy()));
    if name.as_deref() != Some("memory.md") {
        return false;
    }
    let real = fold_name(&canonical_path(file).to_string_lossy());
    let memory = &facts.memory;
    let place = Path::new(&memory.workspace_file)
        .strip_prefix(&memory.workspace_root)
        .map_or_else(
            |_| memory.workspace_file.clone(),
            |relative| relative.to_string_lossy().into_owned(),
        );
    let place = fold_name(&place);
    let known = [&memory.global_file, &memory.workspace_file]
        .map(|each| fold_name(&canonical_path(Path::new(each)).to_string_lossy()));
    known.contains(&real) || real.ends_with(&format!("/{place}"))
}

/// Whether `relative` (folded, `/`-separated) is the `.octocode` folder itself or an entry of it that a later session loads.
fn loaded_from_octocode_dir(relative: &str) -> bool {
    if relative == AGENT_PARENT {
        return true;
    }
    let agent_prefix = format!("{AGENT_PARENT}/{AGENT_FOLDER}/");
    if let Some(rest) = relative.strip_prefix(&agent_prefix) {
        return loaded_from_agent_dir(rest.split('/').next().unwrap_or(""));
    }
    let Some(rest) = relative.strip_prefix(&format!("{AGENT_PARENT}/")) else {
        return false;
    };
    let entry = fold_name(rest.split('/').next().unwrap_or(""));
    TABLES
        .loaded_by_later_sessions
        .iter()
        .any(|name| fold_name(name) == entry)
}

/// Whether a change to `file` (canonical, inside `root`) outlives the session.
pub(crate) fn runs_later(file: &Path, root: &Path) -> bool {
    let relative = file.strip_prefix(root).map_or_else(
        |_| file.to_string_lossy().into_owned(),
        |rel| rel.to_string_lossy().into_owned(),
    );
    let relative = fold_name(&relative.replace('\\', "/"));
    let at_root = TABLES.runs_later_at_root.iter().any(|entry| {
        let entry = fold_name(entry);
        relative == entry || relative.starts_with(&format!("{entry}/"))
    });
    if loaded_from_octocode_dir(&relative) || at_root {
        return true;
    }
    let slashed = format!("/{relative}");
    TABLES.runs_later_anywhere.iter().any(|entry| {
        let entry = fold_name(entry);
        slashed.ends_with(&format!("/{entry}")) || slashed.contains(&format!("/{entry}/"))
    })
}

/// Whether a change to `file` (canonical) stays inside the workspace `root`: it lies under it and is not an existing
/// file that other names share (a hard link puts a file from anywhere at a workspace path).
pub(crate) fn changes_only_workspace(file: &Path, root: &Path) -> bool {
    if !is_within(file, root) {
        return false;
    }
    match std::fs::metadata(file) {
        Ok(stat) => stat.is_dir() || links(&stat) <= 1,
        // Only a file that does not exist yet is new; one the check cannot read may be a link to anywhere.
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

#[cfg(unix)]
fn links(stat: &std::fs::Metadata) -> u64 {
    std::os::unix::fs::MetadataExt::nlink(stat)
}

#[cfg(not(unix))]
fn links(_: &std::fs::Metadata) -> u64 {
    1
}
