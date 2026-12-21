//! What sed's words say and what its script writes. Ports `shell/sed-script.ts`.

use super::forms::Word;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Default)]
struct SedWords {
    operands: Vec<Word>,
    expressions: Vec<Word>,
    script_file: bool,
    in_place: bool,
}

/// Whether the long option `name` (without its value) spells `full` or an abbreviation of it.
fn spells(name: &str, full: &str) -> bool {
    name.len() > 2 && full.starts_with(name)
}

fn sed_words(words: &[Word]) -> SedWords {
    let mut found = SedWords::default();
    let mut options = true;
    let mut at = 0;
    while at < words.len() {
        let word = &words[at];
        let plain = word
            .as_deref()
            .is_none_or(|w| !w.starts_with('-') || w == "-");
        if options && word.as_deref() == Some("--") {
            options = false;
        } else if !options || plain {
            found.operands.push(word.clone());
        } else if let Some(word) = word.as_deref().filter(|w| w.starts_with("--")) {
            let equals = word.find('=');
            let name = equals.map_or(word, |e| &word[..e]);
            let (expression, file) = (spells(name, "--expression"), spells(name, "--file"));
            if spells(name, "--in-place") {
                found.in_place = true;
            }
            if !expression && !file && !spells(name, "--line-length") {
                at += 1;
                continue;
            }
            let value: Word = match equals {
                None => {
                    at += 1;
                    words.get(at).cloned().flatten()
                }
                Some(e) => Some(word[e + 1..].to_owned()),
            };
            if expression {
                found.expressions.push(value);
            }
            if file {
                found.script_file = true;
            }
        } else if let Some(word) = word.as_deref() {
            if word == "-i" && words.get(at + 1).and_then(|w| w.as_deref()) == Some("") {
                found.in_place = true;
                at += 2;
                continue;
            }
            let chars: Vec<char> = word.chars().collect();
            for letter in 1..chars.len() {
                let flag = chars[letter];
                if flag == 'i' || flag == 'I' {
                    found.in_place = true;
                }
                if flag == 'I' && letter == chars.len() - 1 {
                    at += 1;
                }
                if flag == 'i' || flag == 'I' {
                    break;
                }
                if flag != 'e' && flag != 'f' && flag != 'l' {
                    continue;
                }
                let value: Word = if letter == chars.len() - 1 {
                    at += 1;
                    words.get(at).cloned().flatten()
                } else {
                    Some(chars[letter + 1..].iter().collect())
                };
                if flag == 'e' {
                    found.expressions.push(value);
                }
                if flag == 'f' {
                    found.script_file = true;
                }
                break;
            }
        }
        at += 1;
    }
    found
}

/// Whether sed edits files in place: `-i`, `--in-place` or BSD `-I`, also in a cluster.
pub(crate) fn sed_in_place(words: &[Word]) -> bool {
    sed_words(words).in_place
}

/// The files `sed -i` (or `-I`) rewrites: the operands less the script.
pub(crate) fn sed_files(words: &[Word]) -> Vec<Word> {
    let found = sed_words(words);
    let scripted = !found.expressions.is_empty() || found.script_file;
    if scripted || found.operands.first().is_some_and(Option::is_none) {
        found.operands
    } else {
        found.operands.into_iter().skip(1).collect()
    }
}

/// The files a sed script writes, and why the guard cannot read all of it.
pub(crate) struct SedWrites {
    pub(crate) writes: Vec<String>,
    pub(crate) unread: Option<String>,
}

const STREAMS: [&str; 2] = ["/dev/stdout", "/dev/stderr"];
const BARE: &str = "=dDgGhHnNpPxzF";
const LABELS: &str = ":btTv";

struct Scan {
    script: Vec<char>,
    at: usize,
    writes: Vec<String>,
}

