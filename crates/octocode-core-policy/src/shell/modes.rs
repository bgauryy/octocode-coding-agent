//! A shell command under a permission mode: its action class, the places it reads and writes and what each mode does
//! about them. The places are the ones the source policy reports (with its verdicts and its broad Bash allowance) and the
//! ones the command's parse finds: a write to Octocode's state or a curated memory file is refused in every mode; a write
//! outside the workspace, or to a file that runs in a later session, adds `file.outside`; a read the source policy reports
//! outside the workspace adds `read.outside`; a target no check can place adds the `shell.target` reason. What the
//! command itself does can add `shell.catastrophic` (`destructive.rs`) and `shell.publish` (`publish.rs`). Of the
//! classes found, the ones that ask in the mode join the dialog.

use super::classify::{Rule, mode_rule};
use super::destructive::danger_of;
use super::environment::with_environment;
use super::mutation::{home_spelling, shell_mutation};
use super::publish::publishes;
use super::stores::{
    changes_only_workspace, memory_file_refusal, runs_later, state_folder_refusal,
};
use crate::paths::{canonical_path, is_within, shell_path};
use crate::static_regex;
use octocode_core_contracts::gate::{
    ShellDetail, ShellModeFacts, ShellPlace, ShellPlaceKind, ShellSourceTarget,
};
use regex::Regex;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

const DYNAMIC_TARGET: &str = "dynamic file target";
const RELATIVE_AFTER_CD: &str = super::cwd::RELATIVE_AFTER_CD;
const UNPLACED: &str = "a relative path after a `cd` the check cannot follow";

/// Why a write is refused in every mode.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The path as the command spells it, and where it lands.
    StateFolder {
        shown: String,
        real: String,
    },
    MemoryFile {
        shown: String,
    },
}

/// What the command is and where it writes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ShellMode {
    pub(crate) refusal: Option<Refusal>,
    pub(crate) detail: ShellDetail,
    /// Every class that asks in this mode and is not covered by a grant, or a reason forces an ask.
    pub(crate) asks: bool,
}

/// `[…]` the places a command moves in and out of directories where a text scan cannot tell which runs.
fn unfollowable(command: &str) -> bool {
    if command.contains(['(', ')', '`']) || command.contains("||") {
        return true;
    }
    let chars: Vec<char> = command.chars().collect();
    for (at, c) in chars.iter().enumerate() {
        // `(?:^|[\s;&|])\{\s`
        if *c == '{'
            && chars.get(at + 1).is_some_and(|next| next.is_whitespace())
            && (at == 0
                || chars[at - 1].is_whitespace()
                || matches!(chars[at - 1], ';' | '&' | '|'))
        {
            return true;
        }
        // `(?<![&>])&(?![&>])`
        if *c == '&'
            && (at == 0 || !matches!(chars[at - 1], '&' | '>'))
            && !chars
                .get(at + 1)
                .is_some_and(|next| matches!(next, '&' | '>'))
        {
            return true;
        }
    }
    false
}

