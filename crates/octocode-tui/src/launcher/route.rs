//! What a start asks for, decided before anything runs: the terminal UI with a Node host, or Node alone.
//!
//! The lists come from TypeScript (`packages/coding-agent/src/cli/launch-routes.ts`), written to
//! `fixtures/launch-routes.json` by its test: Rust does not parse flags, it only asks whether the start can be
//! interactive. Anything the lists name, or a start without a terminal on stdin and stdout, goes to Node unchanged.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

const ROUTES: &str = include_str!("../../fixtures/launch-routes.json");

/// The environment variable that holds the node program (default: `node` on `PATH`).
pub const NODE_ENV: &str = "OCTOCODE_NODE";
/// The environment variable that names the Node entry (`cli.js`).
pub const CLI_ENV: &str = "OCTOCODE_CLI";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Routes {
    /// Top-level command names: the first positional word naming one runs (or is rejected as misplaced by) Node.
    subcommands: Vec<String>,
    /// Options that make a start non-interactive (print, RPC, help, version, listings, export, no input).
    flags: Vec<String>,
    /// Options that consume the next separate argument as their value (when not `--flag=value`).
    #[serde(default)]
    value_flags: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// The terminal UI owns the process and starts Node as its host.
    Terminal,
    /// Node runs alone: print, RPC, ACP, commands, help, version, piped input.
    Node,
}

/// Whether `argv` (the arguments after the program name) starts the terminal UI.
pub fn route(argv: &[String], terminal: bool, no_input_env: bool) -> Route {
    static PARSED_ROUTES: OnceLock<Routes> = OnceLock::new();
    let routes = PARSED_ROUTES.get_or_init(|| serde_json::from_str(ROUTES).unwrap_or_default());
    route_with(routes, argv, terminal, no_input_env)
}

fn route_with(routes: &Routes, argv: &[String], terminal: bool, no_input_env: bool) -> Route {
    if !terminal || no_input_env {
        return Route::Node;
    }
    if opens_settings(argv) {
        return Route::Terminal;
    }
    // A lone lowercase word is a mistyped command, which Node answers (`looksLikeMistypedSubcommand`).
    if let [only] = argv
        && is_command_like(only)
    {
        return Route::Node;
    }
    let mut i = 0;
    let mut first_positional: Option<&str> = None;
    while i < argv.len() {
        let word = argv[i].as_str();
        if word == "--" {
            break;
        }
        if routes.flags.iter().any(|flag| matches_flag(flag, word)) {
            return Route::Node;
        }
        if word.starts_with('@') {
            i += 1;
            continue;
        }
        if routes.value_flags.iter().any(|flag| flag == word) {
            let takes_next = argv.get(i + 1).map(String::as_str).is_some_and(|next| {
                next != "--"
                    && !next.starts_with("--")
                    && !routes.flags.iter().any(|flag| flag == next)
                    && !routes.value_flags.iter().any(|flag| flag == next)
            });
            i += if takes_next { 2 } else { 1 };
            continue;
        }
        if word.starts_with("--") || (word.starts_with('-') && word.len() > 1) {
            i += 1;
            continue;
        }
        first_positional.get_or_insert(word);
        i += 1;
    }
    if first_positional.is_some_and(|first| routes.subcommands.iter().any(|name| name == first)) {
        return Route::Node;
    }
    Route::Terminal
}

/// Whether `argv` asks for a fresh session (`octocode` or `octocode --trust`, with no session/continue/prompt/settings
/// arguments) so the client can draw the startup banner and editor in pure Rust before spawning Node on the user's first
/// service action.
pub fn is_lazy_start(argv: &[String], env: impl Fn(&str) -> Option<String>) -> bool {
    let mut words = argv.iter();
    while let Some(word) = words.next() {
        match word.as_str() {
            "--trust" | "--tui-mode=fullscreen" | "--tui-mode=regular" => {}
            "--tui-mode" => {
                let Some(next) = words.next() else {
                    return false;
                };
                if !matches!(next.as_str(), "fullscreen" | "regular") {
                    return false;
                }
            }
            _ => return false,
        }
    }
    if env("OCTOCODE_LAZY_NODE").is_some_and(|v| v == "0" || v.eq_ignore_ascii_case("false")) {
        return false;
    }
    true
}

