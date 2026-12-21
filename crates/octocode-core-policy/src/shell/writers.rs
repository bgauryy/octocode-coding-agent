//! What programs that write without a `-o`-style destination in the usual place change: the compressors that replace
//! their operand, `sponge`, `split`, `csplit`, `shuf -o`, `openssl -out`, `less -o`, `xxd` and `ditto`'s output operand,
//! the archive writers and `strip`/`script`. Ports `shell/writers.ts`.

use super::destinations::option_values;
use super::forms::Word;
use super::tables::TABLES;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default)]
pub(crate) struct WriterEffect {
    pub(crate) writes: Vec<Word>,
    pub(crate) areas: Vec<Word>,
    pub(crate) opaque: Option<String>,
}

fn effect(writes: Vec<Word>, areas: Vec<Word>) -> WriterEffect {
    WriterEffect {
        writes,
        areas,
        opaque: None,
    }
}

fn options(words: &[Word]) -> &[Word] {
    let end = words
        .iter()
        .position(|w| w.as_deref() == Some("--"))
        .unwrap_or(words.len());
    &words[..end]
}

/// Whether a short option letter is in a cluster (`-dc`), or a long option (or its `--name=`) is given.
fn given(words: &[Word], letters: &str, long: &[&str]) -> bool {
    options(words).iter().flatten().any(|word| {
        long.iter()
            .any(|name| word == name || word.starts_with(&format!("{name}=")))
            || (!letters.is_empty()
                && !word.starts_with("--")
                && word.starts_with('-')
                && cluster_hit(word, letters))
    })
}

/// `^-[a-zA-Z0-9]*[letters]`
fn cluster_hit(word: &str, letters: &str) -> bool {
    for c in word[1..].chars() {
        if letters.contains(c) {
            return true;
        }
        if !c.is_ascii_alphanumeric() {
            return false;
        }
    }
    false
}

/// The operands of `words`, past options and the values of the options in `valued`; `-` is a stream.
fn operands_without(words: &[Word], valued: &[&str]) -> Vec<Word> {
    let mut found = Vec::new();
    let mut flags = true;
    let mut at = 0;
    while at < words.len() {
        let word = &words[at];
        if flags && word.as_deref() == Some("--") {
            flags = false;
        } else if flags && word.as_deref().is_some_and(|w| valued.contains(&w)) {
            at += 1;
        } else if !flags || word.as_deref().is_none_or(|w| !w.starts_with('-')) {
            found.push(word.clone());
        }
        at += 1;
    }
    found
        .into_iter()
        .filter(|w| w.as_deref() != Some("-"))
        .collect()
}

static ARCHIVE_EXT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"\.[^/.]+$"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = &*ARCHIVE_EXT;
}

fn archive_names(file: &Word, extension: &str) -> Vec<Word> {
    match file {
        None => vec![None],
        Some(f) if ARCHIVE_EXT.is_match(f) => vec![file.clone()],
        Some(f) => vec![file.clone(), Some(format!("{f}{extension}"))],
    }
}

fn compressor(name: &str, rest: &[Word]) -> WriterEffect {
    if given(
        rest,
        "clthVL",
        &[
            "--stdout",
            "--to-stdout",
            "--list",
            "--test",
            "--help",
            "--version",
            "--license",
        ],
    ) {
        return WriterEffect::default();
    }
    let zstd = name.ends_with("zstd");
    let output_dirs = ["--output-dir-flat", "--output-dir-mirror"];
    let valued: &[&str] = if name.contains("zip") && !name.contains("bzip") {
        &["-S", "--suffix"]
    } else {
        &["-S", "-T", "-M"]
    };
    if !zstd {
        return effect(operands_without(rest, valued), Vec::new());
    }
    let output = option_values(rest, "o", &["--output"]);
    let mut all_valued: Vec<&str> = valued.to_vec();
    all_valued.extend(output_dirs);
    let mut writes = operands_without(rest, &all_valued);
    writes.extend(output);
    effect(writes, option_values(rest, "", &output_dirs))
}

