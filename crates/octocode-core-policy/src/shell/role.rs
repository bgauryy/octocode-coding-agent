//! The shell half of the read-only role: what a `bash` call may do when the profile is read-only. Ports the shell branch
//! of `permission/read-only-role.ts` (`readOnlyRoleRefusal`): programs that run other programs through their options,
//! writes outside the folders the role may write, opaque changes, git calls that are not listed reads, directory changes
//! the guard cannot follow, programs swapped by a variable, and awk calls outside its allowlist. The role's write rule is
//! `role_may_write` (`read_only.rs`), the one copy of it.

use super::environment::with_environment;
use super::mutation::shell_mutation;
use super::role_exec::role_exec_change;
use super::shell_read_only_powershell;
use crate::file_guard::canonicalize_tool_path;
use crate::paths::{canonical_path, is_within, shell_path};
use crate::read_only::{refusal, role_may_write};
use octocode_core_contracts::gate::{RoleFileWriteFacts, RoleShellFacts};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Why a read-only role may not run a shell command. The sentence is the host's (`kind` and `subject` are what it needs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RoleShellRefusal {
    /// A PowerShell line whose effects cannot be parsed.
    Powershell,
    /// A program form that writes or runs code through its options, or changes remote state.
    Exec(String),
    /// A write outside the folders the role may write: the file as the command spells it, and whether a `cd` joined by
    /// `;` or a newline may have left it elsewhere (the host may offer the rewrite).
    Write {
        file: String,
        unjoined: bool,
    },
    Opaque(String),
    GitUnlisted(String),
    AfterDirectoryChange,
    ProgramSwap(String),
    Uncertain(Option<String>),
    Awk(String),
}

fn file_facts(facts: &RoleShellFacts) -> RoleFileWriteFacts {
    RoleFileWriteFacts {
        cwd: facts.cwd.clone(),
        home: facts.home.clone(),
        scratch: facts.scratch.clone(),
        agent_dir: facts.agent_dir.clone(),
        temp_dir: facts.temp_dir.clone(),
        tmp_folder: facts.tmp_folder.clone(),
        sessions_folder: facts.sessions_folder.clone(),
        agent_state_names: facts.agent_state_names.clone(),
        agent_state_prefix: facts.agent_state_prefix.clone(),
        changes: Vec::new(),
    }
}

/// Whether the role may not write `file` (as the parse names it, relative to where the command runs).
fn write_refused(
    file: &str,
    directory: bool,
    facts: &RoleShellFacts,
    writable: &RoleFileWriteFacts,
) -> bool {
    let home = Path::new(&facts.home);
    let target = canonical_path(&shell_path(&facts.cwd, file, home));
    // The home folder's dotfiles and tool settings run in later sessions; the temporary folder stays writable under it.
    let under_home = is_within(&target, &canonical_path(home))
        && !is_within(&target, &canonical_path(Path::new(&facts.os_tmp)));
    if !is_within(&target, &canonical_path(Path::new(&facts.root))) && !under_home {
        // Outside the workspace and home only the temporary folders are throwaway: a sibling repository is someone's work.
        return !facts
            .throwaway
            .iter()
            .any(|dir| is_within(&target, &canonical_path(Path::new(dir))));
    }
    if directory {
        !(role_may_write(&target, writable) || role_may_write(&target.join("notes.md"), writable))
    } else {
        !role_may_write(&target, writable)
    }
}

/// The reason a read-only child may not run this shell call, or `None` when it may.
pub(crate) fn role_shell_refusal(
    input: &Value,
    facts: &RoleShellFacts,
) -> Option<RoleShellRefusal> {
    let command = input.get("command").and_then(Value::as_str).unwrap_or("");
    if input.get("type").and_then(Value::as_str) == Some("powershell") {
        return (!shell_read_only_powershell(command)).then_some(RoleShellRefusal::Powershell);
    }
    if let Some(exec) = role_exec_change(command) {
        return Some(RoleShellRefusal::Exec(exec));
    }
    let effect = with_environment(&facts.env_names, facts.cd_path, || {
        shell_mutation(command, 0)
    });
    let writable = file_facts(facts);
    let changed = effect
        .writes
        .iter()
        .chain(effect.databases.iter())
        .find(|file| write_refused(file, effect.directories.contains(file), facts, &writable));
    if let Some(file) = changed {
        return Some(RoleShellRefusal::Write {
            unjoined: effect.after_unjoined_cd && !Path::new(file).is_absolute(),
            file: file.clone(),
        });
    }
    if let Some(first) = effect.opaque.first() {
        return Some(RoleShellRefusal::Opaque(first.clone()));
    }
    if let Some(first) = effect.unread.first() {
        return Some(RoleShellRefusal::GitUnlisted(first.clone()));
    }
    if effect.after_directory_change {
        return Some(RoleShellRefusal::AfterDirectoryChange);
    }
    if let Some(swap) = &effect.program_swap {
        return Some(RoleShellRefusal::ProgramSwap(swap.clone()));
    }
    if effect.uncertain {
        return Some(RoleShellRefusal::Uncertain(
            effect.uncertain_because.clone(),
        ));
    }
    effect.awk_unread.clone().map(RoleShellRefusal::Awk)
}

