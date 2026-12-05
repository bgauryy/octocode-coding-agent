//! Replays the recorded permission decisions through the gate question API (`gate_question::decide`).
//!
//! TypeScript writes `fixtures/decisions/*.ndjson` (`packages/coding-agent/test/octocode/permission-decision-corpus.test.ts`):
//! one tool call per line with the facts it was judged under and the decision the TypeScript judge reached; every line
//! must be well formed. The golden files (`fixtures/golden/`) hold the decisions of the families Rust decides: each case
//! is put to the question API as the TypeScript host puts it, and the answer must match. The order of the gate steps is
//! the `gate-steps` decision of `octocode-core-ai`, pinned by its own fixtures.

use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn decisions_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/decisions")
}

/// The facts a case was judged under; a field a line leaves out has the TypeScript default (`DEFAULT_FACTS`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Facts {
    mode: String,
    cwd: String,
    subagent: bool,
    read_only: bool,
    scratch: Option<String>,
    main_tree: Option<String>,
    planning: bool,
    peers: bool,
    reserved: Vec<String>,
    repeats: u32,
    host_gate: bool,
}

impl Default for Facts {
    fn default() -> Self {
        Self {
            mode: "full".to_owned(),
            cwd: "/work/repo".to_owned(),
            subagent: false,
            read_only: false,
            scratch: None,
            main_tree: None,
            planning: false,
            peers: false,
            reserved: Vec::new(),
            repeats: 0,
            host_gate: false,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    id: String,
    step: String,
    area: String,
    tool: String,
    input: Value,
    #[serde(default)]
    facts: Facts,
    /// The folders the case needs on disk: a name of `layouts.json`. The replay builds them in its own temporary folder.
    #[serde(default)]
    layout: Option<String>,
    /// A case that reads the volume itself: only a volume that folds case decides it this way.
    #[serde(default)]
    volume: Option<String>,
    decision: String,
    #[serde(default)]
    code: Option<String>,
    /// The step that decided (`git-state`, `permission`...); a golden case decided by another step than its own family's
    /// is not a question of that family.
    #[serde(default)]
    decided_by: Option<String>,
}

/// The folders a case needs: `dirs`, then `files`, then `links` (`[path, target]`), under `{ROOT}`.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Layout {
    dirs: Vec<String>,
    files: Vec<String>,
    links: Vec<(String, String)>,
    /// `(path, target)`: a second name for an existing file, made after the links.
    hard_links: Vec<(String, String)>,
}

const ROOT: &str = "{ROOT}";

fn layouts() -> BTreeMap<String, Layout> {
    let path = decisions_dir().join("layouts.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("layouts.json: {error}"))
}

/// Builds `layout` in a fresh folder and returns it with its real path (the temporary folder may sit behind a link).
#[cfg(unix)]
fn materialize(layout: &Layout) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let root = std::fs::canonicalize(dir.path()).expect("a real temporary folder");
    for name in &layout.dirs {
        std::fs::create_dir_all(root.join(name)).expect("make a folder");
    }
    for name in &layout.files {
        let file = root.join(name);
        std::fs::create_dir_all(file.parent().expect("a parent")).expect("make a folder");
        std::fs::write(file, "x\n").expect("make a file");
    }
    for (name, target) in &layout.links {
        let link = root.join(name);
        std::fs::create_dir_all(link.parent().expect("a parent")).expect("make a folder");
        let root_text = root.to_string_lossy();
        std::os::unix::fs::symlink(target.replace(ROOT, &root_text), link).expect("make a link");
    }
    for (name, target) in &layout.hard_links {
        let link = root.join(name);
        std::fs::create_dir_all(link.parent().expect("a parent")).expect("make a folder");
        std::fs::hard_link(root.join(target), link).expect("make a hard link");
    }
    let text = root.to_string_lossy().into_owned();
    (dir, text)
}

#[cfg(not(unix))]
fn materialize(_: &Layout) -> (tempfile::TempDir, String) {
    panic!("the path cases need symlinks: they replay on Unix")
}

/// Whether the temporary folder's volume folds case (the default macOS and Windows volumes do).
fn volume_folds_case() -> bool {
    let Ok(dir) = tempfile::tempdir() else {
        return false;
    };
    std::fs::write(dir.path().join("a"), "").is_ok() && dir.path().join("A").exists()
}

/// The case with `{ROOT}` replaced by `root` in its input and the facts that name a path.
fn with_root(case: &Case, root: &str) -> Case {
    let swap = |text: &str| text.replace(ROOT, root);
    let facts = &case.facts;
    Case {
        id: case.id.clone(),
        step: case.step.clone(),
        area: case.area.clone(),
        tool: case.tool.clone(),
        input: serde_json::from_str(&swap(&case.input.to_string())).expect("a substituted input"),
        facts: Facts {
            mode: facts.mode.clone(),
            cwd: swap(&facts.cwd),
            subagent: facts.subagent,
            read_only: facts.read_only,
            scratch: facts.scratch.as_deref().map(swap),
            main_tree: facts.main_tree.as_deref().map(swap),
            planning: facts.planning,
            peers: facts.peers,
            reserved: facts.reserved.iter().map(|path| swap(path)).collect(),
            repeats: facts.repeats,
            host_gate: facts.host_gate,
        },
        layout: None,
        volume: None,
        decision: case.decision.clone(),
        code: case.code.clone(),
        decided_by: case.decided_by.clone(),
    }
}

/// Runs `check` on `case` in the folder its layout describes (the case itself when it needs none).
fn in_layout<T>(case: &Case, check: impl FnOnce(&Case) -> T) -> T {
    let Some(name) = case.layout.as_deref() else {
        return check(case);
    };
    let layouts = layouts();
    let layout = layouts
        .get(name)
        .unwrap_or_else(|| panic!("{}: no layout named {name} in layouts.json", case.id));
    let (_folder, root) = materialize(layout);
    check(&with_root(case, &root))
}

/// The nearest folder at or above `from` holding a `.git` entry, unless it is the filesystem root or holds the home
/// folder (`workspaceRoot`: such a folder is no workspace, and the folder itself stands in).
fn corpus_workspace(from: &Path, home: &Path) -> PathBuf {
    let start = crate::paths::canonical_path(from);
    let mut dir = start.clone();
    loop {
        if dir.join(".git").exists() {
            let spans_home = dir.parent().is_none() || home.starts_with(&dir);
            return if spans_home { start } else { dir };
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => return start,
        }
    }
}

/// The state folders of the harness's machine, canonical, once: they depend on no case (a fixed home, no stores of its own).
fn corpus_stores() -> &'static (octocode_core_contracts::gate::StateStores, String, String) {
    use octocode_core_contracts::gate::StateStores;
    static STORES: std::sync::OnceLock<(StateStores, String, String)> = std::sync::OnceLock::new();
    STORES.get_or_init(|| {
        let canonical = |path: &str| {
            crate::paths::canonical_path(Path::new(path))
                .to_string_lossy()
                .into_owned()
        };
        let octocode = "/home/corpus/.octocode";
        let agent_state = format!("{octocode}/agent");
        let mut always = vec![
            canonical(&agent_state),
            canonical(&format!("{octocode}/agents-communication")),
        ];
        for dir in [
            agent_state.as_str(),
            octocode,
            "/home/corpus/.pi/agent",
            "/home/corpus/.pi",
        ] {
            for name in ["auth.json", "mcp-auth.json", "models.json", "settings.json"] {
                always.push(canonical(&format!("{dir}/{name}")));
            }
        }
        let home = canonical(&format!("{octocode}/octocodecode"));
        (
            StateStores {
                homes: vec![home.clone()],
                always,
                scratch: vec![canonical(&agent_state)],
            },
            home.clone(),
            format!("{home}/MEMORY.md"),
        )
    })
}