/// `octocode configuration` or `octocode settings` with no verb: the settings list is drawn by the terminal UI
/// (`--open settings`). A verb, `--json` or `--help` is Node's alone.
pub fn opens_settings(argv: &[String]) -> bool {
    matches!(
        argv.first().map(String::as_str),
        Some("configuration" | "settings")
    ) && argv[1..]
        .iter()
        .all(|word| matches!(word.as_str(), "--local" | "-l" | "--trust"))
}

/// Whether `octocode configuration` / `settings` asked for the project settings file (`--local` or `-l`).
pub fn opens_settings_local(argv: &[String]) -> bool {
    opens_settings(argv)
        && argv[1..]
            .iter()
            .any(|word| matches!(word.as_str(), "--local" | "-l"))
}

fn is_command_like(word: &str) -> bool {
    let mut chars = word.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c == '-')
}

/// `word` is `flag`, or `flag=value` for a long option.
fn matches_flag(flag: &str, word: &str) -> bool {
    word == flag
        || (flag.starts_with("--")
            && word
                .strip_prefix(flag)
                .is_some_and(|rest| rest.starts_with('=')))
}

/// The Node entry: `OCTOCODE_CLI`, else the bundle next to the binary, in a sibling `@octocodeai/octocode-agent`
/// package (when installed via a platform optionalDependency), or above it in a checkout.
pub fn find_cli(env: impl Fn(&str) -> Option<String>, exe: &Path) -> Option<PathBuf> {
    if let Some(named) = env(CLI_ENV).filter(|value| !value.trim().is_empty()) {
        return Some(PathBuf::from(named));
    }
    let mut dir = exe.parent()?.to_path_buf();
    for _ in 0..8 {
        for relative in [
            "packages/coding-agent/dist/bundle/cli.js",
            "dist/bundle/cli.js",
            "octocode-agent/dist/bundle/cli.js",
            "node_modules/@octocodeai/octocode-agent/dist/bundle/cli.js",
        ] {
            let candidate = dir.join(relative);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if !dir.pop() {
            break;
        }
    }
    None
}

/// What the terminal needs before the host speaks: the screen mode and whether to probe for images. They resolve the
/// way the host does (`--tui-mode`, then the folder's `.octocode/settings.json`, then the global settings file:
/// `tuiMode`, `terminal.showImages`). The folder's trust is the host's to decide: if it resolves another value, the
/// host's wins for the session and this only picks the first frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Screen {
    pub inline: bool,
    pub images: bool,
    pub theme_name: Option<String>,
    pub model_hint: Option<String>,
    pub thinking_hint: Option<String>,
}

