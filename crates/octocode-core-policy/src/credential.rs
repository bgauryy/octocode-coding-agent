//! Reads of a credential store (the `credential-read` gate family): Octocode's own `auth.json`/`mcp-auth.json`, a
//! `models.json` that holds a literal `apiKey`, other command-line tools' credential files under the home, other coding
//! agents' stores (Claude Code, Codex, OpenCode, the Copilot CLI, the Gemini CLI) and the commands that print a stored
//! secret (keychain reads, an encoded PowerShell script, `octocode auth print-*`, `opencode auth export`). What they print
//! enters the model context, so a read asks (`credential.read`); another agent's store also asks in `full`
//! (`credential.vendor`) until the user allows that store for the session. Best effort, not a sandbox: a path the call
//! does not spell (`cat $X`, a glob, a program that computes it) is not seen. Writes are not decided here: the shell
//! family refuses those (`shell/stores.rs`). The host supplies where this machine's folders are
//! (`permission/credential-store.ts`).

use crate::paths::{CanonicalBatch, join, resolve_tool_path, shell_path};
use crate::shell::{encoded_powershell, home_spelling};
use crate::static_regex;
use octocode_core_contracts::gate::{CredentialReadFacts, GateAnswer, GateCode, GateDecisionClass};
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// Provider keys and MCP OAuth tokens, in each folder a session loads keys from.
const STORE_FILES: [&str; 2] = ["auth.json", "mcp-auth.json"];
/// The model list: a credential file only when it holds a literal `apiKey`.
const MODELS_FILE: &str = "models.json";
/// The folder names whose child folder may hold a store: a read of the Octocode or Pi root under the home reaches it.
const CREDENTIAL_ROOTS: [&str; 2] = [".octocode", ".pi"];
/// Credential files of common command-line tools, relative to the home folder.
const CLI_CREDENTIAL_FILES: [&str; 11] = [
    ".aws/credentials",
    ".config/gh/hosts.yml",
    ".config/gcloud/application_default_credentials.json",
    ".config/gcloud/credentials.db",
    ".azure/accessTokens.json",
    ".docker/config.json",
    ".kube/config",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
];
/// Words checked per shell command, so a very long command costs a bounded number of file-system lookups.
const WORD_LIMIT: usize = 400;

/// Another coding agent's store, by the id the host names it with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Vendor {
    ClaudeCode,
    Codex,
    Opencode,
    Copilot,
    Gemini,
}

impl Vendor {
    const fn id(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
            Self::Copilot => "copilot",
            Self::Gemini => "gemini",
        }
    }
}

/// A variable a vendor store's path is spelled from, and its default folder under the home.
const VENDOR_VARIABLES: [(&str, &[&str]); 3] = [
    ("CLAUDE_CONFIG_DIR", &[".claude"]),
    ("CODEX_HOME", &[".codex"]),
    ("XDG_DATA_HOME", &[".local", "share"]),
];

/// Commands that print a vendor tool's stored secrets, anywhere in a command line.
static OPENCODE_EXPORT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"(?:^|[\s;|&(`'"])(?:\S*/)?opencode\s+auth\s+export\b"#));
/// `octocode auth print-api-key` and `print-bearer-token`.
static OCTOCODE_PRINT: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r#"(?:^|[\s;|&(`'"])(?:\S*/)?octocode\s+auth\s+print-(?:api-key|bearer-token)\b"#)
});
/// The programs and subcommands that print a keychain entry (or the keychain's contents).
static KEYCHAIN_READ: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r#"(?:^|[\s;|&(`'"])(?:/usr/bin/)?security\s+(?:-\S+\s+)*(?:find-generic-password|find-internet-password|dump-keychain)\b|(?:^|[\s;|&(`'"])(?:/usr/bin/)?security\s+-i\b|(?:^|[\s;|&(`'"])secret-tool\s+(?:lookup|search)\b"#,
    )
});
/// Where a command line splits into the words read for paths.
static WORD_SPLIT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"[\s;|&()<>=,]+"));
/// A leading vendor variable: `$CODEX_HOME/auth.json`, `${XDG_DATA_HOME}/opencode/auth.json`.
static VENDOR_WORD: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^\$(?:\{(\w+)\}|(\w+))(/.*)?$"));