/// What the TypeScript host would send with a shell question for `case`: the state folders, memory files and workspace of
/// the harness's machine (a fixed home, no stores of its own).
fn shell_mode_facts(case: &Case) -> octocode_core_contracts::gate::ShellModeFacts {
    use octocode_core_contracts::gate::{MemoryFiles, ShellModeFacts};
    let facts = &case.facts;
    let home = Path::new("/home/corpus");
    let (stores, octocode_home, global_memory) = corpus_stores();
    let workspace = corpus_workspace(Path::new(&facts.cwd), home);
    let workspace_text = workspace.to_string_lossy().into_owned();
    ShellModeFacts {
        mode: facts.mode.clone(),
        grants: Vec::new(),
        cwd: facts.cwd.clone(),
        home: home.to_string_lossy().into_owned(),
        command_sandbox: false,
        workspace: Some(workspace_text.clone()),
        own_worktree: None,
        octocode_home: octocode_home.clone(),
        stores: stores.clone(),
        memory: MemoryFiles {
            global_file: global_memory.clone(),
            workspace_file: format!("{workspace_text}/.octocode/agent/MEMORY.md"),
            workspace_root: workspace_text,
            subagent: facts.subagent,
        },
        source_targets: Vec::new(),
        broad_allowance: false,
        env_names: std::env::vars_os()
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect(),
        cd_path: std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
    }
}