static CD_STATEMENT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"^\s*cd\s+([^\s$*?\[\\~'"<>-][^\s$*?\[\\'"<>]*)\s*$"#));
static SPLIT_WORDS: LazyLock<Regex> = LazyLock::new(|| static_regex(r#"[\s;&|()<>=`'"]+"#));
static STATEMENTS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"&&|;|\n"));

fn split_words(text: &str) -> Vec<String> {
    SPLIT_WORDS
        .split(text)
        .map(|word| home_spelling(word).unwrap_or_else(|| word.to_owned()))
        .collect()
}

/// The words of `command` by its text, each with the directory it runs in.
fn words_with_directory(command: &str, cwd: &str, home: &Path) -> Vec<(String, String)> {
    if unfollowable(command) {
        return split_words(command)
            .into_iter()
            .map(|word| (word, cwd.to_owned()))
            .collect();
    }
    let mut found = Vec::new();
    let mut dir = cwd.to_owned();
    for statement in STATEMENTS.split(command) {
        let operand = CD_STATEMENT
            .captures(statement)
            .and_then(|caps| caps.get(1))
            .map(|m| m.as_str().to_owned());
        if let Some(operand) = operand {
            let target = canonical_path(&shell_path(&dir, &operand, home));
            if target.is_dir() {
                dir = target.to_string_lossy().into_owned();
            }
            continue;
        }
        for word in split_words(statement) {
            found.push((word, dir.clone()));
        }
    }
    found
}

/// The first word of `command` (an operand, or the value a variable is set to) in Octocode's state folder or naming a
/// curated `MEMORY.md`, for a write the parse could not place.
fn state_folder_word(command: &str, facts: &ShellModeFacts, home: &Path) -> Option<String> {
    let state = canonical_path(Path::new(&facts.octocode_home));
    let canonical_home = canonical_path(home);
    for (word, dir) in words_with_directory(command, &facts.cwd, home) {
        if !word.contains(['/', '\\']) {
            continue;
        }
        let place = canonical_path(&shell_path(&dir, &word, home));
        if memory_file_refusal(facts, &place) || state_folder_refusal(facts, &place).is_some() {
            return Some(word);
        }
        // A folder on the way to it (`~/.octocode`), though not the home folder, which holds everything.
        if place != canonical_home
            && is_within(&place, &canonical_home)
            && is_within(&state, &place)
        {
            return Some(state.to_string_lossy().into_owned());
        }
    }
    None
}

/// One write the command makes, as the check sees it.
struct Target {
    raw: String,
    /// `uncertain`: the target names no known place.
    uncertain: Option<&'static str>,
}

/// How a target is treated: refusal, uncertain, or the class it needs.
enum Access {
    Refused(Refusal),
    Uncertain,
    Placed { outside: bool, protected: bool },
}

fn access(target: &Target, facts: &ShellModeFacts, home: &Path) -> Access {
    let spelled = match target.uncertain {
        None => Some(home_spelling(&target.raw).unwrap_or_else(|| target.raw.clone())),
        Some(DYNAMIC_TARGET) => home_spelling(&target.raw),
        Some(_) => None,
    };
    let Some(spelled) = spelled else {
        return Access::Uncertain;
    };
    let file = canonical_path(&shell_path(&facts.cwd, &spelled, home));
    if memory_file_refusal(facts, &file) {
        return Access::Refused(Refusal::MemoryFile {
            shown: target.raw.clone(),
        });
    }
    if let Some(real) = state_folder_refusal(facts, &file) {
        return Access::Refused(Refusal::StateFolder {
            shown: target.raw.clone(),
            real,
        });
    }
    let inside = facts
        .workspace
        .as_deref()
        .is_some_and(|root| changes_only_workspace(&file, Path::new(root)));
    let protected = inside
        && facts
            .workspace
            .as_deref()
            .is_some_and(|root| runs_later(&file, Path::new(root)));
    Access::Placed {
        outside: !inside || protected,
        protected,
    }
}

/// The path a place the source policy reports names, for a containment check: a write's home spelling (`~/x`,
/// `$HOME/x`, also when it is spelled with an expansion), else its literal path; none when no check can place it.
fn source_spelling(target: &ShellSourceTarget) -> Option<String> {
    if target.kind == ShellPlaceKind::Write
        && target
            .uncertain
            .as_deref()
            .is_none_or(|why| why == DYNAMIC_TARGET)
        && let Some(home) = home_spelling(&target.raw)
    {
        return Some(home);
    }
    if target.uncertain.is_some() {
        None
    } else {
        target.path.clone()
    }
}

/// How a place the source policy reports is treated: a write is refused as a command's write is (`access`); a read lies
/// outside unless it is in the workspace.
fn source_access(target: &ShellSourceTarget, facts: &ShellModeFacts, home: &Path) -> Access {
    let Some(spelled) = source_spelling(target) else {
        return Access::Uncertain;
    };
    if target.kind == ShellPlaceKind::Write {
        return access(
            &Target {
                raw: spelled,
                uncertain: None,
            },
            facts,
            home,
        )
        .shown_as(&target.raw);
    }
    let file = canonical_path(&shell_path(&facts.cwd, &spelled, home));
    let inside = facts
        .workspace
        .as_deref()
        .is_some_and(|root| is_within(&file, Path::new(root)));
    Access::Placed {
        outside: !inside,
        protected: false,
    }
}

impl Access {
    /// The same treatment, with a refusal naming the place as `raw` spells it.
    fn shown_as(self, raw: &str) -> Self {
        match self {
            Self::Refused(Refusal::StateFolder { real, .. }) => {
                Self::Refused(Refusal::StateFolder {
                    shown: raw.to_owned(),
                    real,
                })
            }
            Self::Refused(Refusal::MemoryFile { .. }) => Self::Refused(Refusal::MemoryFile {
                shown: raw.to_owned(),
            }),
            other => other,
        }
    }
}

/// Every place the command writes by its parse, minus the writes the source policy already reports.
fn command_targets(command: &str, facts: &ShellModeFacts, home: &Path) -> Vec<Target> {
    let effect = with_environment(&facts.env_names, facts.cd_path, || {
        shell_mutation(command, 0)
    });
    let key = |file: &str| canonical_path(&shell_path(&facts.cwd, file, home));
    let known: Vec<Option<String>> = facts
        .source_targets
        .iter()
        .filter(|target| target.kind == ShellPlaceKind::Write)
        .map(source_spelling)
        .collect();
    let mut seen: Vec<PathBuf> = known.iter().flatten().map(|file| key(file)).collect();
    let databases: Vec<String> = effect
        .databases
        .iter()
        .filter(|file| state_folder_refusal(facts, &key(file)).is_some())
        .cloned()
        .collect();
    // A reader's unread script (`sed -n "$l,+3p" $A/x`) spells no write target: a state-folder word it reads stays a read.
    let named = effect
        .uncertain_target
        .then(|| state_folder_word(command, facts, home))
        .flatten();
    let mut targets = Vec::new();
    for file in effect
        .writes
        .iter()
        .chain(&effect.areas)
        .chain(&databases)
        .chain(named.iter())
    {
        let at = key(file);
        if seen.contains(&at) {
            continue;
        }
        seen.push(at);
        targets.push(Target {
            raw: file.clone(),
            uncertain: None,
        });
    }
    if effect.uncertain && !known.iter().any(Option::is_none) {
        let because = effect.uncertain_because.clone();
        targets.push(Target {
            uncertain: Some(if because.is_none() && effect.after_directory_change {
                RELATIVE_AFTER_CD
            } else {
                DYNAMIC_TARGET
            }),
            raw: because.unwrap_or_else(|| UNPLACED.to_owned()),
        });
    }
    targets
}

static POWERSHELL_HOST: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r#"(?i)(?:^|[\s;|&(`'"\\/])(?:powershell|pwsh)(?:\.exe)?[\s'"]"#)
});
static POWERSHELL_FLAG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"(?i)(?:^|\s)-(e[a-z]*)(?:[\s:'"]|$)"#));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*CD_STATEMENT,
        &*SPLIT_WORDS,
        &*STATEMENTS,
        &*POWERSHELL_HOST,
        &*POWERSHELL_FLAG,
    );
}