fn splitter(name: &str, rest: &[Word]) -> WriterEffect {
    if given(rest, "", &["--help", "--version"]) {
        return WriterEffect::default();
    }
    if name == "csplit" {
        let prefix = option_values(rest, "f", &["--prefix"]);
        return effect(
            if prefix.is_empty() {
                vec![Some("xx".to_owned())]
            } else {
                prefix
            },
            Vec::new(),
        );
    }
    let operands = operands_without(rest, &["-l", "-b", "-n", "-a", "-C", "-t", "-N"]);
    effect(
        vec![
            operands
                .get(1)
                .cloned()
                .flatten()
                .or_else(|| Some("x".to_owned())),
        ],
        Vec::new(),
    )
}

fn archiver(name: &str, rest: &[Word]) -> WriterEffect {
    let none = WriterEffect::default();
    if name == "zip" {
        if given(
            rest,
            "hLv",
            &["--help", "--version", "--license", "--show-files"],
        ) || rest.iter().flatten().any(|w| w == "-sf")
        {
            return none;
        }
        let mut out = option_values(rest, "", &["--output-file"]);
        out.extend(option_values(rest, "O", &[]));
        let archive = operands_without(
            rest,
            &[
                "-b",
                "-n",
                "-t",
                "-tt",
                "-P",
                "-O",
                "-U",
                "-Z",
                "--output-file",
            ],
        )
        .into_iter()
        .next()
        .flatten();
        out.extend(archive_names(&archive, ".zip"));
        return effect(out, Vec::new());
    }
    if TABLES.seven_zip.contains(name) {
        let operands = operands_without(rest, &[]);
        let command = operands.first().cloned().flatten().unwrap_or_default();
        let archive = operands.get(1).cloned().flatten();
        if matches!(command.as_str(), "a" | "u" | "d" | "rn") {
            return effect(archive_names(&archive, ".7z"), Vec::new());
        }
        if matches!(command.as_str(), "x" | "e") {
            let dirs: Vec<Word> = rest
                .iter()
                .flatten()
                .filter(|w| w.starts_with("-o"))
                .map(|w| Some(w[2..].to_owned()))
                .collect();
            return effect(
                Vec::new(),
                if dirs.is_empty() {
                    vec![Some(".".to_owned())]
                } else {
                    dirs
                },
            );
        }
        return none;
    }
    if name == "cpio" {
        let files = option_values(rest, "OF", &["--file"]);
        if given(rest, "o", &["--create"]) {
            return if files.is_empty() {
                none
            } else {
                effect(files, Vec::new())
            };
        }
        if given(rest, "i", &["--extract"]) {
            return effect(Vec::new(), vec![Some(".".to_owned())]);
        }
        if given(rest, "p", &["--pass-through"]) {
            return effect(
                operands_without(rest, &[])
                    .into_iter()
                    .last()
                    .into_iter()
                    .collect(),
                Vec::new(),
            );
        }
        return none;
    }
    // ar: `ar r x.a y`, `ar -rc x.a y`; the operation is the first word.
    let Some(first) = rest.first() else {
        return none;
    };
    let letters = first
        .as_deref()
        .map(|f| f.strip_prefix('-').unwrap_or(f))
        .unwrap_or("");
    if first.is_none() || letters.is_empty() || !letters.chars().all(|c| c.is_ascii_alphabetic()) {
        return none;
    }
    let operation = letters.chars().find(|c| "dmpqrstx".contains(*c));
    let members = operands_without(&rest[1..], &[]);
    match operation {
        Some(op) if "dmqrs".contains(op) => {
            let at = usize::from(letters.contains(['a', 'b', 'i']));
            effect(vec![members.get(at).cloned().flatten()], Vec::new())
        }
        Some('x') => effect(Vec::new(), vec![Some(".".to_owned())]),
        _ => none,
    }
}