fn load_cases() -> Vec<Case> {
    let dir = decisions_dir();
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .unwrap_or_else(|error| panic!("{}: {error}", dir.display()))
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".ndjson"))
        .collect();
    names.sort();
    assert!(
        !names.is_empty(),
        "no corpus files in {}: run the TypeScript writer",
        dir.display()
    );
    let mut cases = Vec::new();
    let folds = volume_folds_case();
    for name in names {
        let text = std::fs::read_to_string(dir.join(&name)).expect("read corpus file");
        for (number, line) in text
            .lines()
            .enumerate()
            .filter(|(_, line)| !line.is_empty())
        {
            let case: Case = serde_json::from_str(line)
                .unwrap_or_else(|error| panic!("{name}:{}: {error}", number + 1));
            if case.volume.is_some() && !folds {
                continue;
            }
            cases.push(case);
        }
    }
    cases
}

/// The golden fixtures of the families Rust decides alone (`fixtures/golden/moved-families.ndjson`): the decisions the
/// TypeScript judge recorded before Rust took them over, and the reply text it rendered. The TypeScript product path
/// (the judge asking Rust) must keep matching them (`permission-moved-families.test.ts`); here the question API must
/// too: these families agree on every case.
fn golden_cases() -> Vec<Case> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/golden/moved-families.ndjson");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    text.lines()
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_str(line).unwrap_or_else(|error| panic!("golden: {error}")))
        .collect()
}

/// The golden cases of the path-dependent families (`fixtures/golden/path-families.ndjson`): the decisions the TypeScript
/// judge recorded for an isolated child's file changes and shell commands and a read-only role's file changes, on
/// cases that need real folders, before Rust took these families over.
fn golden_path_cases() -> Vec<Case> {
    golden_file("path-families.ndjson")
}

/// The cases of a golden file of the families the product path decides (`fixtures/golden/<name>`).
fn golden_file(name: &str) -> Vec<Case> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/golden")
        .join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    text.lines()
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_str(line).unwrap_or_else(|error| panic!("golden: {error}")))
        .collect()
}

/// The shell-mode question the host would put for `case`.
fn shell_mode_question(case: &Case) -> Value {
    serde_json::json!({
        "family": "shell-mode", "tool": case.tool, "input": case.input,
        "facts": shell_mode_facts(case),
    })
}

/// The decision class and code a question's answer comes to.
fn answer_of(question: &Value) -> octocode_core_contracts::gate::GateAnswer {
    let text = crate::gate_question::decide(&question.to_string()).expect("decided");
    serde_json::from_str(&text).expect("an answer")
}

fn class_of(answer: &octocode_core_contracts::gate::GateAnswer) -> &'static str {
    use octocode_core_contracts::gate::GateDecisionClass as Class;
    match answer.decision {
        Class::Allow => "allow",
        Class::Ask => "ask",
        Class::Refuse => "refuse",
    }
}

#[test]
fn the_question_api_matches_the_golden_shell_mode_cases() {
    let mut asked = 0;
    for case in golden_file("shell-modes.ndjson") {
        // What a credential store or the source policy decides is not this family's.
        if case
            .code
            .as_deref()
            .is_some_and(|code| code.starts_with("credential"))
        {
            continue;
        }
        let class = in_layout(&case, |case| {
            class_of(&answer_of(&shell_mode_question(case)))
        });
        let expected = if case.facts.mode == "bypass" {
            "allow"
        } else {
            case.decision.as_str()
        };
        assert_eq!(class, expected, "{}: {}", case.id, case.input);
        asked += 1;
    }
    assert!(asked > 350, "{asked} cases asked");
}

#[test]
fn the_question_api_matches_the_golden_plan_shell_cases() {
    let mut asked = 0;
    for case in golden_file("plan-shell.ndjson") {
        // The plan step refuses, or lets the call through to later steps (a credential store refuses there, not here).
        let expected = if case.decided_by.as_deref() == Some("plan-mode") {
            "refuse"
        } else {
            "allow"
        };
        let question = serde_json::json!({
            "family": "plan-tool", "tool": case.tool, "input": case.input,
            "facts": {
                "native": true, "mcpFeature": false, "mcpRead": false,
                "envNames": std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect::<Vec<_>>(),
                "cdPath": std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
            },
        });
        assert_eq!(
            class_of(&answer_of(&question)),
            expected,
            "{}: {}",
            case.id,
            case.input
        );
        asked += 1;
    }
    assert!(asked > 2000, "{asked} cases asked");
}

