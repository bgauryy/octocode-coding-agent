//! The paths a bash command may change, for the reservation check (`reservationTargets`): the writes the parse found,
//! and when it could not read the line, every path-like word, so a peer's reserved file still blocks it. Also
//! `plainReader` (a one-command reader judged by text alone) and `withoutHeredocBodies`.

use super::ast::parse_bash;
use super::mutation::shell_mutation;
use super::readers::reads;
use regex::Regex;
use std::sync::LazyLock;

/// One word of a plain command: literal characters and quoted text with no expansion (`$`, backtick, `\`, `!`) in it.
const PLAIN_WORD: &str = r#"(?:[A-Za-z0-9_@%+=:,./~-]|'[^']*'|"[^"$`\\!]*")+"#;
static PLAIN_COMMAND: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^[ \t]*{PLAIN_WORD}(?:[ \t]+{PLAIN_WORD})*[ \t]*$"
    ))
    .ok()
});
static PLAIN_TOKEN: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(PLAIN_WORD).ok());
static QUOTED: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"'([^']*)'|"([^"]*)""#).ok());
static PROGRAM: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9_.-]*$").ok());
/// `sed -n 'A,Bp'`: the one `sed` form that prints lines and cannot write (`w`), run (`e`) or edit in place (`-i`).
static SED_PRINT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[0-9]+(?:,(?:[0-9]+|\$))?p$").ok());
static BACKTICKS: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"`([^`]*)`").ok());
static SPLIT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r#"[\s;&|<>()`'"=]+"#).ok());

fn is(re: &LazyLock<Option<Regex>>, text: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(text))
}

/// Whether `command` is one plain simple command that only reads, judged by its text alone (`plainReader`): words with
/// no operator, redirection, expansion, glob or line break, a reader (`reads`), or `sed -n 'A,Bp'`.
pub(crate) fn plain_reader(command: &str) -> bool {
    if !is(&PLAIN_COMMAND, command) {
        return false;
    }
    let (Some(token), Some(quoted)) = (PLAIN_TOKEN.as_ref(), QUOTED.as_ref()) else {
        return false;
    };
    let tokens: Vec<String> = token
        .find_iter(command)
        .map(|word| {
            quoted
                .replace_all(word.as_str(), |found: &regex::Captures<'_>| {
                    found
                        .get(1)
                        .or_else(|| found.get(2))
                        .map_or(String::new(), |m| m.as_str().to_owned())
                })
                .into_owned()
        })
        .collect();
    let Some(name) = tokens.first() else {
        return false;
    };
    if !is(&PROGRAM, name) {
        return false;
    }
    if name == "sed" {
        return tokens.get(1).map(String::as_str) == Some("-n")
            && tokens.get(2).is_some_and(|script| is(&SED_PRINT, script))
            && tokens.iter().skip(3).all(|word| !word.starts_with('-'));
    }
    let words: Vec<Option<String>> = tokens.into_iter().map(Some).collect();
    reads(&words, None, None)
}

/// `command` without the here-document bodies, which the shell reads as data and expands no glob in: a quoted
/// delimiter's body goes whole, an unquoted one keeps only its `$(…)` and backticks. The command as given when it does
/// not parse (`withoutHeredocBodies`).
pub(crate) fn without_heredoc_bodies(command: &str) -> String {
    parse_bash(command, |ast, root| {
        let mut out = String::new();
        let mut from = 0;
        for redirect in ast.descendants(root, &["heredoc_redirect"]) {
            let children = ast.children(redirect);
            let Some(body) = children.iter().find(|child| child.kind() == "heredoc_body") else {
                continue;
            };
            let start = children
                .iter()
                .find(|child| child.kind() == "heredoc_start")
                .map_or("", |node| ast.text(*node));
            let text = ast.text(*body);
            let Some(found) = command.get(from..).and_then(|rest| rest.find(text)) else {
                continue;
            };
            let at = from + found;
            out.push_str(&command[from..at]);
            if !start.contains(['\'', '"', '\\']) {
                let mut runs: Vec<&str> = ast
                    .descendants(*body, &["command_substitution"])
                    .into_iter()
                    .map(|node| ast.text(node))
                    .collect();
                if let Some(re) = BACKTICKS.as_ref() {
                    runs.extend(
                        re.captures_iter(text)
                            .map(|found| found.get(1).map_or("", |m| m.as_str())),
                    );
                }
                out.push_str(&runs.join("\n"));
            }
            out.push('\n');
            from = at + text.len();
        }
        out.push_str(&command[from..]);
        out
    })
    .unwrap_or_else(|| command.to_owned())
}

/// The paths `command` may change, for the reservation check (`reservationTargets`): the parse's writes, and when the
/// parse could not read the line (and it is no plain reader), also each word that could be a path.
pub(crate) fn reservation_targets(command: &str) -> Vec<String> {
    let found = shell_mutation(command, 0);
    if !found.unparsed {
        return found.writes;
    }
    unparsed_targets(command, found.writes)
}

