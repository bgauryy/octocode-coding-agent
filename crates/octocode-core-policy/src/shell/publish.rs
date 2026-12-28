//! Commands that are `shell.publish`: they publish a package or an image, change GitHub, point git at another remote, or
//! start something that outlives the session. The program is read past wrappers and inside `sh -c`; a dry run, a help call
//! and a command the parse cannot read are none.

use super::commands::parsed_shell;
use super::forms::{Word, git_command};
use super::landing::stdin_feeds;
use super::tables::TABLES;
use super::words::base;

/// Global options that take the next word as their value, by program.
const NODE_VALUES: &[&str] = &[
    "-w",
    "--workspace",
    "-F",
    "--filter",
    "-C",
    "--dir",
    "--prefix",
    "--cwd",
    "--registry",
    "--tag",
    "--access",
    "--otp",
    "--userconfig",
    "--globalconfig",
    "--loglevel",
    "--cache",
    "--scope",
];
const CARGO_VALUES: &[&str] = &["-C", "-Z", "--config", "--color", "--manifest-path"];
const DOCKER_VALUES: &[&str] = &[
    "-c",
    "--context",
    "-H",
    "--host",
    "-l",
    "--log-level",
    "--config",
    "-f",
    "--file",
    "-p",
    "--project-name",
    "--project-directory",
    "--profile",
    "--env-file",
    "--progress",
    "--ansi",
    "--parallel",
    "--builder",
];
const GH_VALUES: &[&str] = &["-R", "--repo", "--hostname"];
/// Options of `gh` commands that take text, which may look like a flag (`--body '--help'`).
const GH_TEXT_VALUES: &[&str] = &[
    "-R",
    "--repo",
    "--hostname",
    "-a",
    "--assignee",
    "-B",
    "--base",
    "-b",
    "--body",
    "-F",
    "--body-file",
    "-c",
    "--comment",
    "--description",
    "-e",
    "--env",
    "-H",
    "--head",
    "-l",
    "--label",
    "-m",
    "--milestone",
    "-n",
    "--notes",
    "--notes-file",
    "--notes-start-tag",
    "-p",
    "--project",
    "-r",
    "--reviewer",
    "-s",
    "--subject",
    "-T",
    "--template",
    "-t",
    "--title",
    "--target",
];
const SYSTEMCTL_VALUES: &[&str] = &["-H", "--host", "-M", "--machine"];

/// `uv` and `poetry` run other programs, so the parse names what they run; these are their own options.
const PYTHON_TOOLS: &[&str] = &["uv", "poetry"];
const PYTHON_VALUES: &[&str] = &[
    "-C",
    "--directory",
    "-P",
    "--project",
    "--config-file",
    "--color",
    "--cache-dir",
];
const GH_FIELDS: &[&str] = &["-f", "-F", "--field", "--raw-field"];
/// Options of `gh api` that take a value: the short letters, which may end a cluster (`-iX DELETE`), and the long names.
const GH_API_LETTERS: &str = "HXfFqtpR";
const GH_API_VALUES: &[&str] = &[
    "--header",
    "--method",
    "--field",
    "--raw-field",
    "--input",
    "--jq",
    "--template",
    "--preview",
    "--cache",
    "--hostname",
    "--repo",
];

/// `gh` groups that only change this machine or read.
const GH_LOCAL_GROUPS: &[&str] = &[
    "alias",
    "attestation",
    "auth",
    "browse",
    "completion",
    "config",
    "extension",
    "help",
    "search",
    "status",
    "version",
];
/// `gh` verbs, beside the reads of `TABLES.gh_reads`, that change nothing on GitHub.
const GH_LOCAL_VERBS: &[&str] = &[
    "check",
    "checkout",
    "clone",
    "co",
    "download",
    "get",
    "logs",
    "read-dir",
    "read-file",
    "set-default",
    "verify",
    "verify-asset",
    "watch",
];
/// `gh repo` groups whose verb is the next word.
const GH_NESTED: &[&str] = &["deploy-key", "autolink", "gitignore", "license"];

