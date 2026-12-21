//! What an awk call changes on its own and why the guard cannot read all of it (a fail-safe allowlist). Ports
//! `shell/awk-program.ts`.

use super::forms::{Word, awk_words};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

fn in_place_takes(word: &str, next: &Word) -> Option<usize> {
    let inplace = |value: Option<&str>| {
        value.is_some_and(|v| {
            let stem = v.strip_suffix(".awk").unwrap_or(v);
            stem == "inplace"
        })
    };
    if word == "-i" {
        return inplace(next.as_deref()).then_some(1);
    }
    if let Some(rest) = word.strip_prefix("-i") {
        return inplace(Some(rest)).then_some(0);
    }
    // `^--([a-z]+)(?:=(.*))?$`
    let body = word.strip_prefix("--")?;
    let (name, value) = match body.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (body, None),
    };
    if name.is_empty()
        || !name.chars().all(|c| c.is_ascii_lowercase())
        || !"include".starts_with(name)
    {
        return None;
    }
    if let Some(value) = value {
        return inplace(Some(value)).then_some(0);
    }
    inplace(next.as_deref()).then_some(1)
}

struct AwkCall {
    program: Word,
    has_program: bool,
    option: Option<String>,
    dynamic_option: Option<String>,
    in_place: bool,
    files: Vec<Word>,
}

static SHORT_WITH_VALUE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^-[fEilWe]$"));
static LONG_WITH_VALUE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^--(?:file|exec|include|load|source)$"));
static PROGRAM_FILE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[fE]|--(?:file|exec))(?:$|=)|^-[fE]."));
static FV_ATTACHED: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[Fv]."));

fn test(re: &LazyLock<Regex>, word: &str) -> bool {
    re.is_match(word)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*SHORT_WITH_VALUE,
        &*LONG_WITH_VALUE,
        &*PROGRAM_FILE,
        &*FV_ATTACHED,
    );
}

fn read_call(words: &[Word]) -> AwkCall {
    let mut in_place = false;
    let mut option: Option<String> = None;
    let mut dynamic_option: Option<String> = None;
    let mut program_file = false;
    let mut at = 0;
    while at < words.len() {
        let word = &words[at];
        if word.as_deref() == Some("--") {
            at += 1;
            break;
        }
        let Some(word) = word.as_deref().filter(|w| *w != "-" && w.starts_with('-')) else {
            break;
        };
        if word == "-F" || word == "-v" {
            at += 1;
            if words.get(at).is_none_or(Option::is_none) && dynamic_option.is_none() {
                dynamic_option = Some(word.to_owned());
            }
            at += 1;
            continue;
        }
        if test(&FV_ATTACHED, word) {
            at += 1;
            continue;
        }
        if let Some(takes) = in_place_takes(word, words.get(at + 1).unwrap_or(&None)) {
            in_place = true;
            at += takes + 1;
            continue;
        }
        if option.is_none() {
            option = Some(word.to_owned());
        }
        if test(&PROGRAM_FILE, word) {
            program_file = true;
        }
        if test(&SHORT_WITH_VALUE, word) || test(&LONG_WITH_VALUE, word) {
            at += 1;
        }
        at += 1;
    }
    let at = at.min(words.len());
    if program_file {
        return AwkCall {
            program: None,
            has_program: false,
            option,
            dynamic_option,
            in_place,
            files: words[at..].to_vec(),
        };
    }
    AwkCall {
        program: words.get(at).cloned().flatten(),
        has_program: at < words.len(),
        option,
        dynamic_option,
        in_place,
        files: words.iter().skip(at + 1).cloned().collect(),
    }
}