/// The role-shell question the host would put for `case`.
fn role_shell_question(case: &Case) -> Value {
    let facts = &case.facts;
    let home = Path::new("/home/corpus");
    let cwd = crate::paths::canonical_path(Path::new(&facts.cwd));
    let agent = cwd.join(".octocode/agent");
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut names = crate::shell::agent_state_names();
    names.sort();
    serde_json::json!({
        "family": "role-shell", "tool": case.tool, "input": case.input,
        "facts": {
            "cwd": facts.cwd, "home": home, "root": text(&corpus_workspace(&cwd, home)), "osTmp": "/tmp",
            "throwaway": ["/tmp", "/tmp", "/var/tmp", "/dev"],
            "scratch": facts.scratch,
            "agentDir": text(&agent), "tempDir": text(&agent.join("temp")),
            "tmpFolder": "tmp", "sessionsFolder": "sessions",
            "agentStateNames": names, "agentStatePrefix": "agents.txt",
            "envNames": std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            "cdPath": std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
        },
    })
}

#[test]
fn the_question_api_matches_the_golden_role_shell_cases() {
    let mut asked = 0;
    for case in golden_file("role-shell.ndjson") {
        // Another step decided: a shared-tree git call, a credential store.
        let role = case
            .code
            .as_deref()
            .is_some_and(|code| code.starts_with("role."));
        if case.decision != "allow" && !role {
            continue;
        }
        let class = in_layout(&case, |case| {
            class_of(&answer_of(&role_shell_question(case)))
        });
        assert_eq!(class, case.decision, "{}: {}", case.id, case.input);
        asked += 1;
    }
    assert!(asked > 2000, "{asked} cases asked");
}

/// The question the TypeScript host would put for `case` (facts collected as it collects them), or `None` when the host
/// decides without asking (a call that changes nothing it can read). `Err` is a refusal the host renders itself.
fn path_question(case: &Case) -> Result<Option<Value>, ()> {
    use crate::paths::{canonical_path, is_patch_path, resolve_tool_path};
    let facts = &case.facts;
    let home = Path::new("/home/corpus");
    let scratch = facts.scratch.as_deref();
    let paths = || -> Vec<String> {
        let mut paths = Vec::new();
        for query in case
            .input
            .get("queries")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            for field in ["path", "movePath"] {
                paths.extend(query.get(field).and_then(Value::as_str).map(str::to_owned));
            }
        }
        if let Some(patch) = case.input.get("patch").and_then(Value::as_str) {
            paths.extend(crate::read_only::extract_patch_paths(patch));
        }
        paths
    };
    let unreadable = || {
        case.input.get("patch").is_some() && paths().iter().any(|path| !is_patch_path(path, home))
    };
    match (case.area.as_str(), case.tool.as_str()) {
        ("path-isolated-shell", _) => {
            let main = facts.main_tree.as_deref().expect("an isolated child");
            Ok(Some(serde_json::json!({
                "family": "isolated-shell", "tool": case.tool, "input": case.input,
                "facts": {
                    "cwd": facts.cwd, "home": home, "mainTree": canonical_path(Path::new(main)),
                    "mainSpelled": main,
                    "scratch": scratch.map(|dir| canonical_path(Path::new(dir))),
                    "envNames": std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect::<Vec<_>>(),
                    "cdPath": std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
                },
            })))
        }
        ("path-isolated-file", _) => {
            if unreadable() {
                return Ok(None);
            }
            let main = facts.main_tree.as_deref().expect("an isolated child");
            let changes: Vec<Value> = paths()
                .iter()
                .map(|path| {
                    let target = canonical_path(&resolve_tool_path(&facts.cwd, path, home));
                    serde_json::json!({ "path": path, "target": target })
                })
                .collect();
            Ok(Some(serde_json::json!({
                "family": "isolated-tree", "tool": case.tool,
                "facts": {
                    "mainTree": canonical_path(Path::new(main)),
                    "scratch": scratch.map(|dir| canonical_path(Path::new(dir))),
                    "changes": changes,
                },
            })))
        }
        ("path-read-only-role", "file" | "edit") => {
            if unreadable() {
                return Err(());
            }
            let agent = format!("{}/.octocode/agent", facts.cwd);
            Ok(Some(serde_json::json!({
                "family": "role-file-write", "tool": case.tool,
                "facts": {
                    "cwd": facts.cwd, "home": home, "scratch": scratch,
                    "agentDir": agent, "tempDir": format!("{agent}/temp"),
                    "tmpFolder": "tmp", "sessionsFolder": "sessions",
                    "agentStateNames": ["workspace", "sessions", "session-data", "backlog.md", "backlog.html", "worktrees", "memory.md"],
                    "agentStatePrefix": "agents.txt",
                    "changes": paths().iter().map(|path| serde_json::json!({ "path": path })).collect::<Vec<_>>(),
                },
            })))
        }
        (area, tool) => panic!("{}: no question for {area} {tool}", case.id),
    }
}