/// The words that are not options, past the values of the options in `values`.
fn operands<'a>(rest: &'a [String], values: &[&str]) -> Vec<&'a str> {
    let mut found = Vec::new();
    let mut at = 0;
    while at < rest.len() {
        let word = rest[at].as_str();
        if values.contains(&word) {
            at += 2;
            continue;
        }
        if !word.starts_with('-') || word == "-" {
            found.push(word);
        }
        at += 1;
    }
    found
}

fn has(rest: &[String], wanted: &[&str]) -> bool {
    rest.iter().any(|word| wanted.contains(&word.as_str()))
}

fn yarn_publishes(words: &[&str]) -> bool {
    match words {
        ["publish", ..] | ["npm", "publish", ..] => true,
        ["workspace", _, rest @ ..] => yarn_publishes(rest),
        ["workspaces", rest @ ..] => rest.windows(2).any(|pair| pair == ["npm", "publish"]),
        _ => false,
    }
}

/// Whether a field of `gh api graphql` can be a mutation: a `query` that has the word, is read from a file, or that the
/// line does not spell out. `literal` is false for a word as written, with what it expands to unknown.
fn field_mutates(field: &str, literal: bool) -> bool {
    if literal {
        return field.strip_prefix("query=").is_some_and(|query| {
            query.starts_with('@')
                || query
                    .split(|c: char| !c.is_alphanumeric() && c != '_')
                    .any(|word| word == "mutation")
        });
    }
    let named = field
        .trim_start_matches(['"', '\''])
        .split_once('=')
        .map(|(name, _)| name);
    !named.is_some_and(|name| {
        name != "query"
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '[' | ']'))
    })
}

/// The option a word of `gh api` ends with, and the value joined to it (`-iXDELETE`, `--method=DELETE`): `None` for a
/// word that takes no value.
fn api_option(text: &str) -> Option<(String, Option<&str>)> {
    if text.starts_with("--") {
        let (name, value) = match text.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (text, None),
        };
        return GH_API_VALUES
            .contains(&name)
            .then(|| (name.to_owned(), value));
    }
    let letters = text.strip_prefix('-')?;
    let (at, letter) = letters
        .char_indices()
        .take_while(|(_, letter)| letter.is_ascii_alphabetic())
        .find(|(_, letter)| GH_API_LETTERS.contains(*letter))?;
    let value = &letters[at + letter.len_utf8()..];
    let value = value.strip_prefix('=').unwrap_or(value);
    Some((format!("-{letter}"), (!value.is_empty()).then_some(value)))
}

