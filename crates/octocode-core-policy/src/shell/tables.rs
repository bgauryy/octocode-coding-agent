//! The lists the shell classification reads, loaded from `fixtures/shell-tables.json`.
//!
//! TypeScript owns the definitions (`packages/coding-agent/src/octocode/permission/shell/`); its corpus writer test
//! writes the file from them, so a program or option added there reaches this crate without a second edit. Rules that
//! are code in TypeScript (the writing-option tests, sed and awk scanning) are ported in the sibling modules.

use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

type Set = BTreeSet<String>;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Tables {
    pub(crate) readers: Set,
    pub(crate) git_readers: Set,
    pub(crate) wrappers: Set,
    pub(crate) leading_operands: BTreeMap<String, usize>,
    pub(crate) wrapper_option_values: BTreeMap<String, Set>,
    pub(crate) wrapper_flags: BTreeMap<String, Set>,
    pub(crate) all_operands: Set,
    pub(crate) destination_only: Set,
    pub(crate) package_runners: Set,
    pub(crate) git_mutating: Set,
    pub(crate) package_managers: Set,
    pub(crate) package_mutating: Set,
    pub(crate) package_config_writes: BTreeMap<String, Set>,
    pub(crate) opaque_writers: Set,
    pub(crate) shell_programs: Set,
    pub(crate) shells: Set,
    pub(crate) find_actions: Set,
    pub(crate) word_writers: Set,
    pub(crate) writer_programs: Set,
    pub(crate) compressors: Set,
    pub(crate) seven_zip: Set,
    pub(crate) git_option_values: Set,
    pub(crate) sets_variables: Set,
    pub(crate) data_variables: Set,
    pub(crate) shell_variables: Set,
    pub(crate) home_variables: Set,
    pub(crate) home_safe_programs: Set,
    pub(crate) git_harmless_programs: Set,
    pub(crate) git_data_keys: Set,
    pub(crate) git_data_sections: Set,
    pub(crate) git_program_keys: Set,
    pub(crate) git_program_variables: Set,
    pub(crate) git_location_variables: Set,
    pub(crate) git_config_files: Set,
    pub(crate) role_git_globals: Set,
    pub(crate) remote_shells: Set,
    pub(crate) gh_reads: Set,
    pub(crate) git_ref_plumbing: Set,
    pub(crate) format_runners: Set,
    pub(crate) format_script_runs: Set,
    pub(crate) format_read_only_flags: Set,
    pub(crate) format_whole_tree: Set,
    pub(crate) mode_rules: BTreeMap<String, Vec<String>>,
    pub(crate) loop_exempt: Set,
    pub(crate) loop_waiting: String,
    pub(crate) loop_halt_at: usize,
    pub(crate) runs_later_at_root: Vec<String>,
    pub(crate) runs_later_anywhere: Vec<String>,
    pub(crate) loaded_by_later_sessions: Vec<String>,
    pub(crate) agent_state_names: Set,
    pub(crate) agent_state_prefix: String,
    pub(crate) agent_not_data_names: Set,
}

const SOURCE: &str = include_str!("../../fixtures/shell-tables.json");

/// The lists the git-state and plan-mode decisions read. TypeScript owns this file by hand
/// (`packages/coding-agent/src/octocode/permission/gate-lists.json`): the decisions are Rust's now and no TypeScript code
/// evaluates the lists, so there is no generated copy. `include_str!` makes the addon rebuild when the file changes.
const LISTS_SOURCE: &str =
    include_str!("../../../../packages/coding-agent/src/octocode/permission/gate-lists.json");

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct GitStateLists {
    pub(crate) option_args: Set,
    pub(crate) stash_reads: Set,
    pub(crate) tree_changes: Set,
    pub(crate) history_changes: Set,
    pub(crate) branch_create: Set,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct McpManage {
    pub(crate) tool: String,
    pub(crate) reads: Set,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct PlanModeLists {
    pub(crate) reads: Set,
    pub(crate) backlog_reads: BTreeMap<String, Vec<String>>,
    pub(crate) mcp_manage: McpManage,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct GateLists {
    pub(crate) git_state: GitStateLists,
    pub(crate) plan_mode: PlanModeLists,
}

/// The lists; a file that does not parse yields empty lists (`tables_are_loaded` fails first).
pub(crate) static LISTS: LazyLock<GateLists> =
    LazyLock::new(|| serde_json::from_str(LISTS_SOURCE).unwrap_or_default());

/// The tables. A file that does not parse yields empty tables, which refuse everything (`tables_are_loaded` fails first).
pub(crate) static TABLES: LazyLock<Tables> =
    LazyLock::new(|| serde_json::from_str(SOURCE).unwrap_or_default());

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_are_loaded() {
        let tables = &*TABLES;
        assert!(tables.readers.contains("cat"));
        assert!(tables.git_readers.contains("status"));
        assert!(tables.wrappers.contains("env"));
        assert!(tables.wrapper_option_values["env"].contains("-u"));
        assert!(tables.all_operands.contains("rm"));
        assert!(tables.shell_variables.contains("PATH"));
        assert!(tables.git_ref_plumbing.contains("update-ref"));
        assert!(LISTS.git_state.tree_changes.contains("add"));
        assert!(LISTS.git_state.history_changes.contains("reset"));
        assert!(LISTS.plan_mode.reads.contains("web"));
        assert!(tables.format_whole_tree.contains("."));
    }
}