/// The facts of a role running here (`GateJudge`, which is not told the checkout's root or the host's folders).
fn local_facts(cwd: &Path, scratch: Option<&Path>) -> RoleShellFacts {
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let agent = canon_cwd.join(".octocode").join("agent");
    let tmp = std::env::temp_dir();
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut names = super::agent_state_names();
    names.sort();
    RoleShellFacts {
        cwd: text(&canon_cwd),
        home: text(&crate::paths::home_dir()),
        root: text(&canon_cwd),
        os_tmp: text(&tmp),
        throwaway: [
            text(&tmp),
            "/tmp".to_owned(),
            "/var/tmp".to_owned(),
            "/dev".to_owned(),
        ]
        .to_vec(),
        scratch: scratch.map(text),
        agent_dir: text(&agent),
        temp_dir: text(&agent.join("temp")),
        tmp_folder: "tmp".to_owned(),
        sessions_folder: "sessions".to_owned(),
        agent_state_names: names,
        agent_state_prefix: "agents.txt".to_owned(),
        env_names: std::env::vars_os()
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect(),
        cd_path: std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
    }
}

/// The refusal for a `bash` call a read-only child must not make, or `None` when it may (the judge's own sentence).
pub(crate) fn bash_refusal(input: &Value, cwd: &Path, scratch: &[PathBuf]) -> Option<String> {
    // A scratch folder may make a write allowed that the others do not: the call is refused only when none allows it.
    let mut choices: Vec<Option<&Path>> = scratch.iter().map(|dir| Some(dir.as_path())).collect();
    if choices.is_empty() {
        choices.push(None);
    }
    let mut found = None;
    for scratch in choices {
        found = Some(role_shell_refusal(input, &local_facts(cwd, scratch))?);
    }
    found.map(|refused| render(&refused))
}