/// Returns true if `program` contains a `>` that could be an output redirection
/// (`>>`, any `>` at parenthesis depth 0, any `/` outside strings/comments that could
/// hide quotes or parens inside a regex literal, or unbalanced parens / unclosed strings).
/// In POSIX/GNU AWK, a single `>` inside `(...)` is always a relational comparison, never a file redirect.
fn has_possible_redirect(program: &str) -> bool {
    if !program.contains('>') {
        return false;
    }
    let bytes = program.as_bytes();
    let mut i = 0;
    let mut paren_depth: usize = 0;
    let mut in_string = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'#' => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'\\' => {
                i += 2;
                continue;
            }
            b'"' => in_string = true,
            // `/` can start an AWK regex literal containing `"`, `(` or `)`: fail closed when `>` is present.
            b'/' => return true,
            b'(' => paren_depth += 1,
            b')' => {
                if paren_depth == 0 {
                    return true;
                }
                paren_depth -= 1;
            }
            b'>' if bytes.get(i + 1) == Some(&b'>') || paren_depth == 0 => return true,
            _ => {}
        }
        i += 1;
    }
    in_string || paren_depth != 0
}

/// Text that makes an awk program uncertain, in the order the TypeScript list checks it.
fn unread_reason(program: &str) -> Option<&'static str> {
    if program.contains("\\\n") || program.contains("\\\r\n") {
        Some("continues a line with a backslash-newline")
    } else if has_possible_redirect(program) {
        Some("has `>` (`print > f` writes a file; the guard does not tell a comparison apart)")
    } else if program.contains('|') {
        Some(
            "has `|` (`print | cmd` and `cmd | getline` run a command; the guard does not tell a regex or string apart)",
        )
    } else if program.contains('@') {
        Some("has `@` (an indirect call `@f()`, `@include` or `@load`)")
    } else if program.contains("system") {
        Some("names `system` (`system()` runs a command)")
    } else if program.contains("getline") {
        Some("names `getline` (it reads from a file or a command)")
    } else if program.contains("close") || program.contains("fflush") {
        Some("names `close` or `fflush` (they act on a command or file the program opened)")
    } else {
        None
    }
}

fn awk_uncertainty(call: &AwkCall) -> Option<String> {
    if let Some(option) = &call.option {
        return Some(format!(
            "awk's program runs with `{option}`, outside the options the guard reads (`-F`, `-v`, `--`)"
        ));
    }
    if let Some(option) = &call.dynamic_option {
        return Some(format!(
            "awk's `{option}` value is missing or an unquoted/dynamic expansion the guard cannot read"
        ));
    }
    if !call.has_program {
        return None;
    }
    let Some(program) = &call.program else {
        return Some("awk's program is an expansion the guard cannot read".to_owned());
    };
    unread_reason(program).map(|why| format!("awk's program {why}"))
}

const IN_PLACE_LOAD: &str = "`-i inplace` loads inplace.awk through AWKPATH, which looks in `.` first and which the command can set";

/// The effect of a call to `name` with words `rest` when it runs an awk.
pub(crate) struct AwkEffect {
    pub(crate) because: Option<String>,
    pub(crate) in_place: Option<(String, Vec<Word>)>,
}