pub fn screen(argv: &[String], cwd: &Path, env: impl Fn(&str) -> Option<String>) -> Screen {
    let read = |path: Option<PathBuf>| {
        path.and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    };
    let layers = [
        read(Some(cwd.join(".octocode").join("settings.json"))),
        read(settings_file(&env)),
    ];
    let find_str = |key: &str| {
        layers
            .iter()
            .flatten()
            .find_map(|value| value.get(key).and_then(|value| value.as_str()))
            .map(str::to_string)
    };
    let mut disabled_providers = std::collections::HashSet::new();
    for layer in layers.iter().flatten() {
        if let Some(items) = layer.get("disabledProviders").and_then(|v| v.as_array()) {
            for item in items.iter().filter_map(|v| v.as_str()) {
                disabled_providers.insert(item.to_string());
            }
        }
    }
    let mut mode = find_str("tuiMode");
    let mut cli_model: Option<String> = None;
    let mut cli_provider: Option<String> = None;
    let mut cli_thinking: Option<String> = None;
    let mut words = argv.iter().take_while(|word| word.as_str() != "--");
    while let Some(word) = words.next() {
        if word == "--tui-mode" {
            mode = words.next().cloned();
        } else if let Some(value) = word.strip_prefix("--tui-mode=") {
            mode = Some(value.to_string());
        } else if word == "--model" || word == "-m" {
            cli_model = words.next().cloned();
        } else if let Some(value) = word.strip_prefix("--model=") {
            cli_model = Some(value.to_string());
        } else if word == "--provider" {
            cli_provider = words.next().cloned();
        } else if let Some(value) = word.strip_prefix("--provider=") {
            cli_provider = Some(value.to_string());
        } else if word == "--thinking" {
            cli_thinking = words.next().cloned();
        } else if let Some(value) = word.strip_prefix("--thinking=") {
            cli_thinking = Some(value.to_string());
        }
    }
    let images = layers
        .iter()
        .flatten()
        .find_map(|value| value.get("terminal")?.get("showImages")?.as_bool())
        .unwrap_or(true);
    let theme_name = find_str("theme");
    let cli_model_hint = match (cli_provider.as_deref(), cli_model.as_deref()) {
        (Some(p), Some(m)) if !p.is_empty() && !m.is_empty() && !m.contains('/') => {
            Some(format!("{p}/{m}"))
        }
        (_, Some(m)) if !m.is_empty() => Some(m.to_string()),
        _ => None,
    };
    let settings_model_hint = layers.iter().flatten().find_map(|layer| {
        let provider = layer
            .get("defaultProvider")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let model = layer
            .get("defaultModel")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        if let Some(p) = provider
            && disabled_providers.contains(p)
        {
            return None;
        }
        match (provider, model) {
            (Some(p), Some(m)) => Some(format!("{p}/{m}")),
            (None, Some(m)) => Some(m.to_string()),
            _ => None,
        }
    });
    let models_file_hint = || {
        let models_json = read(models_file(&env))?;
        let providers = models_json.get("providers")?.as_object()?;
        for (provider, spec) in providers {
            if provider.is_empty() || disabled_providers.contains(provider) {
                continue;
            }
            if let Some(first_id) = spec
                .get("models")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find_map(|m| m.get("id").and_then(|v| v.as_str()))
                })
                .filter(|id| !id.is_empty())
            {
                return Some(format!("{provider}/{first_id}"));
            }
        }
        None
    };
    let model_hint = cli_model_hint
        .or(settings_model_hint)
        .or_else(models_file_hint);
    let per_model_thinking = model_hint.as_deref().and_then(|pair| {
        layers.iter().flatten().find_map(|layer| {
            layer
                .get("modelThinkingLevels")?
                .get(pair)?
                .as_str()
                .map(str::to_string)
        })
    });
    let thinking_hint = cli_thinking
        .or(per_model_thinking)
        .or_else(|| find_str("defaultThinkingLevel"));
    Screen {
        inline: mode.as_deref() == Some("regular"),
        images,
        theme_name,
        model_hint,
        thinking_hint,
    }
}

fn settings_file(env: &impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    Some(crate::agent_dir::agent_dir(env)?.join("settings.json"))
}