impl Scan {
    fn cur(&self) -> Option<char> {
        self.script.get(self.at).copied()
    }
    fn blank(&mut self) {
        while matches!(self.cur(), Some(' ' | '\t')) {
            self.at += 1;
        }
    }
    fn digits(&mut self) {
        while self.cur().is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
    }
    fn step(&mut self) {
        self.at += 1;
        self.digits();
    }
    fn rest_of_line(&mut self, stops: &str) -> String {
        let from = self.at;
        while self.at < self.script.len() && !stops.contains(self.script[self.at]) {
            self.at += 1;
        }
        self.script[from..self.at].iter().collect()
    }
    fn file(&mut self) {
        let line = self.rest_of_line("\n");
        let name = line.trim_start_matches([' ', '\t']);
        if !name.is_empty() && !STREAMS.contains(&name) {
            self.writes.push(name.to_owned());
        }
    }
    /// Reads up to the unescaped `delimiter` closing a part; a regular expression also tracks bracket expressions.
    fn part(&mut self, delimiter: Option<char>, regex: bool) -> Option<&'static str> {
        let Some(delimiter) = delimiter.filter(|d| *d != '\n' && *d != '\\') else {
            return Some("has a missing or invalid delimiter");
        };
        let mut bracket: Option<usize> = None;
        while self.at < self.script.len() {
            let c = self.script[self.at];
            self.at += 1;
            if c == '\\' {
                self.at += 1;
            } else if c == delimiter {
                return if bracket.is_none() {
                    None
                } else {
                    Some("uses its delimiter inside a bracket expression")
                };
            } else if regex && c == '[' && bracket.is_none() {
                if self.cur() == Some('^') {
                    self.at += 1;
                }
                bracket = Some(self.at);
            } else if c == ']' && bracket.is_some_and(|b| self.at - 1 > b) {
                bracket = None;
            }
        }
        Some("has an unterminated part")
    }
    fn address(&mut self) -> Option<&'static str> {
        let c = self.cur();
        if c == Some('/') || c == Some('\\') {
            let delimiter = if c == Some('/') {
                Some('/')
            } else {
                self.at += 1;
                self.cur()
            };
            self.at += 1;
            let wrong = self.part(delimiter, true);
            while matches!(self.cur(), Some('I' | 'M')) {
                self.at += 1;
            }
            return wrong;
        }
        if c == Some('$') {
            self.at += 1;
        }
        self.digits();
        if self.cur() == Some('~') {
            self.step();
        }
        None
    }
}

fn odd_backslashes(line: &str) -> bool {
    let trailing = line.chars().rev().take_while(|c| *c == '\\').count();
    trailing % 2 == 1
}

fn sed_script_writes(script: &str) -> SedWrites {
    let mut scan = Scan {
        script: script.chars().collect(),
        at: 0,
        writes: Vec::new(),
    };
    macro_rules! unread {
        ($why:expr) => {
            return SedWrites {
                writes: scan.writes,
                unread: Some(($why).to_owned()),
            }
        };
    }
    while scan.at < scan.script.len() {
        let c = scan.script[scan.at];
        if c.is_whitespace() || c == ';' || c == '}' {
            scan.at += 1;
            continue;
        }
        let mut wrong = scan.address();
        if wrong.is_none() && scan.cur() == Some(',') {
            scan.at += 1;
            scan.blank();
            if matches!(scan.cur(), Some('+' | '~')) {
                scan.step();
            } else {
                wrong = scan.address();
            }
        }
        if let Some(why) = wrong {
            unread!(why);
        }
        scan.blank();
        while scan.cur() == Some('!') {
            scan.at += 1;
            scan.blank();
        }
        let command = scan.cur();
        scan.at += 1;
        let Some(command) = command else {
            unread!("has an address without a command");
        };
        if matches!(command, '{' | '#' | 'r' | 'R') {
            if command != '{' {
                scan.rest_of_line("\n");
            }
            continue;
        } else if command == 'w' || command == 'W' {
            scan.file();
            continue;
        } else if matches!(command, 'a' | 'i' | 'c') {
            scan.blank();
            if scan.cur() == Some('\\') {
                scan.at += if scan.script.get(scan.at + 1) == Some(&'\n') {
                    2
                } else {
                    1
                };
            }
            while odd_backslashes(&scan.rest_of_line("\n")) && scan.at < scan.script.len() {
                scan.at += 1;
            }
            continue;
        } else if command == 's' || command == 'y' {
            let delimiter = scan.cur();
            scan.at += 1;
            wrong = scan.part(delimiter, command == 's');
            if wrong.is_none() {
                wrong = scan.part(delimiter, false);
            }
            if let Some(why) = wrong {
                unread!(why);
            }
            if command == 's' {
                while scan
                    .cur()
                    .is_some_and(|c| "gpiImM".contains(c) || c.is_ascii_digit())
                {
                    scan.at += 1;
                }
                if scan.cur() == Some('e') {
                    unread!("runs the pattern space as a command (the `e` flag)");
                }
                if scan.cur() == Some('w') {
                    scan.at += 1;
                    scan.file();
                    continue;
                }
            }
        } else if LABELS.contains(command) {
            scan.rest_of_line(";\n");
        } else if "qQlL".contains(command) {
            scan.blank();
            scan.digits();
        } else if command == 'e' {
            unread!("runs a command (`e`)");
        } else if !BARE.contains(command) {
            unread!(format!(
                "has a command the guard does not know (`{command}`)"
            ));
        }
        scan.blank();
        if scan.at < scan.script.len() && !";\n}#".contains(scan.script[scan.at]) {
            unread!("has text after a command");
        }
    }
    SedWrites {
        writes: scan.writes,
        unread: None,
    }
}

