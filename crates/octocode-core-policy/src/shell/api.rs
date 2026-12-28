//! The shell parse facts TypeScript reads through the addon (`shellParse` in `core/rust-core/napi-bridge.ts` is the
//! contract; `permission/shell/native.ts` binds it). One request kind per fact, the input and the answer as JSON.

use super::clearable::clearable_bash;
use super::commands::parsed_shell;
use super::cwd::{followable_cd_target, joining_cd};
use super::destructive::{danger_of, expand_home};
use super::environment::with_environment;
use super::landing::git_landings;
use super::mutation::{ShellMutation, shell_mutation};
use super::readers::read_only_command;
use super::reservation::{plain_reader, reservation_targets, without_heredoc_bodies};
use super::role_exec::role_exec_change;
use super::syntax::{Candidates, Command, Kind, Syntax, Target, bash_candidates, parse_syntax};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// `ShellParseInput`: the command and, by kind, where it runs.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellParseInput {
    pub command: String,
    #[serde(default)]
    pub powershell: bool,
    pub cwd: Option<String>,
    pub home: Option<String>,
    pub own: Option<String>,
    pub env: Option<HostEnvironment>,
}

/// The environment a line runs in, when the host names it: the variable names set and whether `CDPATH` is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostEnvironment {
    pub names: Vec<String>,
    pub cd_path: bool,
}

fn candidates_json(found: &Candidates) -> Value {
    json!({
        "candidates": found.candidates,
        "executables": found.executables,
        "prefixApprovalBlocked": found.prefix_approval_blocked,
        "unsupported": found.unsupported,
    })
}

fn command_json(command: &Command) -> Value {
    let mut out = Map::new();
    out.insert("raw".into(), json!(command.raw));
    out.insert(
        "tokens".into(),
        Value::Array(
            command
                .tokens
                .iter()
                .map(|token| {
                    let mut word = Map::new();
                    word.insert("raw".into(), json!(token.raw));
                    if let Some(literal) = &token.literal {
                        word.insert("literal".into(), json!(literal));
                    }
                    word.insert("start".into(), json!(token.start));
                    word.insert("end".into(), json!(token.end));
                    Value::Object(word)
                })
                .collect(),
        ),
    );
    out.insert(
        "assignments".into(),
        Value::Array(
            command
                .assignments
                .iter()
                .map(|(name, raw)| json!({ "name": name, "raw": raw }))
                .collect(),
        ),
    );
    out.insert(
        "ambiguousRedirect".into(),
        json!(command.ambiguous_redirect),
    );
    if let Some(dirs) = &command.dirs {
        out.insert("dirs".into(), json!(dirs));
    }
    if command.moves_directory {
        out.insert("movesDirectory".into(), json!(true));
    }
    out.insert(
        "candidates".into(),
        json!({
            "strict": candidates_json(&bash_candidates(command, false)),
            "allow": candidates_json(&bash_candidates(command, true)),
        }),
    );
    Value::Object(out)
}

fn target_json(target: &Target) -> Value {
    let mut out = Map::new();
    out.insert(
        "kind".into(),
        json!(if target.kind == Kind::Read {
            "read"
        } else {
            "write"
        }),
    );
    out.insert("raw".into(), json!(target.raw));
    if let Some(path) = &target.path {
        out.insert("path".into(), json!(path));
    }
    if let Some(uncertain) = &target.uncertain {
        out.insert("uncertain".into(), json!(uncertain));
    }
    if target.policy_only {
        out.insert("policyOnly".into(), json!(true));
    }
    if let Some(dirs) = &target.dirs {
        out.insert("dirs".into(), json!(dirs));
    }
    out.insert("position".into(), json!(target.position));
    Value::Object(out)
}

fn syntax_json(syntax: &Syntax) -> Value {
    let mut out = Map::new();
    out.insert("wholeAllow".into(), json!(syntax.whole_allow));
    out.insert(
        "commands".into(),
        Value::Array(syntax.commands.iter().map(command_json).collect()),
    );
    out.insert("incomplete".into(), json!(syntax.incomplete));
    if let Some(unsupported) = &syntax.unsupported {
        out.insert("unsupported".into(), json!(unsupported));
    }
    out.insert(
        "targets".into(),
        Value::Array(syntax.targets.iter().map(target_json).collect()),
    );
    Value::Object(out)
}