/// Whether a `gh api` call can change something: by its last method, else by the fields that make it a POST. A GraphQL
/// read sends fields too, so there the query decides. A word the line does not spell out is taken as written, with
/// what it expands to unknown.
fn api_changes(rest: &[Word], raws: &[String]) -> bool {
    let word = |at: usize| match rest.get(at) {
        Some(Some(text)) => (text.as_str(), true),
        _ => (raws.get(at).map_or("", String::as_str), false),
    };
    let mut paths: Vec<&str> = Vec::new();
    let mut unknown_words = 0;
    let mut reads = None;
    let mut sends = false;
    let mut mutates = false;
    let mut at = 0;
    while at < rest.len() {
        let (text, literal) = word(at);
        at += 1;
        let Some((option, joined)) = api_option(text) else {
            if !text.starts_with('-') {
                paths.push(text);
                unknown_words += usize::from(!literal);
            }
            continue;
        };
        let (value, literal) = match joined {
            Some(value) => (value, literal),
            None => {
                at += 1;
                word(at - 1)
            }
        };
        match option.as_str() {
            "-X" | "--method" => {
                reads = Some(
                    literal && matches!(value.to_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS"),
                );
            }
            "--input" => (sends, mutates) = (true, true),
            field if GH_FIELDS.contains(&field) => {
                sends = true;
                mutates |= field_mutates(value, literal);
            }
            _ => {}
        }
    }
    if paths
        .get(1)
        .is_some_and(|path| path.trim_matches('/') == "graphql")
    {
        return mutates || unknown_words > 0;
    }
    reads.map_or(sends, |reads| !reads)
}

fn gh_changes(rest: &[String], literals: &[Word], raws: &[String]) -> bool {
    let words = operands(rest, GH_VALUES);
    match words.as_slice() {
        ["api", ..] => api_changes(literals, raws),
        ["codespace" | "cs", "ports", action @ ..] => action.first() == Some(&"visibility"),
        [group, ..] if GH_LOCAL_GROUPS.contains(group) => false,
        ["repo", nested, verb, ..] if GH_NESTED.contains(nested) => gh_verb_changes(verb),
        ["repo", nested] if GH_NESTED.contains(nested) => false,
        [_, verb, ..] => gh_verb_changes(verb),
        _ => false,
    }
}

fn gh_verb_changes(verb: &str) -> bool {
    !TABLES.gh_reads.contains(verb) && !GH_LOCAL_VERBS.contains(&verb) && !verb.ends_with("-list")
}

/// The words of a command, one the parse cannot spell out as an empty operand.
fn spelled(literals: &[Word]) -> Vec<String> {
    literals
        .iter()
        .map(|word| word.clone().unwrap_or_default())
        .collect()
}

/// Whether the call only prints help or what it would do. The value of an option in `values` is no flag.
fn only_shows(rest: &[String], values: &[&str]) -> bool {
    let mut at = 0;
    while at < rest.len() {
        let word = rest[at].as_str();
        if matches!(word, "--help" | "-h" | "--dry-run" | "--dry-run=true") {
            return true;
        }
        at += if values.contains(&word) { 2 } else { 1 };
    }
    false
}

/// The options of `name` whose next word is their value.
fn value_options(name: &str) -> &'static [&'static str] {
    match name {
        "npm" | "pnpm" | "bun" | "yarn" => NODE_VALUES,
        "cargo" => CARGO_VALUES,
        "docker" | "docker-compose" | "podman" => DOCKER_VALUES,
        "gh" => GH_TEXT_VALUES,
        "systemctl" => SYSTEMCTL_VALUES,
        _ => &[],
    }
}

/// Whether a `docker` or `podman` call sends an image to a registry: `push`, or a build told to.
fn image_is_pushed(rest: &[String]) -> bool {
    match operands(rest, DOCKER_VALUES).as_slice() {
        ["push", ..] | ["image" | "manifest" | "compose", "push", ..] => true,
        ["build" | "b", ..]
        | [
            "buildx" | "builder" | "image" | "compose",
            "build" | "b" | "bake",
            ..,
        ] => rest.iter().any(|word| {
            matches!(word.as_str(), "--push" | "--push=true")
                || word.contains("type=registry")
                || word.contains("push=true")
        }),
        _ => false,
    }
}

/// The module `python -m` runs, and the words after it.
fn python_module(literals: &[Word]) -> Option<(&str, usize)> {
    let flag = literals.iter().position(|word| {
        !word
            .as_deref()
            .is_some_and(|word| word.starts_with('-') && word != "-m")
    })?;
    (literals[flag].as_deref() == Some("-m"))
        .then(|| Some((literals.get(flag + 1)?.as_deref()?, flag + 2)))
        .flatten()
}

/// Whether `uv` or `poetry` before the program at `end` is told to publish.
fn python_publishes(literals: &[Word], end: usize) -> bool {
    (0..end).any(|at| {
        let tool = literals[at].as_deref().map_or("", base);
        let rest = spelled(&literals[at + 1..]);
        PYTHON_TOOLS.contains(&tool)
            && !only_shows(&rest, PYTHON_VALUES)
            && operands(&rest, PYTHON_VALUES).first() == Some(&"publish")
    })
}

