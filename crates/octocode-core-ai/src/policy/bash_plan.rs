//! The bash run plan (`bash-plan`): how long a foreground call waits and what happens then, which commands are known
//! long or never exit, the hint for a sleeping wait, and the output budget of one result. The host extracts the facts
//! (command text, the call's timeout, settings, the environment value) and applies the plan; nothing here reads the
//! process environment. Command matching reads the command text only, where a command starts: the line, or after `;`,
//! `&`, `|`, `(` and any `VAR=value` words.

use std::sync::LazyLock;

use fancy_regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};

use super::number;

/// Deadline of a foreground command whose call names none, in seconds.
pub const DEFAULT_BASH_TIMEOUT: f64 = 900.0;
/// The longest a foreground command may hold a turn, in seconds; a longer one belongs in the background.
pub const MAX_FOREGROUND_TIMEOUT: f64 = 3600.0;
/// A plain sleep shorter than this is a pause, not a wait for something else.
const LONG_SLEEP_SECONDS: f64 = 20.0;
/// The smallest `maxOutputTokens` a call can ask for, the smallest line limit, and the bytes one token stands for.
const MIN_OUTPUT_TOKENS: f64 = 100.0;
const MIN_LINES: f64 = 20.0;
const BYTES_PER_TOKEN: f64 = 4.0;

const START: &str = r"(?:^|[;&|(\n]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*";
const RUNNER: &str =
    r"(?:yarn|npm|pnpm|bun)(?:\s+(?:workspace|workspaces|-w|--workspace)\s+\S+)?(?:\s+--?\S+)*";
const END: &str = r"(?=\s|$|;|&|\|)";
/// Arguments before a flag, within one part of the line.
const ARGS: &str = r"(?:[^\s;&|]+\s+)*?";

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
pub enum BashPlanFacts {
    /// The timeout a foreground call runs with.
    #[serde(rename_all = "camelCase")]
    Timeout { requested: Option<Value> },
    /// Seconds a foreground command may run before it moves: the environment value, else the setting, else the default.
    #[serde(rename_all = "camelCase")]
    BackgroundAfter {
        setting: Option<f64>,
        env: Option<String>,
        default_seconds: f64,
    },
    /// How long a foreground call waits, and what happens then.
    #[serde(rename_all = "camelCase")]
    Run {
        command: String,
        timeout: Option<Value>,
        after_setting: Option<f64>,
        after_env: Option<String>,
        default_after_seconds: f64,
        long_after_seconds: f64,
        deliberate_max_seconds: f64,
        #[serde(default)]
        patterns: Vec<String>,
    },
    /// Whether a command is known to run long.
    #[serde(rename_all = "camelCase")]
    KnownLong {
        command: String,
        #[serde(default)]
        patterns: Vec<String>,
    },
    /// The hint for a command that waits by sleeping.
    #[serde(rename_all = "camelCase")]
    SleepHint {
        command: String,
        has_notify_tool: bool,
    },
    /// The limits of one result.
    #[serde(rename_all = "camelCase")]
    Budget {
        max_bytes: f64,
        max_output_tokens: Option<f64>,
        default_bytes: f64,
        default_lines: f64,
    },
}

fn compile(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}

fn static_regex(pattern: &str) -> Regex {
    match Regex::new(pattern) {
        Ok(re) => re,
        Err(_) => unreachable!("invalid static policy regex"),
    }
}

fn is_match(regex: &Regex, text: &str) -> bool {
    regex.is_match(text).unwrap_or(false)
}

fn matches(regex: Option<&Regex>, text: &str) -> bool {
    regex.is_some_and(|r| is_match(r, text))
}

fn long_commands() -> Vec<String> {
    vec![
        r"(?:npx\s+|yarn\s+|pnpm\s+(?:exec\s+)?)?(?:vitest|jest|pytest|py\.test)\b".to_owned(),
        r"node\s+(?:\S+\s+)*--test\b".to_owned(),
        r"(?:\S*/)?test\.sh\b".to_owned(),
        format!(r"{RUNNER}\s+(?:run\s+)?test\S*"),
        r"python3?\s+-m\s+pytest\b".to_owned(),
        r"cargo\s+(?:\S+\s+)?(?:test|build|nextest)\b".to_owned(),
        r"go\s+(?:test|build)\b".to_owned(),
        format!(r"{RUNNER}\s+(?:run\s+)?(?:check|build)\S*"),
        r"(?:npx\s+)?tsc\s+(?:\S+\s+)*(?:-b|--build)\b".to_owned(),
        format!(r"{RUNNER}\s+(?:run\s+)?(?:dev|serve|start)\S*"),
    ]
}