/// The targets of a line the parse could not read: none for a plain reader, else `writes` and every path-like word.
fn unparsed_targets(command: &str, writes: Vec<String>) -> Vec<String> {
    if plain_reader(command) {
        return writes;
    }
    let mut targets = writes;
    let stripped = without_heredoc_bodies(command);
    let Some(split) = SPLIT.as_ref() else {
        return targets;
    };
    for word in split.split(&stripped) {
        if word.is_empty()
            || word.starts_with('-')
            || word.contains(['$', '*', '?', '[', ']', '{', '}'])
        {
            continue;
        }
        if !targets.iter().any(|seen| seen == word) {
            targets.push(word.to_owned());
        }
    }
    targets
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_readers_by_text() {
        assert!(plain_reader("ls a.ts"));
        assert!(plain_reader("rg x 'a b.ts'"));
        assert!(plain_reader("sed -n '1,5p' a.ts"));
        assert!(!plain_reader("sed -i s/a/b/ a.ts"));
        assert!(!plain_reader("ls $D"));
        assert!(!plain_reader("ls a | rm b"));
        assert!(!plain_reader("rm a"));
    }

    #[test]
    fn heredoc_bodies_drop_but_unquoted_substitutions_stay() {
        assert_eq!(
            without_heredoc_bodies("cat <<'EOF' > f\nsrc/a.ts\nEOF"),
            "cat <<'EOF' > f\n\nEOF"
        );
        let kept = without_heredoc_bodies("cat <<EOF\nx $(rm b) y\nEOF");
        assert!(kept.contains("$(rm b)"));
        assert!(!kept.contains(" y"));
        assert_eq!(without_heredoc_bodies("echo 'open"), "echo 'open");
    }

    /// The cases of `reservation-unparsed-reads.test.ts`, on the path a line takes when its parse failed.
    #[test]
    fn unparsed_fallback_keeps_plain_reads_and_reserves_the_rest() {
        for command in [
            "ls a.ts",
            "ls -la src/a.ts",
            "stat a.ts",
            "rg x a.ts",
            "rg 'two words' src/a.ts",
            "grep -n \"x\" a.ts",
            "cat a.ts",
            "head -n 5 a.ts",
            "wc -l a.ts",
            "sed -n '1,5p' a.ts",
            "sed -n 3p a.ts",
            "sed -n '10,$p' a.ts",
            "git diff a.ts",
            "git log -n 3 a.ts",
        ] {
            assert!(plain_reader(command), "{command}");
            assert!(
                unparsed_targets(command, Vec::new()).is_empty(),
                "{command}"
            );
        }
        for command in [
            "echo x > a.ts",
            "echo x >> a.ts",
            "cat b > a.ts",
            "cat a.ts > b",
            "tee a.ts",
            "rm a.ts",
            "cp b a.ts",
            "mv b a.ts",
            "touch a.ts",
            "sed -i s/a/b/ a.ts",
            "sed -i.bak s/a/b/ a.ts",
            "sed -n '1,5p' -i a.ts",
            "sed -n '1,5w a.ts' b",
            "sed -n '1,5p;w a.ts' b",
            "sed -n -f a.ts b",
            "sed s/a/b/ a.ts",
            "sort -o a.ts b",
            "sort --output=a.ts b",
            "sort --out a.ts b",
            "uniq b a.ts",
            "find . -name a.ts -delete",
            "find . -fprint a.ts",
            "rg --pre a.ts x b",
            "tree -o a.ts",
            "git diff --output=a.ts",
            "git checkout a.ts",
            "git -c core.pager=x log a.ts",
            "ls a.ts; rm a.ts",
            "ls a.ts && rm a.ts",
            "ls a.ts | tee a.ts",
            "ls a.ts\nrm a.ts",
            "ls $(rm a.ts)",
            "ls `rm a.ts`",
            "FOO=1 ls a.ts",
            "xargs rm a.ts",
            "sudo rm a.ts",
            "sh -c 'rm a.ts'",
            "./ls a.ts",
            "ls a.ts &",
        ] {
            assert!(!plain_reader(command), "{command}");
            assert!(
                unparsed_targets(command, Vec::new())
                    .iter()
                    .any(|t| t == "a.ts"),
                "{command}"
            );
        }
        for command in [
            "ls $F",
            "cat \"$F\"",
            "ls *.ts",
            "ls a\\ b",
            "cat !x",
            "echo \"a!b\"",
            "ls ~/a #x",
        ] {
            assert!(!plain_reader(command), "{command}");
        }
    }

    #[test]
    fn unparsed_lines_reserve_every_path_like_word() {
        assert_eq!(
            reservation_targets("echo hi > out.txt"),
            vec!["out.txt".to_owned()]
        );
        let targets = reservation_targets("echo 'open > src/a.ts");
        assert!(targets.iter().any(|t| t == "src/a.ts"));
        assert!(!targets.iter().any(|t| t.starts_with('-')));
    }
}
