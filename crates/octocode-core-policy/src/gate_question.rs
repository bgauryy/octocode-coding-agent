//! The permission families Rust decides for the TypeScript host: one question in, one answer out
//! (`octocode_core_contracts::gate`, whose source of truth is `packages/contracts/src/gate-question.ts`). The host
//! collects the facts where the rule collected them; the answer carries a decision, a stable reason code and the
//! parameters the reply text needs, and the text stays in TypeScript. Each family mirrors the TypeScript rule it
//! replaced (`permission/git-state.ts`, the file branch of `permission/isolated-tree.ts`, `plan/gate.ts`).

use crate::paths::{canonical_path, resolve_tool_path};
use crate::read_only::role_may_write;
use crate::shell::{self, Isolation, ShellRefusal};
use octocode_core_contracts::gate::{
    GateAnswer, GateCode, GateDecisionClass, GateNeed, GateQuestion, GitStateFacts,
    IsolatedShellFacts, IsolatedTreeFacts, PlanToolFacts, RoleFileWriteFacts, RoleShellFacts,
    ShellModeFacts,
};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The tools whose `command` the shell guards read (`permission/shell.ts` `SHELL_TOOLS`).
pub(crate) fn is_shell_tool(tool: &str) -> bool {
    matches!(tool, "bash" | "powershell")
}

/// A subagent in the shared tree leaves git state alone; only the main orchestrator creates worktrees; the main
/// session is asked before it discards uncommitted work while a peer shares the checkout.
fn git_state(tool: &str, input: &Value, facts: &GitStateFacts) -> GateAnswer {
    if !is_shell_tool(tool) {
        return GateAnswer::allow();
    }
    let Some(found) = input
        .get("command")
        .and_then(Value::as_str)
        .and_then(shell::git_state_mutation)
    else {
        return GateAnswer::allow();
    };
    if shell::is_worktree_add(&found) {
        // A child, isolated or not, and a linked worktree's session are proxies of the main orchestrator.
        if facts.subagent {
            return GateAnswer::new(
                GateDecisionClass::Refuse,
                GateCode::GitWorktreeAdd,
                &[("what", &found), ("by", "subagent")],
                None,
            );
        }
        return if facts.orchestrator_known {
            GateAnswer::new(
                GateDecisionClass::Refuse,
                GateCode::GitWorktreeAdd,
                &[("what", &found), ("by", "orchestrator")],
                Some(GateNeed::Orchestrator),
            )
        } else {
            GateAnswer::allow()
        };
    }
    if facts.subagent {
        return if facts.isolated {
            GateAnswer::allow()
        } else {
            GateAnswer::new(
                GateDecisionClass::Refuse,
                GateCode::GitSharedState,
                &[("what", &found)],
                None,
            )
        };
    }
    if !facts.peers_known || !shell::discards_work(&found) {
        return GateAnswer::allow();
    }
    GateAnswer::new(
        GateDecisionClass::Ask,
        GateCode::GitPeerSession,
        &[("what", &found)],
        Some(GateNeed::Peers),
    )
}

/// An isolated child may not change the parent's main tree, in any mode: the first change that lands in it, outside the
/// child's scratch folder, is refused. The host resolved each path as the tool resolves it.
fn isolated_tree(facts: &IsolatedTreeFacts) -> GateAnswer {
    let main = Path::new(&facts.main_tree);
    let scratch = facts.scratch.as_deref().map(Path::new);
    let found = facts.changes.iter().find(|change| {
        let target = Path::new(&change.target);
        target.starts_with(main) && !scratch.is_some_and(|root| target.starts_with(root))
    });
    found.map_or_else(GateAnswer::allow, |change| {
        GateAnswer::new(
            GateDecisionClass::Refuse,
            GateCode::IsolatedMainTree,
            &[("subject", &change.path)],
            None,
        )
    })
}