fn anchored(patterns: &[String]) -> String {
    format!("{START}(?:{}){END}", patterns.join("|"))
}

static NEVER_EXITS: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(&anchored(&[
        format!(r"tail\s+{ARGS}(?:-[A-Za-z0-9+]*[fF][A-Za-z0-9]*|--follow\S*)"),
        format!(r"journalctl\s+{ARGS}(?:-[A-Za-z]*f[A-Za-z]*|--follow)"),
        format!(r"(?:kubectl|docker|podman)\s+{ARGS}logs\s+{ARGS}(?:-f|--follow)"),
        "watch".to_owned(),
    ]))
});

static KNOWN_LONG: LazyLock<Regex> = LazyLock::new(|| static_regex(&anchored(&long_commands())));

static LEADING_SLEEP: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^\s*sleep(?:\s|$)"));

static POLL_SLEEP: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"(?:^|[;&|(\n]\s*)(?:while|until|for)\b[\s\S]*\bsleep\s+[0-9]")
});

static SLEEP_AMOUNT: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(&format!(
        r"(?:^|[;&|(\n]\s*)sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd]?){END}"
    ))
});

/// Commands that follow a stream and never exit by themselves: `tail -f`/`-F`/`--follow`, `journalctl -f`,
/// `kubectl|docker|podman logs -f`, `watch`. A pipe after one does not end it either.
fn never_exits(command: &str) -> bool {
    is_match(&NEVER_EXITS, command)
}

/// User patterns that are regular expressions, matched where a command starts; the others are dropped.
fn custom_matches(command: &str, patterns: &[String]) -> bool {
    let valid: Vec<String> = patterns
        .iter()
        .filter(|p| compile(p).is_some())
        .cloned()
        .collect();
    !valid.is_empty() && matches(compile(&anchored(&valid)).as_ref(), command)
}

fn known_long(command: &str, patterns: &[String]) -> bool {
    is_match(&KNOWN_LONG, command) || never_exits(command) || custom_matches(command, patterns)
}

fn finite_positive(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
}

/// Seconds a foreground call runs with, and whether the request was cut to [`MAX_FOREGROUND_TIMEOUT`].
fn timeout(requested: Option<&Value>) -> (f64, bool) {
    match finite_positive(requested) {
        None => (DEFAULT_BASH_TIMEOUT, false),
        Some(v) if v > MAX_FOREGROUND_TIMEOUT => (MAX_FOREGROUND_TIMEOUT, true),
        Some(v) => (v, false),
    }
}

/// The environment value when it is an integer (`-1` at least), else `None`.
fn env_seconds(env: Option<&str>) -> Option<f64> {
    let text = env?.trim();
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse::<f64>().ok().map(|v| v.max(-1.0))
}

fn background_after(setting: Option<f64>, env: Option<&str>, default: f64) -> f64 {
    if let Some(v) = env_seconds(env).filter(|v| *v >= 0.0) {
        return v;
    }
    setting
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(default)
}

fn run(facts: &BashPlanFacts) -> Option<Value> {
    let BashPlanFacts::Run {
        command,
        timeout: requested,
        after_setting,
        after_env,
        default_after_seconds,
        long_after_seconds,
        deliberate_max_seconds,
        patterns,
    } = facts
    else {
        return None;
    };
    let (seconds, clamped) = timeout(requested.as_ref());
    let movable = !is_match(&LEADING_SLEEP, command);
    let base = background_after(*after_setting, after_env.as_deref(), *default_after_seconds);
    let after = if base > 0.0 && known_long(command, patterns) {
        base.min(*long_after_seconds)
    } else {
        base
    };
    let explicit = finite_positive(requested.as_ref()).is_some();
    let threshold = movable && after > 0.0 && after < seconds;
    let capped = explicit
        && !never_exits(command)
        && movable
        && seconds > *deliberate_max_seconds
        && (!threshold || *deliberate_max_seconds < after);
    let (wait, auto, deliberate) = if capped {
        (*deliberate_max_seconds, true, false)
    } else if threshold {
        (after, true, false)
    } else {
        (seconds, false, explicit)
    };
    let mut plan = json!({
        "op": "run", "timeout": number(wait), "clamped": clamped, "movable": movable,
        "auto": auto, "deliberate": deliberate, "capped": capped,
    });
    if explicit {
        plan["stopAfterSeconds"] = number(seconds);
    }
    Some(plan)
}