fn command_publishes(name: &str, literals: &[Word], raws: &[String]) -> bool {
    let rest = &spelled(literals)[..];
    if name.starts_with("python") {
        return python_module(literals).is_some_and(|(module, from)| {
            module == "twine"
                && command_publishes(
                    module,
                    &literals[from..],
                    raws.get(from..).unwrap_or_default(),
                )
        });
    }
    if only_shows(rest, value_options(name)) {
        return false;
    }
    match name {
        "npm" | "pnpm" | "bun" => matches!(
            operands(rest, NODE_VALUES).first(),
            Some(&("publish" | "unpublish"))
        ),
        "yarn" => yarn_publishes(&operands(rest, NODE_VALUES)) && !has(rest, &["-n"]),
        "cargo" => {
            let words = operands(rest, CARGO_VALUES);
            words.iter().find(|word| !word.starts_with('+')) == Some(&"publish")
                && !has(rest, &["-n"])
        }
        "twine" => operands(rest, &[]).first() == Some(&"upload"),
        "gem" => operands(rest, &[]).first() == Some(&"push"),
        "docker" | "docker-compose" | "podman" => image_is_pushed(rest),
        "gh" => gh_changes(rest, literals, raws),
        "git" => {
            let (sub, after) = git_command(literals);
            sub.as_deref() == Some("remote")
                && matches!(
                    after.first().and_then(|word| word.as_deref()),
                    Some("add" | "set-url")
                )
        }
        "crontab" => !has(rest, &["-l"]),
        "at" | "batch" => !has(rest, &["-l", "-c", "-V", "-r", "-d"]),
        "launchctl" => matches!(
            operands(rest, &[]).first(),
            Some(&("load" | "bootstrap" | "enable"))
        ),
        "systemctl" => operands(rest, SYSTEMCTL_VALUES).first() == Some(&"enable"),
        _ => false,
    }
}

/// How deep scripts fed to a shell are followed.
const MAX_FEED_DEPTH: usize = 4;

/// Whether `command` publishes, changes GitHub, adds a git remote or schedules something that outlives the session,
/// itself or in a script a shell reads on standard input.
pub(crate) fn publishes(command: &str) -> bool {
    publishes_at(command, 0)
}