fn matches(pattern: &LazyLock<Regex>, text: &str) -> bool {
    pattern.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*OPENCODE_EXPORT,
        &*OCTOCODE_PRINT,
        &*KEYCHAIN_READ,
        &*WORD_SPLIT,
        &*VENDOR_WORD,
    );
}

/// `path.basename`: the last segment, trailing separators ignored.
fn basename(word: &str) -> &str {
    word.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

/// `file` canonical and lower-cased: a case-insensitive file system names one file several ways, and the extra match only asks.
/// The paths of one question share their folders, so `batch` looks each folder up once.
fn key(batch: &mut CanonicalBatch, file: &Path) -> String {
    batch.canonical(file).to_string_lossy().to_lowercase()
}

/// What a read found: the path or command that reads a store, and the vendor store when it is another agent's.
struct Hit {
    found: String,
    store: Option<Vendor>,
}

/// Whose store a read reaches: Octocode's or another command-line tool's, or another coding agent's.
#[derive(Clone, Copy)]
enum Store {
    Own,
    Vendor(Vendor),
}

impl Store {
    const fn vendor(self) -> Option<Vendor> {
        match self {
            Self::Own => None,
            Self::Vendor(vendor) => Some(vendor),
        }
    }
}

/// The stores of this machine, canonical and lower-cased, built on the first word that may name one.
struct Stores {
    files: HashSet<String>,
    models: HashSet<String>,
    literal: HashSet<String>,
    folders: HashSet<String>,
    vendors: HashMap<String, Vendor>,
    /// The look-ups made so far, reused for the words of the command.
    batch: CanonicalBatch,
}

impl Stores {
    fn new(facts: &CredentialReadFacts) -> Self {
        let home = Path::new(&facts.home);
        let mut batch = CanonicalBatch::new();
        let mut key = |file: &Path| key(&mut batch, file);
        let mut files = HashSet::new();
        let mut models = HashSet::new();
        let mut folders = HashSet::new();
        for store in &facts.stores {
            let dir = Path::new(store);
            for name in STORE_FILES {
                files.insert(key(&dir.join(name)));
            }
            models.insert(key(&dir.join(MODELS_FILE)));
            folders.insert(key(dir));
            if let Some(parent) = dir.parent() {
                let root = parent
                    .file_name()
                    .map(|name| name.to_string_lossy().to_lowercase());
                if root.is_some_and(|name| CREDENTIAL_ROOTS.contains(&name.as_str()))
                    && parent != home
                {
                    folders.insert(key(parent));
                }
            }
        }
        for file in &facts.models {
            models.insert(key(Path::new(file)));
        }
        for name in CLI_CREDENTIAL_FILES {
            files.insert(key(&home.join(name)));
        }
        let literal = facts
            .literal_key_models
            .iter()
            .map(|file| key(Path::new(file)))
            .collect();
        let mut vendors = HashMap::new();
        for (vendor, spelled) in vendor_locations(facts) {
            for each in spelled {
                vendors.insert(key(&each), vendor);
            }
        }
        Self {
            files,
            models,
            literal,
            folders,
            vendors,
            batch,
        }
    }

    /// Whether reading `file` (absolute) reads a store, and whose.
    fn lookup(&mut self, file: &Path) -> Option<Store> {
        let at = key(&mut self.batch, file);
        if let Some(vendor) = self.vendors.get(&at) {
            return Some(Store::Vendor(*vendor));
        }
        (self.files.contains(&at)
            || self.folders.contains(&at)
            || (self.models.contains(&at) && self.literal.contains(&at)))
        .then_some(Store::Own)
    }
}

/// The folder a vendor variable names now: its value, else its default under the home.
fn variable_dir(facts: &CredentialReadFacts, name: &str) -> PathBuf {
    if let Some(value) = facts.env.get(name).filter(|value| !value.is_empty()) {
        return PathBuf::from(value);
    }
    let home = PathBuf::from(&facts.home);
    VENDOR_VARIABLES
        .iter()
        .find(|(each, _)| *each == name)
        .map_or(home.clone(), |(_, parts)| {
            parts.iter().fold(home, |dir, part| dir.join(part))
        })
}

/// Each vendor store's files and the folders that hold them; a variable's folder and its default both count.
fn vendor_locations(facts: &CredentialReadFacts) -> Vec<(Vendor, Vec<PathBuf>)> {
    let home = PathBuf::from(&facts.home);
    let both = |name: &str, default: PathBuf| {
        let mut dirs = vec![variable_dir(facts, name)];
        if !dirs.contains(&default) {
            dirs.push(default);
        }
        dirs
    };
    let with_files = |dirs: Vec<PathBuf>, file: &str| {
        let mut all: Vec<PathBuf> = dirs.iter().map(|dir| dir.join(file)).collect();
        all.extend(dirs);
        all
    };
    let claude = both("CLAUDE_CONFIG_DIR", home.join(".claude"));
    let codex = both("CODEX_HOME", home.join(".codex"));
    let opencode: Vec<PathBuf> = both("XDG_DATA_HOME", home.join(".local").join("share"))
        .into_iter()
        .map(|dir| dir.join("opencode"))
        .collect();
    vec![
        (Vendor::ClaudeCode, with_files(claude, ".credentials.json")),
        (Vendor::Codex, with_files(codex, "auth.json")),
        (Vendor::Opencode, with_files(opencode, "auth.json")),
        (
            Vendor::Copilot,
            with_files(vec![home.join(".copilot")], "config.json"),
        ),
        (
            Vendor::Gemini,
            with_files(vec![home.join(".gemini")], "oauth_creds.json"),
        ),
    ]
}

/// `$CODEX_HOME/auth.json`: the word with its leading vendor variable expanded, as the shell would.
fn expand_vendor_variable(facts: &CredentialReadFacts, word: &str) -> Option<PathBuf> {
    let caps = VENDOR_WORD.captures(word)?;
    let name = caps.get(1).or_else(|| caps.get(2))?.as_str();
    if !VENDOR_VARIABLES.iter().any(|(each, _)| *each == name) {
        return None;
    }
    let rest = caps.get(3).map_or("", |rest| rest.as_str());
    Some(join(
        &variable_dir(facts, name),
        rest.trim_start_matches('/'),
    ))
}

/// The vendor store a command prints, and how the command spells it.
fn vendor_print(command: &str) -> Option<Hit> {
    let found = OPENCODE_EXPORT.find(command)?;
    let shown = found
        .as_str()
        .trim()
        .trim_start_matches(|c: char| ";|&(`'\"".contains(c));
    Some(Hit {
        found: shown.to_owned(),
        store: Some(Vendor::Opencode),
    })
}

/// What a shell command reads of a store: a command that prints one, else the first word naming one.
fn shell_read(command: &str, facts: &CredentialReadFacts) -> Option<Hit> {
    if let Some(printed) = vendor_print(command) {
        return Some(printed);
    }
    if matches(&OCTOCODE_PRINT, command) {
        return Some(Hit {
            found: "octocode auth print-*".to_owned(),
            store: None,
        });
    }
    if matches(&KEYCHAIN_READ, command) || encoded_powershell(command) {
        return Some(Hit {
            found: "the keychain read command".to_owned(),
            store: None,
        });
    }
    // Quotes only group words (`"$HOME"/x`, `bash -c "cat ~/x"`): dropped, the words of an inner script are read like the rest.
    let unquoted: String = command
        .chars()
        .filter(|c| !matches!(c, '"' | '\'' | '`'))
        .collect();
    let home = Path::new(&facts.home);
    let mut stores: Option<Stores> = None;
    for word in WORD_SPLIT
        .split(&unquoted)
        .filter(|word| !word.is_empty())
        .take(WORD_LIMIT)
    {
        let base = basename(word).to_lowercase();
        let store_name = STORE_FILES.iter().find(|name| base == **name);
        let first = word.chars().next().unwrap_or(' ');
        if store_name.is_none()
            && base != MODELS_FILE
            && !"/\\~$.".contains(first)
            && !word.contains('/')
        {
            continue;
        }
        let lookup = stores.get_or_insert_with(|| Stores::new(facts));
        if let Some(Store::Vendor(vendor)) =
            expand_vendor_variable(facts, word).and_then(|path| lookup.lookup(&path))
        {
            return Some(Hit {
                found: word.to_owned(),
                store: Some(vendor),
            });
        }
        if let Some(name) = store_name
            && word.contains(['$', '*', '?', '[', '`'])
        {
            return Some(Hit {
                found: (*name).to_owned(),
                store: None,
            });
        }
        let spelled = home_spelling(word).unwrap_or_else(|| word.to_owned());
        if let Some(store) = lookup.lookup(&shell_path(&facts.cwd, &spelled, home)) {
            return Some(Hit {
                found: word.to_owned(),
                store: store.vendor(),
            });
        }
    }
    None
}

/// What `tool` called with `input` reads of a credential store: a `bash` or `powershell` command, or the locations an
/// MCP tool's input names.
fn credential_hit(tool: &str, input: &Value, facts: &CredentialReadFacts) -> Option<Hit> {
    if matches!(tool, "bash" | "powershell") {
        let command = input.get("command").and_then(Value::as_str).unwrap_or("");
        return shell_read(command, facts);
    }
    if !tool.starts_with("mcp__") || facts.locations.is_empty() {
        return None;
    }
    let mut stores = Stores::new(facts);
    let home = Path::new(&facts.home);
    facts.locations.iter().find_map(|file| {
        stores
            .lookup(&resolve_tool_path(&facts.cwd, file, home))
            .map(|store| Hit {
                found: file.clone(),
                store: store.vendor(),
            })
    })
}

/// The `credential-read` answer: allow when the call reads no store; else an ask, `credential.vendor` for another
/// agent's store the user has not allowed for the session, `credential.read` otherwise.
pub(crate) fn credential_read(
    tool: &str,
    input: &Value,
    facts: &CredentialReadFacts,
) -> GateAnswer {
    let Some(hit) = credential_hit(tool, input, facts) else {
        return GateAnswer::allow();
    };
    match hit.store {
        Some(vendor) => {
            let code = if facts.grants.iter().any(|grant| grant == vendor.id()) {
                GateCode::CredentialRead
            } else {
                GateCode::CredentialVendor
            };
            GateAnswer::new(
                GateDecisionClass::Ask,
                code,
                &[("found", &hit.found), ("store", vendor.id())],
                None,
            )
        }
        None => GateAnswer::new(
            GateDecisionClass::Ask,
            GateCode::CredentialRead,
            &[("found", &hit.found)],
            None,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::collections::BTreeMap;

    #[derive(Deserialize)]
    struct Layout {
        files: BTreeMap<String, String>,
        dirs: Vec<String>,
        links: BTreeMap<String, String>,
    }

    #[derive(Deserialize)]
    struct Recorded {
        env: String,
        question: Value,
        answer: Value,
    }

    #[derive(Deserialize)]
    struct Fixture {
        layout: Layout,
        cases: Vec<Recorded>,
    }

    /// The answers the TypeScript rule gave before it moved (`fixtures/credential-reads.json`), replayed in the same
    /// folder layout: every one must come out the same.
    #[test]
    fn the_rule_answers_as_the_typescript_rule_recorded() -> Result<(), Box<dyn std::error::Error>>
    {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/credential-reads.json");
        let fixture: Fixture = serde_json::from_str(&std::fs::read_to_string(path)?)?;
        let dir = tempfile::tempdir()?;
        let root = std::fs::canonicalize(dir.path())?;
        for (file, text) in &fixture.layout.files {
            let at = root.join(file);
            if let Some(parent) = at.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(at, text)?;
        }
        for each in &fixture.layout.dirs {
            std::fs::create_dir_all(root.join(each))?;
        }
        #[cfg(unix)]
        for (link, target) in &fixture.layout.links {
            std::os::unix::fs::symlink(root.join(target), root.join(link))?;
        }
        let root_text = root.to_string_lossy().into_owned();
        let mut differ = Vec::new();
        for case in &fixture.cases {
            let question: Value =
                serde_json::from_str(&case.question.to_string().replace("{ROOT}", &root_text))?;
            let expected: Value =
                serde_json::from_str(&case.answer.to_string().replace("{ROOT}", &root_text))?;
            let answer = serde_json::from_str::<Value>(&crate::gate_question::decide(
                &question.to_string(),
            )?)?;
            if answer != expected {
                differ.push(format!(
                    "[{}] {} {}: got {answer}, recorded {expected}",
                    case.env, question["tool"], question["input"]
                ));
            }
        }
        assert!(fixture.cases.len() > 700, "too few recorded cases");
        assert!(
            differ.is_empty(),
            "{} differ:\n{}",
            differ.len(),
            differ.join("\n")
        );
        Ok(())
    }

    /// The look-ups one shell question makes when its words may name a store, under `home`.
    fn look_ups_for(home: &Path, cwd: &Path) -> u32 {
        let home_text = home.to_string_lossy();
        let question = serde_json::json!({
            "family": "credential-read", "tool": "bash",
            "input": { "command": "git log --output=src/a.ts" },
            "facts": {
                "cwd": cwd, "home": home_text,
                "stores": [format!("{home_text}/.octocode/agent"), format!("{home_text}/.pi/agent"), format!("{home_text}/.pi")],
                "models": [cwd.join(".octocode/models.json"), cwd.join(".pi/models.json")],
                "literalKeyModels": [], "env": {}, "locations": [], "grants": [],
            },
        });
        crate::paths::look_count(true);
        let answer = crate::gate_question::decide(&question.to_string()).expect("decided");
        assert!(answer.contains("allow"), "{answer}");
        crate::paths::look_count(true)
    }

    /// The store paths are made canonical once per question; a home that does not exist (or a store folder that does
    /// not) is found missing once, not once per file under it: on an automounted `/home` each miss costs milliseconds.
    #[test]
    fn a_missing_home_is_looked_up_once_not_once_per_store_file()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = std::fs::canonicalize(dir.path())?;
        std::fs::create_dir_all(root.join("repo/src"))?;
        let count = look_ups_for(&root.join("missing-home"), &root.join("repo"));
        assert!(
            count <= 18,
            "{count} look-ups for one question under a missing home"
        );
        Ok(())
    }

    /// A home that exists with most store folders missing, as on a real machine.
    #[test]
    fn a_real_home_costs_one_look_up_chain_per_missing_store_folder()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = std::fs::canonicalize(dir.path())?;
        for each in ["home/.octocode/agent", "home/.config/gh", "repo/src"] {
            std::fs::create_dir_all(root.join(each))?;
        }
        std::fs::write(root.join("home/.octocode/agent/auth.json"), "{}")?;
        let count = look_ups_for(&root.join("home"), &root.join("repo"));
        assert!(
            count <= 80,
            "{count} look-ups for one question under a real home"
        );
        Ok(())
    }
}