#[test]
fn the_question_api_matches_the_golden_path_cases() {
    let mut asked = 0;
    for case in golden_path_cases() {
        let (decision, code) = in_layout(&case, |case| match path_question(case) {
            Err(()) => ("refuse".to_owned(), None),
            Ok(None) => ("allow".to_owned(), None),
            Ok(Some(question)) => {
                let text = crate::gate_question::decide(&question.to_string()).expect("decided");
                let answer: octocode_core_contracts::gate::GateAnswer =
                    serde_json::from_str(&text).expect("an answer");
                let code = answer
                    .code
                    .and_then(|code| serde_json::to_value(code).ok())
                    .and_then(|code| code.as_str().map(str::to_owned));
                let class = match answer.decision {
                    octocode_core_contracts::gate::GateDecisionClass::Allow => "allow",
                    octocode_core_contracts::gate::GateDecisionClass::Ask => "ask",
                    octocode_core_contracts::gate::GateDecisionClass::Refuse => "refuse",
                };
                (class.to_owned(), code)
            }
        });
        assert_eq!(decision, case.decision, "{}: {}", case.id, case.input);
        // The host renders a refusal of its own (a patch the tool does not accept) without a code from Rust.
        if code.is_some() {
            assert_eq!(code, case.code, "{}", case.id);
        }
        asked += 1;
    }
    assert!(asked > 400, "{asked} cases asked");
}

/// The decision class a question's answer comes to once the host has supplied the fact it `needs`.
fn answered(question: &Value, peers: bool, orchestrator: bool) -> &'static str {
    let text = crate::gate_question::decide(&question.to_string()).expect("a decided question");
    let answer: octocode_core_contracts::gate::GateAnswer =
        serde_json::from_str(&text).expect("an answer");
    use octocode_core_contracts::gate::{GateDecisionClass as Class, GateNeed};
    match (answer.decision, answer.needs) {
        (Class::Allow, _) => "allow",
        (_, Some(GateNeed::Peers)) if !peers => "allow",
        (_, Some(GateNeed::Orchestrator)) if !orchestrator => "allow",
        (Class::Ask, _) => "ask",
        (Class::Refuse, _) => "refuse",
    }
}

#[test]
fn the_question_api_matches_the_golden_git_state_and_plan_cases() {
    let mut asked = 0;
    for case in golden_cases() {
        let facts = &case.facts;
        if case.decided_by.as_deref() == Some("permission") {
            continue;
        }
        let question = match case.step.as_str() {
            "git-state" => serde_json::json!({
                "family": "git-state", "tool": case.tool, "input": case.input,
                "facts": { "subagent": facts.subagent, "isolated": facts.main_tree.is_some(),
                           "peersKnown": facts.peers, "orchestratorKnown": false },
            }),
            "plan-mode"
                if case.tool != "bash" && case.input.pointer("/filter/command").is_none() =>
            {
                serde_json::json!({
                    "family": "plan-tool", "tool": case.tool, "input": case.input,
                    "facts": { "native": true, "mcpFeature": false, "mcpRead": false },
                })
            }
            _ => continue,
        };
        assert_eq!(
            answered(&question, facts.peers, false),
            case.decision,
            "{}",
            case.id
        );
        asked += 1;
    }
    assert!(asked > 400, "{asked} cases asked");
}

#[test]
fn every_corpus_case_is_well_formed() {
    let cases = load_cases();
    let mut seen = std::collections::BTreeSet::new();
    for case in &cases {
        assert!(seen.insert(case.id.as_str()), "duplicate id {}", case.id);
        assert!(
            matches!(case.decision.as_str(), "allow" | "ask" | "refuse"),
            "{}: unknown decision {}",
            case.id,
            case.decision
        );
        assert!(
            matches!(case.facts.mode.as_str(), "full" | "workspace" | "manual"),
            "{}: unknown mode {}",
            case.id,
            case.facts.mode
        );
        assert!(
            case.id
                .starts_with(&format!("{}.{}/", case.step, case.area))
        );
    }
    assert!(
        cases.len() > 300,
        "the corpus is breadth: {} cases",
        cases.len()
    );
}