/// An isolated child's shell command: refused when it changes the main tree, moves a ref the worktrees share, writes after
/// a `cd` the guard cannot follow, or writes a target it cannot place in a command that names the main tree. Every path
/// the command names resolves as the shell resolves it, against the child's own directory (`..` after the symlinks before it).
fn isolated_shell(tool: &str, input: &Value, facts: &IsolatedShellFacts) -> GateAnswer {
    if !is_shell_tool(tool) {
        return GateAnswer::allow();
    }
    let command = input.get("command").and_then(Value::as_str).unwrap_or("");
    let main = Path::new(&facts.main_tree);
    let scratch: Vec<PathBuf> = facts.scratch.iter().map(PathBuf::from).collect();
    let home = PathBuf::from(&facts.home);
    let isolation = Isolation {
        cwd: &facts.cwd,
        home: &home,
        main,
        spelled: &facts.main_spelled,
        scratch: &scratch,
    };
    let refused = |params: &[(&str, &str)]| {
        GateAnswer::new(
            GateDecisionClass::Refuse,
            GateCode::IsolatedMainTree,
            params,
            None,
        )
    };
    let refusal = shell::with_environment(&facts.env_names, facts.cd_path, || {
        isolation.shell_refusal(command)
    });
    match refusal {
        None => GateAnswer::allow(),
        Some(ShellRefusal::Write(file)) => refused(&[("kind", "shell-write"), ("subject", &file)]),
        Some(ShellRefusal::RefMove(moved)) => refused(&[("kind", "ref-move"), ("subject", &moved)]),
        Some(ShellRefusal::Cd) => refused(&[("kind", "cd")]),
        Some(ShellRefusal::Unplaceable) => refused(&[("kind", "unplaceable")]),
    }
}

/// A read-only role's file change is refused when any path it names lands where the role may not write; the file tool
/// resolves each path as the tool does (`resolveToolPath`), symlinks followed.
fn role_file_write(facts: &RoleFileWriteFacts) -> GateAnswer {
    let home = Path::new(&facts.home);
    facts
        .changes
        .iter()
        .find(|change| {
            let target = canonical_path(&resolve_tool_path(&facts.cwd, &change.path, home));
            !role_may_write(&target, facts)
        })
        .map_or_else(GateAnswer::allow, |change| {
            GateAnswer::new(
                GateDecisionClass::Refuse,
                GateCode::RoleFileWrite,
                &[("subject", &change.path)],
                None,
            )
        })
}

/// Plan mode is deliberately closed: a tool that is not a known read is blocked. A native `bash` call, and a native
/// `notify` that waits on a command, run only when the command is a foreground read-only one (`plan/gate.ts`
/// `readOnlyShell`): not PowerShell, not a background job, made only of programs the read-only list knows.
fn plan_tool(tool: &str, input: &Value, facts: &PlanToolFacts) -> Result<GateAnswer, String> {
    let blocked = || {
        Ok(GateAnswer::new(
            GateDecisionClass::Refuse,
            GateCode::PlanBlocked,
            &[],
            None,
        ))
    };
    if facts.native {
        let may_run_bash = |shell_call: &Value| match (&facts.env_names, facts.cd_path) {
            (Some(names), cd_path) => {
                shell::with_environment(names, cd_path.unwrap_or(false), || {
                    shell::plan_may_run_bash(shell_call)
                })
            }
            (None, _) => shell::plan_may_run_bash(shell_call),
        };
        if tool == "bash" {
            return if may_run_bash(input) {
                Ok(GateAnswer::allow())
            } else {
                blocked()
            };
        }
        if tool == "notify" {
            let reads = shell::notify_commands(input)
                .into_iter()
                .all(|command| may_run_bash(&serde_json::json!({ "command": command })));
            return if reads {
                Ok(GateAnswer::allow())
            } else {
                blocked()
            };
        }
        if shell::plan_native_read(tool, input) {
            return Ok(GateAnswer::allow());
        }
    }
    if facts.mcp_feature && (shell::plan_mcp_manage_read(tool, input) || facts.mcp_read) {
        return Ok(GateAnswer::allow());
    }
    blocked()
}

