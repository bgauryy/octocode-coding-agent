//! A shell command under a permission mode: its action class, the places it writes and what each mode does about them.
//! Ports `permission/shell/write-targets.ts` (`commandWriteTargets`), `permission/file-access.ts` (`shellTargetAccess`),
//! the shell branch of `permission/gate/classify.ts` and the rule application of `permission/ask/check.ts`: a write to
//! Octocode's state or a curated memory file is refused in every mode; a write outside the workspace, or to a file that
//! runs in a later session, adds `file.outside`; a write the parse cannot place adds the `shell.target` reason.

use super::classify::{Rule, mode_rule};
use super::destructive::catastrophic;
use super::environment::with_environment;
use super::mutation::{home_spelling, shell_mutation};
use super::stores::{
    changes_only_workspace, memory_file_refusal, runs_later, state_folder_refusal,
};
use crate::paths::{canonical_path, is_within, shell_path};
use octocode_core_contracts::gate::{ShellDetail, ShellModeFacts};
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

static CD_STATEMENT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"^\s*cd\s+([^\s$*?\[\\~'"<>-][^\s$*?\[\\'"<>]*)\s*$"#).ok());
static SPLIT_WORDS: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"[\s;&|()<>=`'"]+"#).ok());
static STATEMENTS: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"&&|;|\n").ok());

fn split_words(text: &str) -> Vec<String> {
    let Some(re) = SPLIT_WORDS.as_ref() else {
        return vec![text.to_owned()];
    };
    re.split(text)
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
    let statements: Vec<&str> = STATEMENTS
        .as_ref()
        .map_or_else(|| vec![command], |re| re.split(command).collect());
    for statement in statements {
        let operand = CD_STATEMENT
            .as_ref()
            .and_then(|re| re.captures(statement))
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

/// Every place the command writes by its parse, minus the ones the source policy already reports.
fn command_targets(command: &str, facts: &ShellModeFacts, home: &Path) -> Vec<Target> {
    let effect = with_environment(&facts.env_names, facts.cd_path, || {
        shell_mutation(command, 0)
    });
    let key = |file: &str| canonical_path(&shell_path(&facts.cwd, file, home));
    let mut seen: Vec<PathBuf> = facts.known.iter().flatten().map(|file| key(file)).collect();
    let databases: Vec<String> = effect
        .databases
        .iter()
        .filter(|file| state_folder_refusal(facts, &key(file)).is_some())
        .cloned()
        .collect();
    let named = effect
        .uncertain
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
    if effect.uncertain && !facts.known.iter().any(Option::is_none) {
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

static POWERSHELL_HOST: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:^|[\s;|&(`'"\\/])(?:powershell|pwsh)(?:\.exe)?[\s'"]"#).ok()
});
static POWERSHELL_FLAG: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?i)(?:^|\s)-(e[a-z]*)(?:[\s:'"]|$)"#).ok());

/// A PowerShell host run with an encoded script (`-EncodedCommand`, `-enc`, `-e`: any prefix of the name from `-e`). The
/// script is opaque and may print a stored secret: TypeScript's credential check asks about it (`credential.read`), and
/// this reading keeps that ask while the credential family is still TypeScript's.
pub(crate) fn encoded_powershell(command: &str) -> bool {
    let (Some(host), Some(flag)) = (POWERSHELL_HOST.as_ref(), POWERSHELL_FLAG.as_ref()) else {
        return false;
    };
    let Some(found) = host.find(command) else {
        return false;
    };
    flag.captures_iter(&command[found.start()..]).any(|caps| {
        caps.get(1)
            .is_some_and(|name| "encodedcommand".starts_with(&name.as_str().to_lowercase()))
    })
}

fn covered(facts: &ShellModeFacts, class: &str) -> bool {
    mode_rule(&facts.mode, class) == Rule::Allow || facts.grants.iter().any(|grant| grant == class)
}

/// What the call is, where it writes and what the mode does about it. `input` is the tool input (`{ command }`).
pub(crate) fn shell_mode(tool: &str, input: &Value, facts: &ShellModeFacts) -> ShellMode {
    let command = input.get("command").and_then(Value::as_str).unwrap_or("");
    let home = Path::new(&facts.home);
    let destructive = catastrophic(
        command,
        &facts.cwd,
        &facts.home,
        facts.own_worktree.as_deref(),
    );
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
    let mut refusal = None;
    // Only a `bash` call is read for its write targets (a PowerShell line is not parsed as bash).
    let writes = tool == "bash" && input.get("type").and_then(Value::as_str) != Some("powershell");
    let targets = if writes {
        command_targets(command, facts, home)
    } else {
        Vec::new()
    };
    for target in targets {
        match access(&target, facts, home) {
            Access::Refused(found) => {
                refusal = Some(found);
                break;
            }
            Access::Uncertain => {
                detail.dynamic = target.uncertain == Some(DYNAMIC_TARGET);
                if !detail.reasons.iter().any(|reason| reason == "shell.target") {
                    detail.reasons.push("shell.target".to_owned());
                }
            }
            Access::Placed { outside, protected } => {
                detail.protected |= protected;
                if outside && !detail.classes.iter().any(|class| class == "file.outside") {
                    detail.classes.push("file.outside".to_owned());
                }
            }
        }
        detail.targets.push(target.raw);
    }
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
            known: Vec::new(),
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
        assert!(!judged(&root, "workspace", "find . -delete").asks);
        assert!(judged(&root, "workspace", "rm -rf /").asks);
        assert_eq!(
            judged(&root, "workspace", "git reset --hard").detail.action,
            "shell.destructive"
        );
    }
}