/// A PowerShell host run with an encoded script (`-EncodedCommand`, `-enc`, `-e`: any prefix of the name from `-e`). The
/// script is opaque and may print a stored secret: the credential family asks about it (`credential.read`,
/// `credential.rs`).
pub(crate) fn encoded_powershell(command: &str) -> bool {
    let Some(found) = POWERSHELL_HOST.find(command) else {
        return false;
    };
    POWERSHELL_FLAG
        .captures_iter(&command[found.start()..])
        .any(|caps| {
            caps.get(1)
                .is_some_and(|name| "encodedcommand".starts_with(&name.as_str().to_lowercase()))
        })
}

fn covered(facts: &ShellModeFacts, class: &str) -> bool {
    mode_rule(&facts.mode, class) == Rule::Allow || facts.grants.iter().any(|grant| grant == class)
}

/// What the places of a shell call add, before the mode is applied.
struct Found {
    refusal: Option<Refusal>,
    /// The classes the places add, in the order they are found (repeats possible).
    classes: Vec<&'static str>,
    /// A place no check can place forces the `shell.target` reason.
    unplaced: bool,
    places: Vec<ShellPlace>,
}

/// The places the source policy reports, then the ones the command writes, and what each adds. The source policy's broad
/// Bash allowance covers a place it allows unless a later session loads it, and a target spelled with an expansion.
fn targets_found(
    tool: &str,
    input: &Value,
    command: &str,
    facts: &ShellModeFacts,
    home: &Path,
) -> Found {
    let broad = facts.broad_allowance;
    let mut found = Found {
        refusal: None,
        classes: Vec::new(),
        unplaced: false,
        places: Vec::new(),
    };
    for target in &facts.source_targets {
        found.places.push(ShellPlace {
            kind: target.kind,
            raw: target.raw.clone(),
        });
        match source_access(target, facts, home) {
            Access::Refused(refused) => {
                found.refusal = Some(refused);
                return found;
            }
            Access::Uncertain => {
                if !(broad && target.uncertain.as_deref() == Some(DYNAMIC_TARGET)) {
                    found.unplaced = true;
                }
            }
            Access::Placed { outside, protected } => {
                if outside && (!target.allowed || protected) && !(broad && !protected) {
                    found.classes.push(match target.kind {
                        ShellPlaceKind::Read => "read.outside",
                        ShellPlaceKind::Write => "file.outside",
                    });
                }
            }
        }
    }
    // Only a `bash` call is read for its write targets (a PowerShell line is not parsed as bash).
    let writes = tool == "bash" && input.get("type").and_then(Value::as_str) != Some("powershell");
    if !writes {
        return found;
    }
    let (mut unplaced, mut dynamic, mut outside, mut protected) = (false, false, false, false);
    for target in command_targets(command, facts, home) {
        match access(&target, facts, home) {
            Access::Refused(refused) => {
                found.refusal = Some(refused);
                return found;
            }
            Access::Uncertain => {
                unplaced = true;
                dynamic = target.uncertain == Some(DYNAMIC_TARGET);
            }
            Access::Placed {
                outside: out,
                protected: loaded,
            } => {
                outside |= out;
                protected |= loaded;
            }
        }
        found.places.push(ShellPlace {
            kind: ShellPlaceKind::Write,
            raw: target.raw,
        });
    }
    found.unplaced |= unplaced && !(broad && dynamic);
    if outside && !(broad && !protected) {
        found.classes.push("file.outside");
    }
    found
}