fn render(refused: &RoleShellRefusal) -> String {
    match refused {
        RoleShellRefusal::Powershell => {
            refusal("This PowerShell command (its effects cannot be parsed)")
        }
        RoleShellRefusal::Exec(exec) => refusal(&format!("`{exec}`")),
        RoleShellRefusal::Write { file, .. } => refusal(&format!("Changing {file} from the shell")),
        RoleShellRefusal::Opaque(first) => refusal(&format!(
            "`{first}` (an opaque command: it changes files or repository state without naming a path, so its effect cannot be checked; use the declared read tools, or give your coordinator the exact command and mark what it would settle as unverified)"
        )),
        RoleShellRefusal::GitUnlisted(first) => refusal(&format!(
            "`{first}` (this role's git is status, log, diff, show, blame, grep, ls-files, ls-tree, rev-parse, rev-list, describe, shortlog, cat-file and show-ref, and branch, tag, remote, stash, worktree and notes when they only list; without `-c`, `--git-dir` or `--work-tree`)"
        )),
        RoleShellRefusal::AfterDirectoryChange => refusal(
            "A write to a relative path after a `cd` the guard cannot follow (it follows only `cd /abs/dir` or `cd ./dir` joined by `&&`)",
        ),
        RoleShellRefusal::ProgramSwap(swap) => refusal(&format!(
            "A command that may run a program it does not name: {swap}"
        )),
        RoleShellRefusal::Uncertain(because) => refusal(&format!(
            "A shell command the guard cannot prove writes only places it can name{}; spell the path or script out as a literal (a number of your own in `sed -n '12p'`, a plain path)",
            because
                .as_deref()
                .map(|b| format!(": {b}"))
                .unwrap_or_default()
        )),
        RoleShellRefusal::Awk(awk) => refusal(&format!(
            "An awk call the guard cannot prove read-only ({awk}); drop that token from the program, or read with `rg` or `jq`"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn refused(command: &str) -> bool {
        let dir = tempdir().expect("temp dir");
        bash_refusal(&json!({ "command": command }), dir.path(), &[]).is_some()
    }

    #[test]
    fn sed_that_prints_a_computed_line_reads_and_a_hidden_or_writing_script_stays_refused() {
        for read in [
            "sed -n \"$((1+1))p\" a",
            "n=3; sed -n \"$((n+1))p\" a",
            "sed -n \"$((1+1)),$((2+3))p\" a",
        ] {
            assert!(!refused(read), "{read}");
        }
        for write in [
            "sed -i 's/a/b/' a",
            "sed -n \"$((1+1))w out\" a",
            "sed -n \"$(echo w out)p\" a",
            "sed -n \"$X$((1))p\" a",
            "x='a[$(touch f)]'; sed -n \"$((x))p\" a",
        ] {
            assert!(refused(write), "{write}");
        }
    }

    #[test]
    fn what_changes_the_tree_is_refused_whatever_its_spelling() {
        for command in [
            "'r'm a",
            "r\\m a",
            "$'\\x72m' a",
            "\"$(echo rm)\" a",
            "$CMD a",
            "env -S 'rm a'",
            "env -P /tmp/x cat a",
            "env -u PATH cat a",
            "sudo env PATH=/x cat a",
            "PATH=/x; cat a",
            "export LD_PRELOAD=/x",
            "[[ -v a[$(rm x)] ]]",
            "cat a > .octocode/agent/temp/Sessions/x",
            "cat a > .octocode/agent/sessions/x.md",
            "cat a > .octocode/agent/MEMORY.md",
            "cat a > .octocode/agent/state/../worktrees/x.md",
            "cat a > /etc/outside",
            "cat a > /work-elsewhere/x",
            "cd sub && cat a > x",
            "cd /tmp || cat a > x",
            "cd - && cat a > b",
            "git -c core.pager='sh -c x' log",
            "git branch -D x",
            "git log --out x",
            "git grep -O sh x",
            "git log \"$X\"",
            "echo a | xargs rm",
            "echo a | xargs -n1 sort -o out",
            "find . -exec rm {} \\;",
            "sed -e 's/a/b/w out' a",
            "sed -i '' s/a/b/ a",
            "awk -i inplace '{print}' a",
            "awk -F $X '{print}' a",
            "bash -c \"$X\"",
            "eval $X",
            "echo cm0geA== | base64 -d | sh",
            "for f in a b; do cat $f > /etc/$f.out; done",
            "D=a; D=b; rm $D",
            "tee -- -a",
            "tar xf a.tar -C d",
            "zstd -o out a",
            "ssh host ls",
            "gh api repos/x -f a=b",
            "man -P sh ls",
        ] {
            assert!(refused(command), "a read-only role must refuse: {command}");
        }
    }

    #[test]
    fn reads_and_the_folders_the_role_may_write_are_allowed() {
        for command in [
            "ls -la | head",
            "rg foo src > /dev/null",
            "cat a 2>&1 | tee .octocode/agent/tmp/out",
            "cat a > .octocode/agent/temp/x",
            "cat a > .octocode/agent/topic/report.md",
            "cat a > /tmp/x",
            "mkdir -p .octocode/agent/reports",
            "git log --oneline -n 5",
            "git -C . status 2>&1",
            "for f in a b; do cat $f > .octocode/agent/tmp/$f.out; done",
            "D=.octocode/agent/tmp; cat a > $D/x",
            "cd ./sub && cat a > /tmp/x",
            "sed -n '1,5p' a",
            "awk '{print $1}' a",
            "python3 -c 'print(1)'",
            "gh pr view 1",
            "octocode backlog list",
        ] {
            assert!(!refused(command), "a read-only role may run: {command}");
        }
    }

    #[test]
    fn a_powershell_line_needs_a_read_only_reading_without_powershell_only_syntax() {
        let dir = tempdir().expect("temp dir");
        let ask = |command: &str| {
            bash_refusal(
                &json!({ "command": command, "type": "powershell" }),
                dir.path(),
                &[],
            )
        };
        assert!(ask("ls").is_none());
        assert!(ask("rm a").is_some());
        assert!(ask("ls `n").is_some());
    }
}