/// A shell command under a permission mode (`shell/modes.rs`): refused when it writes Octocode's state or a curated memory
/// file, in every mode; otherwise the answer says what the command is (its action class and whether it is destructive),
/// which classes its places and the source policy's add, which of them ask in the mode, whether a target the check cannot
/// place forces an ask, and `ask` when the mode asks about all that and no grant covers it.
fn shell_mode(tool: &str, input: &Value, facts: &ShellModeFacts) -> Result<GateAnswer, String> {
    if !is_shell_tool(tool) {
        return Err(format!("shell-mode decides a shell tool, not `{tool}`"));
    }
    let found = shell::shell_mode(tool, input, facts);
    let answer = match &found.refusal {
        Some(shell::ShellRefusalKind::StateFolder { shown, real }) => GateAnswer::new(
            GateDecisionClass::Refuse,
            GateCode::ShellStateFolder,
            &[("shown", shown), ("real", real)],
            None,
        ),
        Some(shell::ShellRefusalKind::MemoryFile { shown }) => GateAnswer::new(
            GateDecisionClass::Refuse,
            GateCode::ShellMemoryFile,
            &[
                ("shown", shown),
                (
                    "subagent",
                    if facts.memory.subagent {
                        "true"
                    } else {
                        "false"
                    },
                ),
            ],
            None,
        ),
        None if found.asks => {
            GateAnswer::new(GateDecisionClass::Ask, GateCode::ShellMode, &[], None)
        }
        None => GateAnswer::allow(),
    };
    Ok(answer.with_shell(found.detail))
}

/// A read-only role's shell command (the shell branch of `permission/read-only-role.ts`): refused when it writes where the
/// role may not, runs code or changes remote state through its options, changes something no path names, runs a git call
/// that is not a listed read, or writes a target the guard cannot place. `kind` says which; `subject` carries what the
/// sentence names; `unjoined` is `true` for a write after a `cd` joined by `;` or a newline, which the host may offer to join.
fn role_shell(tool: &str, input: &Value, facts: &RoleShellFacts) -> Result<GateAnswer, String> {
    if !is_shell_tool(tool) {
        return Err(format!("role-shell decides a shell tool, not `{tool}`"));
    }
    use shell::RoleShellRefusal as Refusal;
    let Some(refused) = shell::role_shell_refusal(input, facts) else {
        return Ok(GateAnswer::allow());
    };
    let (kind, subject, unjoined) = match &refused {
        Refusal::Powershell => ("powershell", String::new(), false),
        Refusal::Exec(exec) => ("exec", exec.clone(), false),
        Refusal::Write { file, unjoined } => ("write", file.clone(), *unjoined),
        Refusal::Opaque(first) => ("opaque", first.clone(), false),
        Refusal::GitUnlisted(first) => ("git", first.clone(), false),
        Refusal::AfterDirectoryChange => ("after-cd", String::new(), false),
        Refusal::ProgramSwap(swap) => ("swap", swap.clone(), false),
        Refusal::Uncertain(because) => ("uncertain", because.clone().unwrap_or_default(), false),
        Refusal::Awk(awk) => ("awk", awk.clone(), false),
    };
    Ok(GateAnswer::new(
        GateDecisionClass::Refuse,
        GateCode::RoleShell,
        &[
            ("kind", kind),
            ("subject", &subject),
            ("unjoined", if unjoined { "true" } else { "false" }),
        ],
        None,
    ))
}