fn publishes_at(command: &str, depth: usize) -> bool {
    let Some(shell) = parsed_shell(command) else {
        return false;
    };
    if depth < MAX_FEED_DEPTH
        && stdin_feeds(command)
            .iter()
            .flatten()
            .any(|script| publishes_at(script, depth + 1))
    {
        return true;
    }
    shell.commands.iter().any(|one| {
        let end = one.program.unwrap_or(one.literals.len());
        if python_publishes(&one.literals, end) {
            return true;
        }
        let Some(Some(program)) = one.program.and_then(|at| one.literals.get(at)) else {
            return false;
        };
        command_publishes(
            base(program),
            &one.literals[end + 1..],
            one.words.get(end + 1..).unwrap_or_default(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_publishes_or_persists_is_recognized_past_wrappers() {
        for command in [
            "npm publish",
            "npm -w pkg publish",
            "yarn npm publish",
            "yarn workspaces foreach -A npm publish",
            "pnpm --filter pkg publish",
            "cargo +nightly publish",
            "docker image push x",
            "gh -R o/r pr comment 3 -b hi",
            "gh repo deploy-key add k.pub",
            "gh project item-add 1",
            "gh api repos/o/r/issues -f title=hi",
            "git -C sub remote add x y",
            "git -C \"$DIR\" remote add x y",
            "crontab",
            "echo x | at now",
            "launchctl bootstrap gui/501 x.plist",
            "systemctl --user enable x",
            "env CI=1 timeout 5 npm publish",
            "cd x && (npm publish)",
            "bash -c 'npm publish'",
            "npm publish $FLAGS",
            "npm unpublish x@1.0.0",
            "pnpm unpublish x",
            "bun unpublish x",
            "uv publish",
            "uv publish dist/x.whl",
            "uv --directory pkg publish",
            "env CI=1 uv publish",
            "poetry publish --build",
            "poetry -C pkg publish",
            "if true; then npm publish; fi",
        ] {
            assert!(publishes(command), "{command}");
        }
    }

    #[test]
    fn a_graphql_call_changes_something_only_by_a_mutation_or_a_query_the_line_does_not_spell_out()
    {
        for command in [
            "gh api graphql -f query='mutation { addStar(input: {}) { clientMutationId } }'",
            "gh api graphql --raw-field query='mutation($id: ID!) { x }' -F id=3",
            "gh api graphql -fquery='mutation { x }'",
            "gh api graphql --field=query='mutation { x }'",
            "gh api -H 'X-A: b' graphql -f query='mutation { x }'",
            "gh api graphql -f query=\"$Q\"",
            "gh api graphql -f \"$FIELD\"",
            "gh api graphql $ARGS",
            "gh api graphql -F query=@change.graphql",
            "gh api graphql --input body.json",
            "gh api graphql --input=body.json",
            "gh api graphql -f query='{x}' -f query='mutation { x }'",
            "gh api -X DELETE repos/o/r -q graphql",
        ] {
            assert!(publishes(command), "{command}");
        }
        for command in [
            "gh api graphql -f query='{x}'",
            "gh api graphql -f query='query($n: Int!) { x(n: $n) }' -F n=3",
            "gh api graphql -F owner=\"$OWNER\" -f query='{x}'",
            "gh api graphql --paginate -X POST -f query='{ mutationCount }'",
            "gh api -H 'X-A: b' graphql -f query='{x}' --jq '.data'",
        ] {
            assert!(!publishes(command), "{command}");
        }
    }

    #[test]
    fn options_and_their_values_are_read_as_the_program_reads_them() {
        for command in [
            "gh api -iX DELETE x",
            "gh api -iXDELETE x",
            "gh api -X GET x -X DELETE",
            "gh api --method=GET x --method=PATCH",
            "gh api -X \"$METHOD\" x",
            "gh api x --input body.json",
            "gh api /graphql -f query='mutation { x }'",
            "gh pr create -t x -b '--help'",
            "gh pr create --title '--dry-run' --body x",
            "npm --loglevel error publish",
            "python -m twine upload dist/*",
            "python3 -m twine upload dist/*",
            "docker compose -f a.yml push",
            "docker-compose -f a.yml push",
            "docker build --push .",
            "docker build -t me/app --push .",
            "docker buildx build --push .",
            "docker buildx bake --push",
            "docker buildx build --output type=registry .",
        ] {
            assert!(publishes(command), "{command}");
        }
        for command in [
            "gh api -X HEAD x",
            "gh api -iX GET x -f q=y",
            "gh api -X DELETE x -X GET",
            "gh api /graphql -f query='{x}'",
            "gh api -i x",
            "gh repo license list",
            "gh repo gitignore view Go",
            "gh codespace logs",
            "gh codespace ports -c name",
            "yarn npm publish -n",
            "npm --loglevel error view x",
            "python -m twine check dist/*",
            "python -m pytest",
            "docker compose -f push.yml up",
            "docker buildx build .",
        ] {
            assert!(!publishes(command), "{command}");
        }
    }

    #[test]
    fn a_script_a_shell_reads_on_standard_input_is_read_too() {
        for command in [
            "echo 'npm publish' | sh",
            "printf 'npm publish' | bash -s",
            "bash <<E\nnpm test\nnpm publish\nE",
            "sh <<< 'npm publish'",
            "bash -euo pipefail -c 'npm publish'",
            "bash -euo pipefail <<E\nnpm publish\nE",
        ] {
            assert!(publishes(command), "{command}");
        }
        for command in [
            "echo 'npm publish'",
            "echo 'npm publish' | cat",
            "cat <<E\nnpm publish\nE",
            "echo 'npm test' | sh",
        ] {
            assert!(!publishes(command), "{command}");
        }
    }

    #[test]
    fn reads_dry_runs_help_and_quoted_text_are_not() {
        for command in [
            "npm run publish",
            "npm run unpublish",
            "npm unpublish x --dry-run",
            "uv publish --dry-run",
            "uv run publish",
            "uv build",
            "echo uv publish",
            "poetry publish --help",
            "poetry run publish",
            "npm publish --dry-run",
            "cargo publish -n",
            "echo npm publish",
            "git commit -m 'npm publish'",
            "gh pr view 3",
            "gh pr checkout 3",
            "gh pr",
            "gh repo deploy-key list",
            "gh project item-list 1",
            "gh api repos/o/r",
            "git remote -v",
            "crontab -l",
            "launchctl list",
            "echo 'open",
        ] {
            assert!(!publishes(command), "{command}");
        }
    }
}