static ARITHMETIC: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"\$\(\([^()$`\\]*\)\)"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = &*ARITHMETIC;
}

/// A sed script word spelled only from text and `$((…))` arithmetic (`"$((n+1))p"`), with each arithmetic read as `0`:
/// a number cannot start a command, so the commands the script holds are the ones the line spells. `None` when the
/// word holds any other expansion, quote or escape.
pub(crate) fn arithmetic_script(raw: &str) -> Option<String> {
    let inner = raw
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or(raw);
    if !ARITHMETIC.is_match(inner) {
        return None;
    }
    let plain = ARITHMETIC.replace_all(inner, "0");
    (!plain.contains(['$', '`', '\\', '"', '\'', '(', ')'])).then(|| plain.into_owned())
}

/// The files sed writes by its script, from its words after `sed`.
pub(crate) fn sed_writes(words: &[Word]) -> SedWrites {
    let found = sed_words(words);
    let parts: Vec<Word> = if !found.expressions.is_empty() || found.script_file {
        found.expressions
    } else {
        found.operands.into_iter().take(1).collect()
    };
    let mut scanned = if parts.iter().any(Option::is_none) {
        SedWrites {
            writes: Vec::new(),
            unread: Some("is an expansion the guard cannot read".to_owned()),
        }
    } else {
        sed_script_writes(
            &parts
                .iter()
                .flatten()
                .cloned()
                .collect::<Vec<_>>()
                .join("\n"),
        )
    };
    if found.script_file && scanned.unread.is_none() {
        scanned.unread = Some("is a file (`-f`) the guard does not read".to_owned());
    }
    scanned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(words: &[&str]) -> Vec<Word> {
        words.iter().map(|w| Some((*w).to_owned())).collect()
    }

    #[test]
    fn a_write_command_names_its_file() {
        assert_eq!(sed_writes(&w(&["w out.txt"])).writes, vec!["out.txt"]);
        assert_eq!(sed_writes(&w(&["s/a/b/w log"])).writes, vec!["log"]);
        assert!(sed_writes(&w(&["s/a/b/e"])).unread.is_some());
        assert!(sed_writes(&w(&["-n", "1,5p", "f"])).writes.is_empty());
    }

    #[test]
    fn arithmetic_in_a_script_is_a_number() {
        assert_eq!(arithmetic_script("\"$((n+1))p\"").as_deref(), Some("0p"));
        assert_eq!(
            arithmetic_script("$((1+1)),$((2*3))p").as_deref(),
            Some("0,0p")
        );
        assert_eq!(arithmetic_script("\"$(cmd)p\""), None);
        assert_eq!(arithmetic_script("\"$x$((1))p\""), None);
        assert_eq!(arithmetic_script("1,5p"), None);
    }

    #[test]
    fn in_place_forms_are_seen() {
        assert!(sed_in_place(&w(&["-i", "s/a/b/", "f"])));
        assert!(sed_in_place(&w(&["-nI.bak", "s/a/b/", "f"])));
        assert!(!sed_in_place(&w(&["-n", "1p", "f"])));
    }
}