fn models_file(env: &impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    Some(crate::agent_dir::agent_dir(env)?.join("models.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|word| (*word).to_string()).collect()
    }

    fn routed(words: &[&str]) -> Route {
        route(&args(words), true, false)
    }

    #[test]
    fn an_interactive_start_owns_the_terminal() {
        for words in [
            &[][..],
            &["--model", "x", "fix the tests"],
            &["--model", "update"],
            &["--session", "auth"],
            &["--name", "mcp", "hi"],
            &["fix", "list"],
            &["--model", "opus", "fix", "update"],
            &["--model", "opus", "--", "update"],
            &["--tui-mode=regular", "@notes.md"],
            &["--continue"],
        ] {
            assert_eq!(routed(words), Route::Terminal, "{words:?}");
        }
    }

    #[test]
    fn non_interactive_starts_go_to_node() {
        for words in [
            &["-p", "hi"][..],
            &["--print", "hi"],
            &["--mode", "rpc"],
            &["--mode=acp"],
            &["--help"],
            &["-v"],
            &["--list-models"],
            &["--export", "a.jsonl"],
            &["--no-input"],
            &["update"],
            &["mcp", "list"],
            &["--offline", "update"],
            &["--model", "opus", "update"],
            &["--model", "--help"],
            &["mistyped"],
        ] {
            assert_eq!(routed(words), Route::Node, "{words:?}");
        }
    }

    #[test]
    fn a_bare_configuration_start_opens_the_settings_screen() {
        for words in [
            &["configuration"][..],
            &["settings"],
            &["configuration", "--local"],
            &["settings", "-l", "--trust"],
        ] {
            assert_eq!(routed(words), Route::Terminal, "{words:?}");
            assert!(opens_settings(&args(words)), "{words:?}");
        }
        assert!(!opens_settings_local(&args(&["configuration"])));
        assert!(!opens_settings_local(&args(&["settings"])));
        assert!(opens_settings_local(&args(&["configuration", "--local"])));
        assert!(opens_settings_local(&args(&["settings", "-l", "--trust"])));
        for words in [
            &["configuration", "list"][..],
            &["configuration", "--json"],
            &["settings", "--help"],
            &["configuration", "set", "theme", "dark"],
        ] {
            assert_eq!(routed(words), Route::Node, "{words:?}");
        }
        assert_eq!(route(&args(&["configuration"]), false, false), Route::Node);
    }

    #[test]
    fn words_after_the_separator_are_messages() {
        assert_eq!(routed(&["--", "-p", "mcp"]), Route::Terminal);
    }

    #[test]
    fn no_terminal_or_no_input_goes_to_node() {
        assert_eq!(route(&args(&[]), false, false), Route::Node);
        assert_eq!(route(&args(&[]), true, true), Route::Node);
    }

    #[test]
    fn lazy_start_accepts_bare_trust_and_both_tui_mode_forms() {
        let none = |_: &str| None;
        for words in [
            &[][..],
            &["--trust"],
            &["--tui-mode=fullscreen"],
            &["--tui-mode=regular"],
            &["--tui-mode", "fullscreen"],
            &["--tui-mode", "regular", "--trust"],
        ] {
            assert!(is_lazy_start(&args(words), none), "{words:?}");
        }
        for words in [
            &["--continue"][..],
            &["--tui-mode"],
            &["--tui-mode", "invalid"],
            &["configuration"],
            &["hello"],
        ] {
            assert!(!is_lazy_start(&args(words), none), "{words:?}");
        }
        assert!(!is_lazy_start(&args(&["--trust"]), |name| {
            (name == "OCTOCODE_LAZY_NODE").then(|| "0".to_string())
        }));
    }

    fn write(dir: &Path, relative: &str, text: &str) {
        let path = dir.join(relative);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, text).expect("write");
    }

    #[test]
    fn screen_resolves_flag_then_folder_then_global() {
        let root = std::env::temp_dir().join(format!("octocode-route-{}", std::process::id()));
        let (home, work) = (root.join("home"), root.join("work"));
        write(
            &home,
            "settings.json",
            r#"{"tuiMode":"regular","terminal":{"showImages":false}}"#,
        );
        let env = |name: &str| (name == "OCTOCODE_HOME").then(|| home.display().to_string());
        // Global only.
        let global = screen(&args(&[]), &work, env);
        assert!(global.inline && !global.images);
        // The folder's settings beat the global ones; the flag beats both.
        write(
            &work,
            ".octocode/settings.json",
            r#"{"tuiMode":"fullscreen","terminal":{"showImages":true}}"#,
        );
        let folder = screen(&args(&[]), &work, env);
        assert!(!folder.inline && folder.images);
        assert!(screen(&args(&["--tui-mode", "regular"]), &work, env).inline);
        assert!(!screen(&args(&["--tui-mode=fullscreen"]), &work, env).inline);
        std::fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn screen_skips_disabled_project_default_and_falls_back_to_global_and_models_json() {
        let root =
            std::env::temp_dir().join(format!("octocode-route-model-{}", std::process::id()));
        let (home, work) = (root.join("home"), root.join("work"));
        write(
            &home,
            "settings.json",
            r#"{"defaultProvider":"anthropic-custom","defaultModel":"claude-opus-5-5","disabledProviders":["amazon-bedrock"],"modelThinkingLevels":{"anthropic-custom/claude-opus-5-5":"high"}}"#,
        );
        write(
            &work,
            ".octocode/settings.json",
            r#"{"defaultProvider":"amazon-bedrock","defaultModel":"us.moonshotai.kimi-k3.1"}"#,
        );
        let env = |name: &str| (name == "OCTOCODE_HOME").then(|| home.display().to_string());
        let resolved = screen(&args(&[]), &work, env);
        assert_eq!(
            resolved.model_hint.as_deref(),
            Some("anthropic-custom/claude-opus-5-5")
        );
        assert_eq!(resolved.thinking_hint.as_deref(), Some("high"));
        assert_eq!(
            screen(
                &args(&["--model", "gemini-custom/gemini-4-carbon"]),
                &work,
                env
            )
            .model_hint
            .as_deref(),
            Some("gemini-custom/gemini-4-carbon")
        );

        // Without defaultModel in settings.json, falls back to models.json (skipping disabled providers).
        let (home2, work2) = (root.join("home2"), root.join("work2"));
        write(
            &home2,
            "settings.json",
            r#"{"disabledProviders":["dead-provider"]}"#,
        );
        write(
            &home2,
            "models.json",
            r#"{"providers":{"dead-provider":{"models":[{"id":"skip-me"}]},"custom-ai":{"models":[{"id":"fast-1"}]}}}"#,
        );
        let env2 = |name: &str| (name == "OCTOCODE_HOME").then(|| home2.display().to_string());
        assert_eq!(
            screen(&args(&[]), &work2, env2).model_hint.as_deref(),
            Some("custom-ai/fast-1")
        );
        std::fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn screen_defaults_to_fullscreen_with_images() {
        let nowhere = std::env::temp_dir().join("octocode-route-none");
        let found = screen(&args(&[]), &nowhere, |_| None);
        assert!(!found.inline && found.images);
    }

    #[test]
    fn find_cli_locates_packaged_and_sibling_platform_installs() {
        let root = std::env::temp_dir().join(format!("octocode-cli-find-{}", std::process::id()));
        // 1. Inside dist/native/rust/<platform>/octocode-tui
        let embedded_cli = root.join("pkg/dist/bundle/cli.js");
        write(&root, "pkg/dist/bundle/cli.js", "");
        let embedded_exe = root.join("pkg/dist/native/rust/darwin-arm64/octocode-tui");
        assert_eq!(find_cli(|_| None, &embedded_exe), Some(embedded_cli));

        // 2. Sibling platform optionalDependency package under node_modules/@octocodeai/
        let sibling_cli = root.join("nm/@octocodeai/octocode-agent/dist/bundle/cli.js");
        write(
            &root,
            "nm/@octocodeai/octocode-agent/dist/bundle/cli.js",
            "",
        );
        let sibling_exe = root.join("nm/@octocodeai/octocode-agent-darwin-arm64/bin/octocode-tui");
        assert_eq!(find_cli(|_| None, &sibling_exe), Some(sibling_cli));

        std::fs::remove_dir_all(&root).expect("cleanup");
    }

    #[test]
    fn the_cli_comes_from_the_environment_first() {
        let env = |name: &str| (name == CLI_ENV).then(|| "/x/cli.js".to_string());
        assert_eq!(
            find_cli(env, Path::new("/a/b/octocode-tui")),
            Some(PathBuf::from("/x/cli.js"))
        );
    }
}