pub(crate) fn awk_effect(name: &str, rest: &[Word]) -> Option<AwkEffect> {
    let words = awk_words(name, rest)?;
    let call = read_call(words);
    let because =
        awk_uncertainty(&call).or_else(|| call.in_place.then(|| format!("awk's {IN_PLACE_LOAD}")));
    let label = if words.len() == rest.len() {
        name.to_owned()
    } else {
        format!(
            "{name} {}",
            rest.first().cloned().flatten().unwrap_or_default()
        )
    };
    let in_place = call
        .in_place
        .then(|| (format!("{label} -i inplace"), call.files));
    if because.is_none() && in_place.is_none() {
        return None;
    }
    Some(AwkEffect { because, in_place })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(words: &[&str]) -> Vec<Word> {
        words.iter().map(|w| Some((*w).to_owned())).collect()
    }

    #[test]
    fn a_plain_program_is_read_and_a_redirect_or_system_is_not() {
        assert!(awk_effect("awk", &w(&["{print $1}", "f"])).is_none());
        assert!(awk_effect("awk", &w(&["-F", ",", "{print $1}", "f"])).is_none());
        assert!(awk_effect("awk", &w(&["{print > \"x\"}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["BEGIN{system(\"ls\")}"])).is_some());
        assert!(awk_effect("awk", &w(&["-f", "p.awk", "f"])).is_some());
        assert!(awk_effect("cat", &w(&["x"])).is_none());
    }

    fn in_place(name: &str, words: &[&str]) -> Option<Vec<Word>> {
        awk_effect(name, &w(words)).and_then(|effect| effect.in_place.map(|(_, files)| files))
    }

    #[test]
    fn busybox_awk_in_place_is_read_as_busybox_awk() {
        assert_eq!(
            in_place(
                "busybox",
                &["awk", "-i", "inplace", "{ print }", "src/a.ts"]
            ),
            Some(w(&["src/a.ts"]))
        );
        assert!(awk_effect("busybox", &w(&["sed", "-i", "s/a/b/", "src/a.ts"])).is_none());
    }

    #[test]
    fn an_abbreviated_include_is_gawk_in_place() {
        for words in [
            &["--incl=inplace", "{ print }", "src/a.ts"][..],
            &["--incl", "inplace", "{ print }", "src/a.ts"][..],
        ] {
            assert_eq!(in_place("gawk", words), Some(w(&["src/a.ts"])));
        }
    }

    #[test]
    fn in_place_targets_stay_next_to_an_option_outside_the_allowlist() {
        for words in [
            &["-b", "-i", "inplace", "{ print }", "src/a.ts"][..],
            &["-i", "inplace", "-b", "{ print }", "src/a.ts"][..],
            &["--posix", "--include=inplace", "{ print }", "src/a.ts"][..],
            &["-i", "inplace", "-W", "posix", "{ print }", "src/a.ts"][..],
        ] {
            let effect = awk_effect("gawk", &w(words)).expect("an effect");
            assert_eq!(
                effect.in_place.map(|(_, files)| files),
                Some(w(&["src/a.ts"]))
            );
            assert!(
                effect
                    .because
                    .is_some_and(|why| why.contains("outside the options the guard reads"))
            );
        }
    }

    #[test]
    fn parenthesized_gt_comparisons_are_allowed_and_redirects_are_refused() {
        // Parenthesized comparisons are guaranteed relational in POSIX/GNU AWK.
        assert!(awk_effect("awk", &w(&["{k=($3>0&&$4==0)?\"A\":\"B\"; print k}", "f"])).is_none());
        assert!(awk_effect("awk", &w(&["{if ($1 > 10) print $1}", "f"])).is_none());
        assert!(awk_effect("awk", &w(&["{print ($1 > $2)}", "f"])).is_none());

        // Top-level redirects, append redirects, and spoofed parens stay refused.
        assert!(awk_effect("awk", &w(&["{print $1 > \"out\"}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["{printf(\"%s\", $1) > \"out\"}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["{print (\"(\") > \"out\"}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["{print $1 >> \"out\"}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["{($1 >> \"out\")}", "f"])).is_some());
        assert!(awk_effect("awk", &w(&["/\\(/ {print $1 > \"out\"} /\\)/", "f"])).is_some());
        assert!(
            awk_effect(
                "awk",
                &w(&[
                    "function f() { return /\"/ } { print > \"src/a.ts\"; y = \"z\" }",
                    "src/a.ts",
                ]),
            )
            .is_some()
        );
        assert!(awk_effect("awk", &w(&["{ if (/x>y/) print }", "src/a.ts"])).is_some());
        assert!(awk_effect("awk", &w(&["# (\n{print $1 > \"out\"}", "f"])).is_some());
    }

    #[test]
    fn a_program_file_makes_every_operand_an_in_place_target() {
        let effect = awk_effect(
            "gawk",
            &w(&["-f", "p.awk", "-i", "inplace", "src/a.ts", "src/b.ts"]),
        )
        .expect("an effect");
        assert_eq!(
            effect.in_place.map(|(_, files)| files),
            Some(w(&["src/a.ts", "src/b.ts"]))
        );
        assert!(effect.because.is_some());
    }
}