/// What the call is, where it writes and what the mode does about it. `input` is the tool input (`{ command }`).
pub(crate) fn shell_mode(tool: &str, input: &Value, facts: &ShellModeFacts) -> ShellMode {
    let command = input.get("command").and_then(Value::as_str).unwrap_or("");
    let home = Path::new(&facts.home);
    let danger = danger_of(
        command,
        Some(&facts.cwd),
        &facts.home,
        facts.own_worktree.as_deref(),
        facts.workspace.as_deref(),
    );
    let destructive = danger.is_some();
    let unsandboxed = input.get("sandbox") == Some(&Value::Bool(false)) && facts.command_sandbox;
    let action = if unsandboxed {
        "shell.unsandboxed"
    } else if destructive {
        "shell.destructive"
    } else {
        "shell"
    };
    let mut detail = ShellDetail {
        action: action.to_owned(),
        destructive,
        ..ShellDetail::default()
    };
    let found = targets_found(tool, input, command, facts, home);
    let refusal = found.refusal;
    let own = [
        (
            danger.is_some_and(|danger| danger.catastrophic),
            "shell.catastrophic",
        ),
        (publishes(command), "shell.publish"),
    ];
    let own = own
        .into_iter()
        .filter_map(|(is, class)| is.then_some(class));
    for class in own.chain(found.classes) {
        if !detail.classes.iter().any(|each| each == class) {
            detail.classes.push(class.to_owned());
        }
    }
    if found.unplaced {
        detail.reasons.push("shell.target".to_owned());
    }
    detail.places = found.places;
    // Only a class that asks in this mode joins the dialog: one that is allowed anyway must not take its session answer away.
    detail.asks = detail
        .classes
        .iter()
        .filter(|class| mode_rule(&facts.mode, class) == Rule::Ask)
        .cloned()
        .collect();
    let mut classes = vec![action];
    if unsandboxed && destructive {
        classes.push("shell.destructive");
    }
    classes.extend(detail.classes.iter().map(String::as_str));
    // `reasonAsks`: the reason asks in manual and workspace, and `bypass` is never asked.
    let forced =
        !detail.reasons.is_empty() && matches!(facts.mode.as_str(), "manual" | "workspace");
    let encoded =
        matches!(facts.mode.as_str(), "manual" | "workspace") && encoded_powershell(command);
    let asks = forced || encoded || !classes.iter().all(|class| covered(facts, class));
    ShellMode {
        refusal,
        detail,
        asks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use octocode_core_contracts::gate::{MemoryFiles, StateStores};
    use serde_json::json;

    fn facts(root: &Path, mode: &str) -> ShellModeFacts {
        let text = |path: PathBuf| path.to_string_lossy().into_owned();
        let home = root.join("home");
        let repo = root.join("repo");
        ShellModeFacts {
            mode: mode.to_owned(),
            grants: Vec::new(),
            cwd: text(repo.clone()),
            home: text(home.clone()),
            command_sandbox: false,
            workspace: Some(text(repo.clone())),
            own_worktree: None,
            octocode_home: text(home.join(".octocode/octocodecode")),
            stores: StateStores {
                homes: vec![text(home.join(".octocode/octocodecode"))],
                always: vec![text(home.join(".octocode/agent"))],
                scratch: vec![text(home.join(".octocode/agent"))],
            },
            memory: MemoryFiles {
                global_file: text(home.join(".octocode/octocodecode/MEMORY.md")),
                workspace_file: text(repo.join(".octocode/agent/MEMORY.md")),
                workspace_root: text(repo),
                subagent: false,
            },
            source_targets: Vec::new(),
            broad_allowance: false,
            env_names: vec!["HOME".to_owned(), "PATH".to_owned()],
            cd_path: false,
        }
    }

    fn layout() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let root = std::fs::canonicalize(dir.path()).expect("a real folder");
        for sub in [
            "home/.octocode/octocodecode",
            "home/.octocode/agent",
            "repo/src",
            "repo/.git",
            "outside",
        ] {
            std::fs::create_dir_all(root.join(sub)).expect("make a folder");
        }
        std::fs::write(root.join("repo/src/a.ts"), "x").expect("a file");
        (dir, root)
    }

    fn judged(root: &Path, mode: &str, command: &str) -> ShellMode {
        shell_mode("bash", &json!({ "command": command }), &facts(root, mode))
    }

    #[test]
    fn a_write_inside_the_workspace_asks_no_more_than_the_shell_class() {
        let (_dir, root) = layout();
        let found = judged(&root, "workspace", "echo x > notes.txt");
        assert!(!found.asks, "{found:?}");
        assert_eq!(found.detail.classes, Vec::<String>::new());
        assert!(judged(&root, "manual", "echo x > notes.txt").asks);
    }

    #[test]
    fn a_write_outside_the_workspace_or_to_a_file_that_runs_later_adds_file_outside() {
        let (_dir, root) = layout();
        let outside = format!("echo x > {}/outside/x", root.display());
        let found = judged(&root, "workspace", &outside);
        assert_eq!(found.detail.classes, vec!["file.outside".to_owned()]);
        assert!(found.asks);
        assert!(!judged(&root, "full", &outside).asks);
        for later in [
            "echo x > .git/hooks/pre-commit",
            "echo x > .husky/pre-commit",
            "echo x > AGENTS.md",
            "echo x > .octocode/settings.json",
        ] {
            assert!(judged(&root, "workspace", later).asks, "{later}");
        }
        assert!(!judged(&root, "workspace", "echo x > .octocode/agent/tmp/x").asks);
    }

    #[test]
    fn a_hard_link_to_a_file_elsewhere_is_not_a_workspace_change() {
        let (_dir, root) = layout();
        std::fs::write(root.join("outside/shared"), "x").expect("a file");
        std::fs::hard_link(root.join("outside/shared"), root.join("repo/linked")).expect("a link");
        assert!(judged(&root, "workspace", "echo x > linked").asks);
        assert!(!judged(&root, "workspace", "echo x > src/a.ts").asks);
    }

    #[test]
    fn octocodes_state_and_memory_files_are_refused_in_every_mode() {
        let (_dir, root) = layout();
        for mode in ["manual", "workspace", "full", "bypass"] {
            let state = judged(
                &root,
                mode,
                &format!(
                    "echo x > {}/home/.octocode/octocodecode/auth.json",
                    root.display()
                ),
            );
            assert!(
                matches!(state.refusal, Some(Refusal::StateFolder { .. })),
                "{mode} {state:?}"
            );
            let memory = judged(&root, mode, "echo x > .octocode/agent/MEMORY.md");
            assert!(
                matches!(memory.refusal, Some(Refusal::MemoryFile { .. })),
                "{mode} {memory:?}"
            );
        }
    }

    #[test]
    fn a_relative_write_after_a_cd_resolves_from_the_folder_it_moved_to() {
        let (_dir, root) = layout();
        // The checkout sits two levels under the home folder, whose `.octocode/agent` is state.
        let repo = root.join("home/work/repo");
        std::fs::create_dir_all(repo.join("pkg")).expect("a package folder");
        let mut at = facts(&root, "workspace");
        at.cwd = repo.to_string_lossy().into_owned();
        at.workspace = Some(at.cwd.clone());
        let judge = |command: &str| shell_mode("bash", &json!({ "command": command }), &at);
        // `pkg/../..` is `home/work`: its `.octocode/agent` is the checkout's parent's, not the home's.
        for command in [
            "cd pkg && echo x > ../../.octocode/agent/w/a.md",
            "cd pkg && cat >> ../../.octocode/agent/w/a.md <<'EOF'\nbody\nEOF",
            "cd pkg && cp a.md ../../.octocode/agent/w/a.md",
            "cd pkg && mkdir -p ../../.octocode/agent/w && echo x > ../../.octocode/agent/w/a.md",
            "cd pkg && rg x ../../.octocode/agent/w/a.md | tee ../../.octocode/agent/w/b.md",
            "cd ./pkg && echo x >> ../../.octocode/agent/w/a.md",
            "cd pkg && sed -n 1,3p ../../.octocode/agent/w/a.md > ../../.octocode/agent/w/o.md",
            "cd pkg && python3 -c 1 ../../.octocode/agent/w/a.md",
            "cd pkg && for f in a b; do echo x >> ../../.octocode/agent/w/$f.md; done",
        ] {
            let found = judge(command);
            assert!(
                !matches!(found.refusal, Some(Refusal::StateFolder { .. })),
                "{command}: {found:?}"
            );
        }
        let moved = judge("cd pkg && echo x > ../../.octocode/agent/w/a.md");
        assert!(
            !matches!(moved.refusal, Some(Refusal::StateFolder { .. })),
            "{moved:?}"
        );
        // A `cd` joined by `;` may have failed, leaving the write where the home folder's state is: refused.
        let unjoined = judge("cd pkg; echo x > ../../.octocode/agent/w/a.md");
        assert!(
            matches!(unjoined.refusal, Some(Refusal::StateFolder { .. })),
            "{unjoined:?}"
        );
        // Without the cd the same spelling reaches the home folder's state: still refused.
        let direct = judge("echo x > ../../.octocode/agent/w/a.md");
        assert!(
            matches!(direct.refusal, Some(Refusal::StateFolder { .. })),
            "{direct:?}"
        );
    }

    #[test]
    fn reading_the_state_folder_through_a_variable_runs_and_writing_it_stays_refused() {
        let (_dir, root) = layout();
        let archive = format!(
            "{}/home/.octocode/agent/sessions/s1/archive",
            root.display()
        );
        for read in [
            format!(
                "A={archive}; for l in 9 14; do sed -n \"$l,$((l+3))p\" $A/2-e.md | cut -c1-2500; done; rg -n 'stormy' $A/2-e.md | cut -c1-200 | tail -15"
            ),
            format!(
                "A={archive}; sed -n 45,70p $A/SESSION.md | cut -c1-400; rg -n -o '.{{0,120}}RFC.{{0,120}}' $A | head"
            ),
        ] {
            let found = judged(&root, "workspace", &read);
            assert!(found.refusal.is_none(), "{read} {found:?}");
        }
        for write in [
            format!("A={archive}; sed -n 1p $A/2-e.md > $A/out.md"),
            format!("A={archive}; cp notes.md $A/x.md"),
            format!(
                "A={archive}; for l in 9; do sed -n \"$l,$((l+3))p\" $A/2-e.md; done > $A/out.md"
            ),
        ] {
            let found = judged(&root, "workspace", &write);
            assert!(
                matches!(found.refusal, Some(Refusal::StateFolder { .. })),
                "{write} {found:?}"
            );
        }
    }

    #[test]
    fn a_target_the_check_cannot_place_asks_in_workspace_and_not_in_full() {
        let (_dir, root) = layout();
        let found = judged(&root, "workspace", "echo x > $UNKNOWN/y");
        assert_eq!(found.detail.reasons, vec!["shell.target".to_owned()]);
        assert!(found.asks);
        assert!(!judged(&root, "full", "echo x > $UNKNOWN/y").asks);
    }

    #[test]
    fn a_destructive_command_asks_in_workspace_only_when_it_reaches_a_protected_place() {
        let (_dir, root) = layout();
        assert!(!judged(&root, "workspace", "rm -rf ./dist").asks);
        assert!(!judged(&root, "workspace", "find src -delete").asks);
        assert!(judged(&root, "workspace", "find . -delete").asks);
        assert!(judged(&root, "workspace", "rm -rf /").asks);
        assert_eq!(
            judged(&root, "workspace", "git reset --hard").detail.action,
            "shell.destructive"
        );
    }

    #[test]
    fn a_catastrophic_command_keeps_the_destructive_action_and_asks_in_every_mode_but_bypass() {
        let (_dir, root) = layout();
        for command in ["rm -rf ~", "rm -rf .", "find . -delete"] {
            for mode in ["manual", "workspace", "full"] {
                let found = judged(&root, mode, command);
                assert_eq!(found.detail.action, "shell.destructive");
                assert!(found.asks, "{mode}: {command}");
                assert!(
                    found.detail.asks.contains(&"shell.catastrophic".to_owned()),
                    "{mode}: {command}"
                );
            }
            let bypass = judged(&root, "bypass", command);
            assert!(!bypass.asks && bypass.detail.asks.is_empty(), "{command}");
        }
        for command in ["rm -rf dist", "git reset --hard", "chmod -R u+w ."] {
            assert!(!judged(&root, "full", command).asks, "{command}");
        }
    }

    #[test]
    fn publishing_asks_in_workspace_and_runs_in_full() {
        let (_dir, root) = layout();
        let found = judged(&root, "workspace", "npm publish");
        assert_eq!(found.detail.action, "shell");
        assert_eq!(found.detail.asks, vec!["shell.publish".to_owned()]);
        assert!(found.asks);
        assert!(!judged(&root, "full", "npm publish").asks);
        assert!(!judged(&root, "workspace", "npm publish --dry-run").asks);
    }

    /// One call the TypeScript check answered before the decision moved (`fixtures/shell-targets.json`): the question the
    /// host sends now, and the refusal sentence or the reasons, extra classes and dialog lines the call gained then.
    #[derive(serde::Deserialize)]
    struct Recorded {
        question: Value,
        recorded: Value,
    }

    /// The folders the answers were recorded in: a workspace with a hard link out of it and a link to its parent.
    fn recorded_layout() -> Result<(tempfile::TempDir, String), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = std::fs::canonicalize(dir.path())?;
        for sub in [
            "home/.octocode/octocodecode",
            "work/.git/hooks",
            "work/sub",
            "work/.octocode/agent",
            "nows",
        ] {
            std::fs::create_dir_all(root.join(sub))?;
        }
        std::fs::write(root.join("work/sub/in.txt"), "x")?;
        std::fs::write(root.join("out.txt"), "x")?;
        std::fs::hard_link(root.join("out.txt"), root.join("work/hl"))?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("work/up"))?;
        let text = root.to_string_lossy().into_owned();
        Ok((dir, text))
    }

    /// What the answer adds to the call, in the recording's terms: the reasons, the classes, the classes that join the
    /// dialog and the dialog's place lines (both only when a class is added). The TypeScript test checks the wording.
    fn added(shell: &Value) -> Value {
        let classes = shell["classes"].clone();
        let some = classes.as_array().is_some_and(|all| !all.is_empty());
        let places: Vec<Value> = shell["places"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|place| {
                Value::String(format!(
                    "{} {}",
                    place["kind"].as_str().unwrap_or(""),
                    place["raw"].as_str().unwrap_or("")
                ))
            })
            .collect();
        json!({
            "reasons": shell["reasons"],
            "classes": classes,
            "also": if some { shell["asks"].clone() } else { json!([]) },
            "what": if some { json!(places) } else { json!([]) },
        })
    }

    /// The rule the TypeScript check applied before it moved, replayed: every recorded call must come out the same.
    #[test]
    fn the_shell_targets_answer_as_the_typescript_check_recorded()
    -> Result<(), Box<dyn std::error::Error>> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/shell-targets.json");
        let cases: Vec<Recorded> = serde_json::from_str(&std::fs::read_to_string(path)?)?;
        let (_dir, root) = recorded_layout()?;
        let mut differ = Vec::new();
        for case in &cases {
            let question = case.question.to_string().replace("{ROOT}", &root);
            let answer: Value = serde_json::from_str(&crate::gate_question::decide(&question)?)?;
            let old: Value =
                serde_json::from_str(&case.recorded.to_string().replace("{ROOT}", &root))?;
            let same = match old["refusal"].as_str() {
                Some(sentence) => {
                    let params = &answer["params"];
                    answer["decision"] == "refuse"
                        && sentence.starts_with(params["shown"].as_str().unwrap_or("\0"))
                        && params["real"]
                            .as_str()
                            .is_none_or(|real| sentence.contains(real))
                }
                None => {
                    let mut expected = old.clone();
                    if let Some(fields) = expected.as_object_mut() {
                        fields.remove("reason");
                    }
                    answer["decision"] != "refuse" && added(&answer["shell"]) == expected
                }
            };
            if !same {
                differ.push(format!(
                    "{}: got {answer}, recorded {old}",
                    case.question["facts"]["sourceTargets"]
                ));
            }
        }
        assert!(cases.len() > 700, "too few recorded cases");
        assert!(
            differ.is_empty(),
            "{} of {} differ:\n{}",
            differ.len(),
            cases.len(),
            differ[..differ.len().min(5)].join("\n")
        );
        Ok(())
    }
}