fn mutation_json(found: &ShellMutation) -> Value {
    let mut out = Map::new();
    for (key, value) in [
        ("writes", &found.writes),
        ("directories", &found.directories),
        ("areas", &found.areas),
        ("opaque", &found.opaque),
        ("inlineCode", &found.inline_code),
        ("unread", &found.unread),
        ("unreadAreas", &found.unread_areas),
        ("refMoves", &found.ref_moves),
        ("databases", &found.databases),
    ] {
        out.insert(key.into(), json!(value));
    }
    out.insert("uncertain".into(), json!(found.uncertain));
    if let Some(because) = &found.uncertain_because {
        out.insert("uncertainBecause".into(), json!(because));
    }
    if !found.unplaced_writes.is_empty() {
        out.insert("unplacedWrites".into(), json!(found.unplaced_writes));
    }
    if found.after_directory_change {
        out.insert("afterDirectoryChange".into(), json!(true));
    }
    if found.after_unjoined_cd {
        out.insert("afterUnjoinedCd".into(), json!(true));
    }
    if let Some(awk) = &found.awk_unread {
        out.insert("awkUnread".into(), json!(awk));
    }
    if let Some(swap) = &found.program_swap {
        out.insert("programSwap".into(), json!(swap));
    }
    out.insert("unparsed".into(), json!(found.unparsed));
    Value::Object(out)
}

fn in_environment<T>(input: &ShellParseInput, read: impl FnOnce() -> T) -> T {
    match &input.env {
        Some(env) => with_environment(&env.names, env.cd_path, read),
        None => read(),
    }
}