fn effect_of(name: &str, rest: &[Word]) -> WriterEffect {
    if TABLES.compressors.contains(name) {
        return compressor(name, rest);
    }
    match name {
        "sponge" => effect(operands_without(rest, &[]), Vec::new()),
        "split" | "csplit" => splitter(name, rest),
        "shuf" => effect(option_values(rest, "o", &["--output"]), Vec::new()),
        "less" => effect(
            option_values(rest, "oO", &["--log-file", "--LOG-FILE"]),
            Vec::new(),
        ),
        "openssl" => {
            let outputs = ["-out", "-keyout", "-outfile", "-writerand"];
            let opts = options(rest);
            let writes = opts
                .iter()
                .enumerate()
                .filter(|(_, w)| w.as_deref().is_some_and(|w| outputs.contains(&w)))
                .map(|(at, _)| rest.get(at + 1).cloned().flatten())
                .collect();
            effect(writes, Vec::new())
        }
        "xxd" => {
            if given(rest, "", &["--help", "--version"]) {
                return WriterEffect::default();
            }
            let operands = operands_without(rest, &["-c", "-g", "-l", "-s", "-o", "-n", "-R"]);
            effect(operands.into_iter().skip(1).take(1).collect(), Vec::new())
        }
        "ditto" => {
            let operands = operands_without(rest, &[]);
            if operands.len() >= 2 {
                return effect(
                    operands.into_iter().last().into_iter().collect(),
                    Vec::new(),
                );
            }
            if given(rest, "x", &[]) && operands.len() == 1 {
                return effect(Vec::new(), vec![Some(".".to_owned())]);
            }
            WriterEffect::default()
        }
        "strip" => {
            if given(rest, "V", &["--help", "--version"]) {
                return WriterEffect::default();
            }
            let output = option_values(rest, "o", &["--output-file"]);
            let valued = ["-K", "-N", "-R", "-O", "-I", "-F", "-o", "--output-file"];
            effect(
                if output.is_empty() {
                    operands_without(rest, &valued)
                } else {
                    output
                },
                Vec::new(),
            )
        }
        "script" => {
            if given(rest, "V", &["--help", "--version"]) {
                return WriterEffect::default();
            }
            let logs = option_values(rest, "IOBT", &[]);
            let bsd_time = |word: &Word, at: usize| {
                at > 0
                    && rest[at - 1].as_deref() == Some("-t")
                    && word.as_deref().is_some_and(|w| {
                        let mut parts = w.splitn(2, '.');
                        let whole = parts.next().unwrap_or("");
                        !whole.is_empty()
                            && whole.chars().all(|c| c.is_ascii_digit())
                            && parts.next().is_none_or(|f| {
                                !f.is_empty() && f.chars().all(|c| c.is_ascii_digit())
                            })
                    })
            };
            let words: Vec<Word> = rest
                .iter()
                .enumerate()
                .filter(|(at, w)| !bsd_time(w, *at))
                .map(|(_, w)| w.clone())
                .collect();
            let operands =
                operands_without(&words, &["-c", "-E", "-m", "-o", "-I", "-O", "-B", "-T"]);
            let mut writes = logs.clone();
            if !operands.is_empty() {
                writes.extend(operands.into_iter().take(1));
            } else if logs.is_empty() {
                writes.push(Some("typescript".to_owned()));
            }
            effect(writes, Vec::new())
        }
        _ => archiver(name, rest),
    }
}

/// What `name` run with `rest` writes, or `None` for a program this does not model.
pub(crate) fn writer_effect(name: &str, rest: &[Word]) -> Option<WriterEffect> {
    if !TABLES.writer_programs.contains(name) {
        return None;
    }
    let mut found = effect_of(name, rest);
    found
        .writes
        .retain(|file| file.as_deref() != Some("/dev/null"));
    Some(found)
}