/// Answers one question.
///
/// # Errors
/// A question that is not valid JSON or does not fit its family's shape, or one the family does not decide.
pub fn decide(question_json: &str) -> Result<String, String> {
    let question: GateQuestion = serde_json::from_str(question_json)
        .map_err(|error| format!("invalid gate question: {error}"))?;
    let answer = match question {
        GateQuestion::GitState { tool, input, facts } => git_state(&tool, &input, &facts),
        GateQuestion::IsolatedTree { facts, .. } => isolated_tree(&facts),
        GateQuestion::IsolatedShell { tool, input, facts } => isolated_shell(&tool, &input, &facts),
        GateQuestion::RoleFileWrite { facts, .. } => role_file_write(&facts),
        GateQuestion::PlanTool { tool, input, facts } => plan_tool(&tool, &input, &facts)?,
        GateQuestion::ShellMode { tool, input, facts } => shell_mode(&tool, &input, &facts)?,
        GateQuestion::RoleShell { tool, input, facts } => role_shell(&tool, &input, &facts)?,
        GateQuestion::CredentialRead { tool, input, facts } => {
            crate::credential::credential_read(&tool, &input, &facts)
        }
        GateQuestion::McpCall { tool, input, facts } => {
            crate::mcp_call::mcp_call(&tool, &input, &facts)
        }
    };
    serde_json::to_string(&answer).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ask(question: &Value) -> GateAnswer {
        let text = decide(&question.to_string()).expect("decided");
        serde_json::from_str(&text).expect("an answer")
    }

    fn git(
        command: &str,
        subagent: bool,
        isolated: bool,
        peers: bool,
        orchestrator: bool,
    ) -> GateAnswer {
        ask(&json!({
            "family": "git-state", "tool": "bash", "input": { "command": command },
            "facts": { "subagent": subagent, "isolated": isolated, "peersKnown": peers, "orchestratorKnown": orchestrator },
        }))
    }

    #[test]
    fn git_state_follows_who_asks() {
        let refused = git("git add .", true, false, false, false);
        assert_eq!(refused.decision, GateDecisionClass::Refuse);
        assert_eq!(refused.code, Some(GateCode::GitSharedState));
        assert_eq!(
            git("git add .", true, true, false, false),
            GateAnswer::allow()
        );
        assert_eq!(
            git("git add .", false, false, true, true),
            GateAnswer::allow()
        );
        assert_eq!(
            git("git status", true, false, true, true),
            GateAnswer::allow()
        );
        let asked = git("git stash", false, false, true, false);
        assert_eq!(asked.decision, GateDecisionClass::Ask);
        assert_eq!(asked.needs, Some(GateNeed::Peers));
        assert_eq!(
            git("git stash", false, false, false, true),
            GateAnswer::allow()
        );
        assert_eq!(
            git("git commit -m x", false, false, true, false),
            GateAnswer::allow()
        );
    }

    #[test]
    fn a_worktree_is_created_only_by_the_main_orchestrator() {
        let child = git("git worktree add ../x", true, true, false, false);
        assert_eq!(child.code, Some(GateCode::GitWorktreeAdd));
        assert_eq!(child.needs, None);
        let session = git("git worktree add ../x", false, false, false, true);
        assert_eq!(session.needs, Some(GateNeed::Orchestrator));
        assert_eq!(
            git("git worktree add ../x", false, false, true, false),
            GateAnswer::allow()
        );
    }

    #[test]
    fn only_a_shell_tool_changes_git_state() {
        let answer = ask(&json!({
            "family": "git-state", "tool": "file", "input": { "command": "git add ." },
            "facts": { "subagent": true, "isolated": false, "peersKnown": false, "orchestratorKnown": false },
        }));
        assert_eq!(answer, GateAnswer::allow());
    }

    fn isolated(changes: &[(&str, &str)], scratch: Option<&str>) -> GateAnswer {
        let changes: Vec<Value> = changes
            .iter()
            .map(|(path, target)| json!({ "path": path, "target": target }))
            .collect();
        let mut facts = json!({ "mainTree": "/work/main", "changes": changes });
        if let Some(scratch) = scratch {
            facts["scratch"] = json!(scratch);
        }
        ask(&json!({ "family": "isolated-tree", "tool": "file", "facts": facts }))
    }

    #[test]
    fn a_change_that_lands_in_the_main_tree_is_refused_unless_it_is_the_scratch_folder() {
        let scratch = Some("/work/main/.octocode/agent/temp/agents/a-1");
        assert_eq!(
            isolated(&[("a.ts", "/work/wt/a.ts")], scratch),
            GateAnswer::allow()
        );
        assert_eq!(isolated(&[], scratch), GateAnswer::allow());
        // A sibling whose name starts like the tree is not inside it.
        assert_eq!(
            isolated(&[("x", "/work/main-2/a.ts")], scratch),
            GateAnswer::allow()
        );
        assert_eq!(
            isolated(
                &[("n.md", "/work/main/.octocode/agent/temp/agents/a-1/n.md")],
                scratch
            ),
            GateAnswer::allow()
        );
        let refused = isolated(
            &[
                ("a.ts", "/work/wt/a.ts"),
                ("../main/b.ts", "/work/main/b.ts"),
            ],
            scratch,
        );
        assert_eq!(refused.code, Some(GateCode::IsolatedMainTree));
        assert_eq!(
            refused
                .params
                .as_ref()
                .and_then(|p| p.get("subject"))
                .map(String::as_str),
            Some("../main/b.ts")
        );
        assert_eq!(
            isolated(&[("m", "/work/main/.octocode/agent/MEMORY.md")], scratch).decision,
            GateDecisionClass::Refuse
        );
    }

    fn plan(
        tool: &str,
        input: &Value,
        native: bool,
        mcp_feature: bool,
        mcp_read: bool,
    ) -> GateAnswer {
        ask(&json!({
            "family": "plan-tool", "tool": tool, "input": input,
            "facts": { "native": native, "mcpFeature": mcp_feature, "mcpRead": mcp_read },
        }))
    }

    #[test]
    fn plan_mode_runs_only_a_known_read() {
        let allow = GateAnswer::allow();
        assert_eq!(plan("web", &json!({}), true, false, false), allow);
        assert_eq!(
            plan("memory", &json!({ "op": "list" }), true, false, false),
            allow
        );
        assert_eq!(plan("archive", &json!({}), true, false, false), allow);
        assert_eq!(
            plan("backlogPlan", &json!({ "op": "stat" }), true, false, false),
            allow
        );
        assert_eq!(plan("notify", &json!({}), true, false, false), allow);
        assert_eq!(
            plan(
                "notify",
                &json!({
                    "op": "on",
                    "items": [
                        { "event": "check.result", "filter": { "command": "ls" } },
                        { "event": "check.result", "filter": { "command": "git status" } },
                    ]
                }),
                true,
                false,
                false
            ),
            allow
        );
        assert_eq!(
            plan("configuration", &json!({ "op": "list" }), true, false, false),
            allow
        );
        assert_eq!(
            plan(
                "configuration",
                &json!({ "op": "get", "id": "theme" }),
                true,
                false,
                false
            ),
            allow
        );
        assert_eq!(
            plan("coordinate", &json!({ "action": "list" }), true, false, false),
            allow
        );
        assert_eq!(
            plan(
                "coordinate",
                &json!({ "action": "changes" }),
                true,
                false,
                false
            ),
            allow
        );
        assert_eq!(plan("models", &json!({}), true, false, false), allow);
        assert_eq!(
            plan("models", &json!({ "check": false }), true, false, false),
            allow
        );
        for (tool, input) in [
            ("memory", json!({})),
            ("memory", json!({ "op": "set" })),
            ("configuration", json!({ "op": "set", "id": "theme", "value": "dark" })),
            ("coordinate", json!({ "action": "lock", "paths": ["a.ts"] })),
            ("models", json!({ "check": true })),
            (
                "notify",
                json!({
                    "op": "on",
                    "items": [
                        { "event": "check.result", "filter": { "command": "ls" } },
                        { "event": "check.result", "filter": { "command": "touch a.txt" } },
                    ]
                }),
            ),
            ("archive", json!({ "op": null })),
            ("backlog", json!({ "op": "set" })),
            ("file", json!({})),
            ("web", json!({})),
        ] {
            let native = tool != "web";
            assert_eq!(
                plan(tool, &input, native, false, false).code,
                Some(GateCode::PlanBlocked),
                "{tool} {input}"
            );
        }
    }

    #[test]
    fn an_mcp_tool_runs_in_plan_mode_only_through_the_feature_and_a_declared_read() {
        assert_eq!(
            plan("mcp__d__s", &json!({}), false, true, true),
            GateAnswer::allow()
        );
        assert_eq!(
            plan("mcp__d__s", &json!({}), false, false, true).decision,
            GateDecisionClass::Refuse
        );
        assert_eq!(
            plan("mcp__d__s", &json!({}), false, true, false).decision,
            GateDecisionClass::Refuse
        );
        assert_eq!(
            plan("mcp", &json!({ "intent": "list" }), false, true, false),
            GateAnswer::allow()
        );
        assert_eq!(
            plan("mcp", &json!({ "intent": "stop" }), false, true, false).decision,
            GateDecisionClass::Refuse
        );
    }

    #[test]
    fn a_shell_command_runs_in_plan_mode_only_when_it_reads_in_the_foreground() {
        let allowed = |tool: &str, input: Value| {
            plan(tool, &input, true, false, false) == GateAnswer::allow()
        };
        assert!(allowed("bash", json!({ "command": "git log | head" })));
        assert!(!allowed("bash", json!({ "command": "rm a" })));
        assert!(!allowed(
            "bash",
            json!({ "command": "ls", "background": true })
        ));
        assert!(!allowed(
            "bash",
            json!({ "command": "ls", "type": "powershell" })
        ));
        assert!(!allowed("bash", json!({})));
        // A notify that waits on a command is read like bash; one without a command changes only its own notifications.
        assert!(allowed("notify", json!({ "filter": { "command": "ls" } })));
        assert!(!allowed(
            "notify",
            json!({ "filter": { "command": "rm a" } })
        ));
        assert!(allowed("notify", json!({})));
        // Only a native shell tool is read this way.
        assert!(
            !plan("bash", &json!({ "command": "ls" }), false, false, false)
                .code
                .is_none()
        );
    }

    #[test]
    fn a_question_that_does_not_fit_is_an_error() {
        assert!(decide("{").is_err());
        assert!(
            decide(&json!({ "family": "credentials", "tool": "x", "facts": {} }).to_string())
                .is_err()
        );
    }

    #[cfg(unix)]
    mod on_disk {
        use super::*;
        use std::os::unix::fs::symlink;

        /// An isolated child's worktree and the main tree beside it, with a link from the worktree into the main tree.
        fn tree() -> (tempfile::TempDir, String) {
            let dir = tempfile::tempdir().expect("a temporary folder");
            let root = std::fs::canonicalize(dir.path()).expect("a real folder");
            std::fs::create_dir_all(root.join("main/src")).expect("main");
            std::fs::create_dir_all(root.join("wt")).expect("worktree");
            symlink(root.join("main/src"), root.join("wt/link")).expect("link");
            let text = root.to_string_lossy().into_owned();
            (dir, text)
        }

        fn shell(root: &str, command: &str) -> GateAnswer {
            ask(&json!({
                "family": "isolated-shell", "tool": "bash", "input": { "command": command },
                "facts": {
                    "cwd": format!("{root}/wt"), "home": "/home/me",
                    "mainTree": format!("{root}/main"), "mainSpelled": format!("{root}/main"),
                    "scratch": format!("{root}/main/.octocode/agent/temp/agents/a-1"),
                    "envNames": ["HOME", "PATH"], "cdPath": false,
                },
            }))
        }

        fn param(answer: &GateAnswer, name: &str) -> Option<String> {
            answer.params.as_ref()?.get(name).cloned()
        }

        #[test]
        fn a_shell_path_follows_the_link_before_the_parent_segment() {
            let (_dir, root) = tree();
            // `link/../x` is beside the link's target (`main/x`), though `x` does not exist; a lexical collapse says `wt/x`.
            let refused = shell(&root, "touch link/../x");
            assert_eq!(refused.code, Some(GateCode::IsolatedMainTree));
            assert_eq!(param(&refused, "kind").as_deref(), Some("shell-write"));
            assert_eq!(param(&refused, "subject").as_deref(), Some("link/../x"));
            assert_eq!(shell(&root, "touch ./x"), GateAnswer::allow());
            assert_eq!(shell(&root, "touch ../wt/x"), GateAnswer::allow());
            // A dangling link and a missing tail under a link land in the main tree too.
            symlink(
                format!("{root}/main/new.txt"),
                format!("{root}/wt/dangling"),
            )
            .expect("link");
            assert_eq!(
                shell(&root, "touch dangling").decision,
                GateDecisionClass::Refuse
            );
            assert_eq!(
                shell(&root, "touch link/not/yet").decision,
                GateDecisionClass::Refuse
            );
        }

        #[test]
        fn the_other_refusals_of_the_shell_branch_carry_their_kind() {
            let (_dir, root) = tree();
            let moved = shell(&root, "git branch -f main HEAD");
            assert_eq!(param(&moved, "kind").as_deref(), Some("ref-move"));
            assert!(param(&moved, "subject").is_some());
            let cd = shell(&root, "cd .. && echo x > y");
            assert_eq!(param(&cd, "kind").as_deref(), Some("cd"));
            assert_eq!(param(&cd, "subject"), None);
            let unplaceable = shell(
                &root,
                &format!("AWKPATH={root}/main gawk -i inplace '{{print}}' f"),
            );
            assert_eq!(param(&unplaceable, "kind").as_deref(), Some("unplaceable"));
            assert_eq!(shell(&root, "echo x > out.txt"), GateAnswer::allow());
        }

        fn role(root: &str, changes: &[&str]) -> GateAnswer {
            let agent = format!("{root}/repo/.octocode/agent");
            ask(&json!({
                "family": "role-file-write", "tool": "file",
                "facts": {
                    "cwd": format!("{root}/repo"), "home": "/home/me",
                    "scratch": format!("{agent}/temp/agents/r-1"),
                    "agentDir": agent, "tempDir": format!("{agent}/temp"),
                    "tmpFolder": "tmp", "sessionsFolder": "sessions",
                    "agentStateNames": ["memory.md", "worktrees", "sessions"], "agentStatePrefix": "agents.txt",
                    "changes": changes.iter().map(|path| json!({ "path": path })).collect::<Vec<_>>(),
                },
            }))
        }

        #[test]
        fn a_read_only_role_writes_its_folders_and_markdown_docs_only() {
            let dir = tempfile::tempdir().expect("a temporary folder");
            let root = std::fs::canonicalize(dir.path())
                .expect("a real folder")
                .to_string_lossy()
                .into_owned();
            let repo = format!("{root}/repo");
            std::fs::create_dir_all(format!("{repo}/.octocode/agent/notes")).expect("notes");
            std::fs::create_dir_all(format!("{repo}/.octocode/agent/tmp")).expect("tmp");
            std::fs::create_dir_all(format!("{repo}/src")).expect("src");
            symlink(
                format!("{repo}/src"),
                format!("{repo}/.octocode/agent/tmp/esc"),
            )
            .expect("link");
            symlink(
                format!("{repo}/src/a.ts"),
                format!("{repo}/.octocode/agent/notes/esc.md"),
            )
            .expect("link");
            symlink(
                format!("{repo}/.octocode/agent/notes"),
                format!("{repo}/notes"),
            )
            .expect("link");
            for allowed in [
                ".octocode/agent/notes/x.md",
                ".octocode/agent/tmp/x",
                ".octocode/agent/temp/x.log",
                ".octocode/agent/temp/agents/r-1/x.rs",
                "notes/x.md",
                "notes/../notes/x.md",
            ] {
                assert_eq!(role(&root, &[allowed]), GateAnswer::allow(), "{allowed}");
            }
            for refused in [
                "src/a.ts",
                ".octocode/agent/MEMORY.md",
                ".octocode/agent/state.md.json",
                ".octocode/agent/notes/x.ts",
                ".octocode/agent/worktrees/x.md",
                ".octocode/agent/temp/sessions/x.md",
                // A link out of an allowed folder lands where it points.
                ".octocode/agent/tmp/esc/x",
                ".octocode/agent/notes/esc.md",
                // `..` after a link follows the link's target: `notes/..` is the agent folder.
                "notes/../x.md",
            ] {
                let answer = role(&root, &[refused]);
                assert_eq!(answer.code, Some(GateCode::RoleFileWrite), "{refused}");
                assert_eq!(param(&answer, "subject").as_deref(), Some(refused));
            }
        }
    }
}