fn sleep_hint(command: &str, notify: bool) -> Option<String> {
    let poll = is_match(&POLL_SLEEP, command);
    let long = || {
        SLEEP_AMOUNT.captures_iter(command).flatten().any(|caps| {
            let unit = match caps.get(2).map_or("", |m| m.as_str()) {
                "m" => 60.0,
                "h" => 3600.0,
                "d" => 86400.0,
                _ => 1.0,
            };
            let amount: f64 = caps
                .get(1)
                .and_then(|m| m.as_str().parse().ok())
                .unwrap_or(0.0);
            amount * unit >= LONG_SLEEP_SECONDS
        })
    };
    (poll || long()).then(|| {
        let timer = if notify {
            ", or set a `notify` request to be told when outside state holds,"
        } else {
            ""
        };
        format!(
            "Hint: waiting by sleeping in the foreground holds the turn. Start the long command with `background: true` and wait for its completion message{timer} instead of sleeping or polling."
        )
    })
}

/// The call's limits: `max_bytes` is the user's ceiling, and `maxOutputTokens` can only lower it, at about four bytes
/// per token and down to [`MIN_OUTPUT_TOKENS`]. The line limit scales with the bytes (`default_lines` per
/// `default_bytes`).
fn budget(max_bytes: f64, tokens: Option<f64>, default_bytes: f64, default_lines: f64) -> Value {
    let bytes = tokens.filter(|t| t.is_finite()).map_or(max_bytes, |t| {
        max_bytes.min(t.floor().max(MIN_OUTPUT_TOKENS) * BYTES_PER_TOKEN)
    });
    let lines = (default_lines * bytes / default_bytes)
        .round()
        .max(MIN_LINES);
    json!({ "op": "budget", "maxBytes": number(bytes), "maxLines": number(lines) })
}

pub fn plan_bash(facts: &BashPlanFacts) -> Result<Value, String> {
    Ok(match facts {
        BashPlanFacts::Timeout { requested } => {
            let (seconds, clamped) = timeout(requested.as_ref());
            json!({ "op": "timeout", "seconds": number(seconds), "clamped": clamped })
        }
        BashPlanFacts::BackgroundAfter {
            setting,
            env,
            default_seconds,
        } => {
            let seconds = background_after(*setting, env.as_deref(), *default_seconds);
            json!({ "op": "background-after", "seconds": number(seconds) })
        }
        BashPlanFacts::Run { .. } => run(facts).ok_or("bash-plan run")?,
        BashPlanFacts::KnownLong { command, patterns } => {
            json!({ "op": "known-long", "long": known_long(command, patterns) })
        }
        BashPlanFacts::SleepHint {
            command,
            has_notify_tool,
        } => {
            let mut plan = json!({ "op": "sleep-hint" });
            if let Some(hint) = sleep_hint(command, *has_notify_tool) {
                plan["hint"] = Value::String(hint);
            }
            plan
        }
        BashPlanFacts::Budget {
            max_bytes,
            max_output_tokens,
            default_bytes,
            default_lines,
        } => budget(
            *max_bytes,
            *max_output_tokens,
            *default_bytes,
            *default_lines,
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        KNOWN_LONG, LEADING_SLEEP, NEVER_EXITS, POLL_SLEEP, SLEEP_AMOUNT, is_match, sleep_hint,
    };

    #[test]
    fn all_static_bash_plan_regexes_initialize_and_match() {
        assert!(is_match(&NEVER_EXITS, "tail -f app.log"));
        assert!(is_match(&KNOWN_LONG, "cargo test"));
        assert!(is_match(&LEADING_SLEEP, "  sleep 5"));
        assert!(is_match(&POLL_SLEEP, "while true; do sleep 1; done"));
        assert!(is_match(&SLEEP_AMOUNT, "sleep 30"));
        assert!(sleep_hint("sleep 30", true).is_some());
        assert!(sleep_hint("sleep 1", true).is_none());
    }
}