/// Answers one `shellParse` request: `kind` names the fact, `input_json` is a `ShellParseInput`. The answer is JSON.
///
/// # Errors
/// An unknown kind, input that does not fit, or a kind whose required field is missing.
pub fn shell_parse(kind: &str, input_json: &str) -> Result<String, String> {
    let input: ShellParseInput =
        serde_json::from_str(input_json).map_err(|e| format!("invalid shellParse input: {e}"))?;
    let command = input.command.as_str();
    let answer = match kind {
        "syntax" => syntax_json(&parse_syntax(command)),
        "commands" => serde_json::to_value(in_environment(&input, || parsed_shell(command)))
            .map_err(|e| e.to_string())?,
        "mutation" => mutation_json(&in_environment(&input, || shell_mutation(command, 0))),
        "reservationTargets" => json!(reservation_targets(command)),
        "readOnly" => json!(in_environment(&input, || read_only_command(
            command,
            input.powershell
        ))),
        "clearable" => json!(in_environment(&input, || clearable_bash(
            command,
            input.powershell
        ))),
        "plainReader" => json!(plain_reader(command)),
        "withoutHeredocBodies" => json!(without_heredoc_bodies(command)),
        "gitLandings" => serde_json::to_value(in_environment(&input, || git_landings(command)))
            .map_err(|e| e.to_string())?,
        "catastrophic" => {
            let home = input
                .home
                .as_deref()
                .ok_or("shellParse catastrophic needs home")?;
            json!(
                danger_of(
                    command,
                    input.cwd.as_deref(),
                    home,
                    input.own.as_deref(),
                    None,
                )
                .map(|danger| danger.why)
            )
        }
        "expandHome" => {
            let home = input
                .home
                .as_deref()
                .ok_or("shellParse expandHome needs home")?;
            json!(expand_home(command, home))
        }
        "followableCd" => json!(followable_cd_target(command)),
        "joiningCd" => json!(joining_cd(command)),
        "roleExecChange" => json!(role_exec_change(command)),
        other => return Err(format!("unknown shellParse kind: {other}")),
    };
    Ok(answer.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(kind: &str, input: Value) -> Value {
        serde_json::from_str(&shell_parse(kind, &input.to_string()).expect("answers"))
            .expect("json")
    }

    #[test]
    fn syntax_answers_the_bash_syntax_contract() {
        let syntax = ask(
            "syntax",
            json!({ "command": "FOO=1 timeout 5 cat a.ts > out" }),
        );
        assert_eq!(syntax["incomplete"], json!(false));
        assert_eq!(syntax["wholeAllow"], json!(true));
        let command = &syntax["commands"][0];
        assert_eq!(command["raw"], json!("FOO=1 timeout 5 cat a.ts > out"));
        assert_eq!(
            command["assignments"],
            json!([{ "name": "FOO", "raw": "FOO=1" }])
        );
        assert_eq!(command["tokens"][0]["start"], json!(6));
        assert_eq!(
            command["candidates"]["strict"]["candidates"],
            json!([
                "FOO=1 timeout 5 cat a.ts > out",
                "FOO=1 timeout 5 cat a.ts > out",
                "timeout 5 cat a.ts > out",
                "cat a.ts > out"
            ])
        );
        assert_eq!(
            command["candidates"]["strict"]["executables"],
            json!([0, 2])
        );
        assert_eq!(
            command["candidates"]["allow"]["candidates"],
            json!([
                "FOO=1 timeout 5 cat a.ts > out",
                "FOO=1 timeout 5 cat a.ts > out"
            ])
        );
        let kinds: Vec<&Value> = syntax["targets"]
            .as_array()
            .expect("targets")
            .iter()
            .map(|t| &t["kind"])
            .collect();
        assert!(kinds.contains(&&json!("read")) && kinds.contains(&&json!("write")));
        let broken = ask("syntax", json!({ "command": "echo 'open" }));
        assert_eq!(broken["incomplete"], json!(true));
        assert!(broken["unsupported"].is_string());
        let piped = ask("syntax", json!({ "command": "a | b" }));
        assert_eq!(piped["wholeAllow"], json!(false));
    }

    #[test]
    fn parse_bounds_give_up_as_incomplete() {
        // Oversized source is refused before parsing.
        let big = ask("syntax", json!({ "command": "x".repeat(128 * 1024 + 1) }));
        assert_eq!(big["incomplete"], json!(true));
        // Deep nesting stops the traversal.
        let deep = format!("{}echo hi{}", "(".repeat(150), ")".repeat(150));
        assert_eq!(
            ask("syntax", json!({ "command": deep }))["incomplete"],
            json!(true)
        );
    }

    #[test]
    fn kinds_answer_their_contracts() {
        let mutation = ask("mutation", json!({ "command": "echo hi > a.txt" }));
        assert_eq!(mutation["writes"], json!(["a.txt"]));
        assert_eq!(mutation["unparsed"], json!(false));
        assert!(mutation.get("afterDirectoryChange").is_none());
        assert_eq!(ask("readOnly", json!({ "command": "ls" })), json!(true));
        assert_eq!(
            ask(
                "catastrophic",
                json!({ "command": "rm -rf ~", "home": "/home/me" })
            ),
            json!("recursive removal of ~ (/home/me)")
        );
        assert_eq!(
            ask(
                "catastrophic",
                json!({ "command": "ls", "home": "/home/me" })
            ),
            Value::Null
        );
        assert_eq!(
            ask("expandHome", json!({ "command": "$HOME/x", "home": "/h" })),
            json!("/h/x")
        );
        assert_eq!(
            ask("joiningCd", json!({ "command": "cd src; ls" })),
            json!("cd src && ls")
        );
        let landing = |cd_path: bool| {
            ask(
                "gitLandings",
                json!({ "command": "cd sub; git merge x", "env": { "names": [], "cdPath": cd_path } }),
            )
        };
        assert_eq!(landing(false)[0]["command"], json!("git merge"));
        assert_ne!(landing(false), landing(true));
        assert_eq!(
            ask("followableCd", json!({ "command": "../x" })),
            json!(false)
        );
        assert_eq!(
            ask("commands", json!({ "command": "echo 'open" })),
            Value::Null
        );
        assert!(shell_parse("nope", r#"{"command":""}"#).is_err());
        assert!(shell_parse("catastrophic", r#"{"command":"ls"}"#).is_err());
    }
}
