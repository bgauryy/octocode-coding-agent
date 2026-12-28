//! Why a shell command is a `shell.destructive` call (`permission/shell/destructive.ts`, `catastrophicCommand`): it wipes
//! `/`, the home folder or the workspace root, removes in a system folder, changes anything in `~/.ssh`, runs `chmod -R`
//! on a protected root, throws away work git cannot bring back, writes a disk device, formats a disk, powers off or is a
//! fork bomb. The part of these that wipes a protected root or a disk is also `shell.catastrophic`. It reads the
//! command's words, so quoting and variable tricks get past it; it is not a security boundary.

use super::find_delete::{FindDelete, find_delete};
use super::forms::{Word, git_options_end};
use super::git_state::{fed_to_pipe, nested_scripts};
use super::words::{
    LITERAL_TILDE, base, expand_braces, js_space, mask, split_commands, split_redirects, unhide,
    words,
};
use crate::paths::canonical_path;
use crate::static_regex;
use regex::Regex;
use std::path::Path;
use std::sync::LazyLock;

/// Where a command runs: the home folder, the workspace it started in and the shell's folder when known (`cd` moves it).
#[derive(Clone, Debug)]
pub(crate) struct Place {
    pub(crate) home: String,
    pub(crate) workspace: Option<String>,
    pub(crate) cwd: Option<String>,
    /// This process's own isolated worktree, whose uncommitted work is only its own to discard.
    pub(crate) own: Option<String>,
}

impl Place {
    fn removal_roots(&self) -> Vec<String> {
        removal_roots(&self.home, self.workspace.as_deref(), self.own.as_deref())
    }
}

static FORK_BOMB: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r":\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:"));
static SYSTEM: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"(?i)^(?:mkfs(?:\.[a-z0-9]+)?|mke2fs|newfs(?:_[a-z0-9]+)?|shutdown|reboot|halt|poweroff)$",
    )
});
static DISKUTIL_ERASE: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"(?i)^(?:erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk|reformat|splitPartition|mergePartitions)$",
    )
});
/// `diskutil` groups whose own verbs erase a volume, a container or a set.
static DISKUTIL_GROUP: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^(?:apfs|ap|cs|coreStorage|appleRAID|ar)$"));
static DISKUTIL_GROUP_ERASE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^(?:delete(?:container|volume\w*|lvg?)?|erase\w*)$"));
static SGDISK_ERASE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[a-zA-Z]*[Zzo]|--zap(?:-all)?|--clear)$"));
static BLOCK_DEVICE: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"(?i)^/dev/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|r?disk\d|disk/by-[a-z]+/.|mapper/.|dm-\d)",
    )
});
/// A last part that takes everything in its folder, or everything hidden in it: `*`, `**`, `.*`, `.[!.]*`, `..?*`.
static WHOLE_FOLDER: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:[*?]*\*|\.\??\??\*|\.\[[!^]\.\]\*?|\.\.\?\*)$"));
/// `~`, `$HOME` and the forms of `${HOME}` that still give the home folder when it is set.
static HOME_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(~|\$HOME|\$\{HOME(?::?[?=-][^}]*|%%?/)?\})(?:/|$)"));
/// `~name`: another user's home, protected like this one.
static USER_HOME: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^~[A-Za-z_][\w.-]*(?:/|$)"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

const SYSTEM_DIRS: &[&str] = &[
    "/usr", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/System",
];
const REMOVERS: &[&str] = &["rm", "rmdir", "unlink", "shred"];
/// Folders of the home folder that hold keys.
const KEY_DIRS: &[&str] = &[".ssh", ".gnupg"];

/// Why a command is destructive, and whether it is also catastrophic: it wipes a protected root or a disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Danger {
    pub(crate) why: String,
    pub(crate) catastrophic: bool,
}

/// The folders whose removal, or the removal of a folder holding one, cannot be made good: `/`, the system folders, the
/// home folder and its key folders, and the workspace root when there is one.
fn protected_roots(home: &str, workspace: Option<&str>) -> Vec<String> {
    let home = home.trim_end_matches('/');
    let mut roots = vec!["/".to_owned()];
    roots.extend(SYSTEM_DIRS.iter().map(|dir| (*dir).to_owned()));
    if !home.is_empty() {
        roots.push(home.to_owned());
        roots.extend(KEY_DIRS.iter().map(|dir| format!("{home}/{dir}")));
    }
    roots.extend(workspace.map(str::to_owned));
    roots
}

fn canonical_text(path: &str) -> String {
    canonical_path(Path::new(path))
        .to_string_lossy()
        .into_owned()
}

/// Whether `at` is one of `roots` or holds one, as spelled or with links resolved.
fn reaches_root(at: &str, roots: &[String]) -> bool {
    reaches_root_at(at, &canonical_text(at), roots)
}

/// `reaches_root` for a path whose real place is known. Letter case is left out: many volumes ignore it, and where one
/// does not, the extra match only asks.
fn reaches_root_at(at: &str, real: &str, roots: &[String]) -> bool {
    let (at, real) = (at.to_lowercase(), real.to_lowercase());
    let holds = |at: &str, root: &str| at == "/" || is_under(&root.to_lowercase(), at);
    roots
        .iter()
        .any(|root| holds(&at, root) || holds(&real, &canonical_text(root)))
}

/// The protected roots a removal may not reach. An agent's own worktree is its own to clear.
pub(crate) fn removal_roots(home: &str, workspace: Option<&str>, own: Option<&str>) -> Vec<String> {
    protected_roots(home, workspace.filter(|workspace| own != Some(*workspace)))
}

/// `target` with a leading `~`, `$HOME` or `${HOME}` replaced by `home`.
pub(crate) fn expand_home(target: &str, home: &str) -> String {
    match HOME_PREFIX.captures(target).and_then(|found| found.get(1)) {
        Some(prefix) => format!("{home}{}", &target[prefix.end()..]),
        None => target.to_owned(),
    }
}

/// `path.posix.normalize` of an absolute path: `.` and `..` collapse, repeated slashes join, a trailing slash stays.
fn posix_normalize(path: &str) -> String {
    let trailing = path.ends_with('/') && path.len() > 1;
    let mut stack: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            name => stack.push(name),
        }
    }
    let mut out = format!("/{}", stack.join("/"));
    if trailing && out != "/" {
        out.push('/');
    }
    out
}

/// Where an operand lands, and whether the command acts on the folder behind a link there (`link/`, `link/*`) instead of
/// the link itself.
struct Spot {
    at: String,
    follows: bool,
}

impl Spot {
    /// The place with the links above its last part resolved, and that part's own when it is followed.
    fn real(&self) -> String {
        let parent_and_name = self
            .at
            .rsplit_once('/')
            .filter(|(_, name)| !name.is_empty());
        match parent_and_name {
            Some((parent, name)) if !self.follows => {
                let parent = canonical_text(if parent.is_empty() { "/" } else { parent });
                format!("{}/{name}", parent.trim_end_matches('/'))
            }
            _ => canonical_text(&self.at),
        }
    }
}

/// `target` as bash expands its leading `~`: a quoted or escaped one is part of a file name.
fn expand_tilde(target: &str, place: &Place) -> Option<String> {
    if let Some(name) = target.strip_prefix(LITERAL_TILDE) {
        return Some(format!("./~{}", unhide(name)));
    }
    let text = unhide(target);
    let rest = |from: usize| text[from..].to_owned();
    if text == "~+" || text.starts_with("~+/") {
        return Some(format!(".{}", rest(2)));
    }
    if text == "~-" || text.starts_with("~-/") {
        return None;
    }
    if is(&USER_HOME, &text) {
        return Some(format!(
            "{}{}",
            place.home,
            rest(text.find('/').unwrap_or(text.len()))
        ));
    }
    Some(expand_home(&text, &place.home))
}

/// Where a target lands with `~`, `$HOME` and `${HOME}` expanded and `.`/`..` resolved against the shell's folder; a
/// trailing glob that takes a whole folder counts as that folder. `None` when it cannot be placed.
fn spot(target: &str, place: &Place) -> Option<Spot> {
    let expanded = expand_tilde(target, place)?;
    if expanded.contains('$') {
        return None;
    }
    let mut follows = expanded.is_empty()
        || expanded.ends_with('/')
        || matches!(expanded.rsplit('/').next(), Some("." | ".."));
    let absolute = if expanded.starts_with('/') {
        expanded
    } else {
        let cwd = place.cwd.as_deref().filter(|cwd| cwd.starts_with('/'))?;
        format!("{cwd}/{expanded}")
    };
    let normalized = posix_normalize(&absolute);
    let mut at = normalized.trim_end_matches('/');
    while let Some((folder, last)) = at.rsplit_once('/') {
        if !is(&WHOLE_FOLDER, last) {
            break;
        }
        at = folder;
        follows = true;
    }
    Some(Spot {
        at: if at.is_empty() { "/" } else { at }.to_owned(),
        follows,
    })
}

fn locate(target: &str, place: &Place) -> Option<String> {
    spot(target, place).map(|spot| spot.at)
}

/// Every place an operand lands: one for each word its braces make.
fn spots(target: &str, place: &Place) -> impl Iterator<Item = Spot> {
    expand_braces(target)
        .into_iter()
        .filter_map(|word| spot(&word, place))
}

fn is_under(place: &str, dir: &str) -> bool {
    place == dir || place.starts_with(&format!("{dir}/"))
}

fn system_dir(place: &str, home: &str) -> Option<String> {
    SYSTEM_DIRS
        .iter()
        .map(|dir| (*dir).to_owned())
        .chain(std::iter::once(format!("{home}/.ssh")))
        .find(|dir| is_under(place, dir))
}

/// Whether acting on `place` recursively would reach `/`, the home folder or a folder holding it.
fn holds_home(place: &str, home: &str) -> bool {
    place == "/" || home == place || home.starts_with(&format!("{place}/"))
}

/// Whether acting on `place` recursively would remove the workspace: its root or a folder holding it.
fn holds_workspace(spot: &Spot, workspace: Option<&str>) -> bool {
    let Some(workspace) = workspace else {
        return false;
    };
    let real = spot.real();
    let prefix = if real == "/" { "" } else { real.as_str() };
    real == workspace || workspace.starts_with(&format!("{prefix}/"))
}

fn protected_place(target: &str, place: &Place) -> bool {
    spots(target, place).any(|spot| {
        holds_home(&spot.at, &place.home) || system_dir(&spot.at, &place.home).is_some()
    })
}

fn operands_of(tokens: &[String]) -> Vec<String> {
    tokens
        .iter()
        .skip(1)
        .filter(|token| !token.starts_with('-'))
        .cloned()
        .collect()
}

fn removes_protected(tokens: &[String], place: &Place) -> Option<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    if !REMOVERS.contains(&name) {
        return None;
    }
    let flags: Vec<&String> = tokens
        .iter()
        .skip(1)
        .filter(|t| t.starts_with('-'))
        .collect();
    if name == "rm"
        && flags
            .iter()
            .any(|flag| flag.as_str() == "--no-preserve-root")
    {
        let named: Vec<String> = operands_of(tokens)
            .iter()
            .map(|target| unhide(target))
            .collect();
        let named = named.join(" ");
        return Some(format!(
            "recursive removal of {}",
            if named.is_empty() { "/" } else { &named }
        ));
    }
    let recursive = name == "rm"
        && flags
            .iter()
            .any(|flag| flag.as_str() == "--recursive" || is_short_cluster_with_r(flag));
    let targets = operands_of(tokens);
    let landed = targets
        .iter()
        .flat_map(|target| spots(target, place).map(move |spot| (target, spot)));
    for (target, spot) in landed {
        let at = &spot.at;
        if recursive
            && (holds_home(at, &place.home) || holds_workspace(&spot, place.workspace.as_deref()))
        {
            let spelled = unhide(target);
            return Some(if *at == spelled || is(&USER_HOME, &spelled) {
                format!("recursive removal of {spelled}")
            } else {
                format!("recursive removal of {spelled} ({at})")
            });
        }
        if let Some(system) = system_dir(at, &place.home) {
            return Some(format!("removal under {system}"));
        }
    }
    None
}

/// Whether `rm` recursively removes a protected root or a folder holding one.
fn removes_root(tokens: &[String], place: &Place) -> bool {
    let recursive = tokens
        .iter()
        .skip(1)
        .any(|flag| flag == "--recursive" || is_short_cluster_with_r(flag));
    if base(tokens.first().map_or("", String::as_str)) != "rm" || !recursive {
        return false;
    }
    let roots = place.removal_roots();
    operands_of(tokens)
        .iter()
        .flat_map(|target| spots(target, place))
        .any(|spot| reaches_root_at(&spot.at, &spot.real(), &roots))
}

/// `/^-[a-z]*r/i`: a single-dash cluster of letters that reaches an `r` before any non-letter.
fn is_short_cluster_with_r(flag: &str) -> bool {
    let Some(rest) = flag.strip_prefix('-') else {
        return false;
    };
    for c in rest.chars() {
        if c.eq_ignore_ascii_case(&'r') {
            return true;
        }
        if !c.is_ascii_alphabetic() {
            return false;
        }
    }
    false
}

fn changes_tree(tokens: &[String], place: &Place) -> Option<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    if !matches!(name, "chmod" | "chown" | "chgrp") {
        return None;
    }
    let recursive = tokens.iter().skip(1).any(|token| {
        token == "--recursive"
            || token.strip_prefix('-').is_some_and(|rest| {
                let mut chars = rest.chars();
                loop {
                    match chars.next() {
                        Some('R') => break true,
                        Some(c) if c.is_ascii_alphabetic() => {}
                        _ => break false,
                    }
                }
            })
    });
    if !recursive {
        return None;
    }
    operands_of(tokens)
        .iter()
        .find(|operand| protected_place(operand, place) || changes_root(operand, place))
        .map(|target| format!("`{name} -R` on {}", unhide(target)))
}

/// Whether a recursive mode or owner change of `target` reaches a protected root. The workspace root is not one here:
/// changing its modes is routine and deletes nothing.
fn changes_root(target: &str, place: &Place) -> bool {
    let roots = protected_roots(&place.home, None);
    spots(target, place).any(|spot| reaches_root(&spot.at, &roots))
}

/// What a `find` that deletes does to the protected places among its starting folders.
fn find_deletes(tokens: &[String], place: &Place) -> Option<Danger> {
    let FindDelete { starts, takes_all } = find_delete(tokens)?;
    let here = [".".to_owned()];
    let from: &[String] = if starts.is_empty() { &here } else { &starts };
    let roots = place.removal_roots();
    let wiped = from
        .iter()
        .filter(|_| takes_all)
        .find(|start| spots(start, place).any(|spot| reaches_root(&spot.at, &roots)));
    let root = wiped.or_else(|| starts.iter().find(|start| protected_place(start, place)))?;
    Some(Danger {
        why: format!("`find` deleting everything under {}", unhide(root)),
        catastrophic: wiped.is_some(),
    })
}

fn git_discards(tokens: &[String]) -> Option<String> {
    if base(tokens.first().map_or("", String::as_str)) != "git" {
        return None;
    }
    let all: Vec<String> = tokens.iter().skip(1).map(|token| unhide(token)).collect();
    let as_words: Vec<Word> = all.iter().cloned().map(Some).collect();
    let end = git_options_end(&as_words);
    let sub = all.get(end)?;
    let rest = &all[end + 1..];
    let everything = rest
        .iter()
        .any(|word| matches!(word.as_str(), "." | "./" | ":/"));
    let has = |wanted: &str| rest.iter().any(|word| word == wanted);
    if sub == "reset" && has("--hard") {
        return Some("`git reset --hard`".to_owned());
    }
    let dry = rest.iter().any(|word| {
        word == "--dry-run"
            || word
                .strip_prefix('-')
                .is_some_and(|letters| cluster_reaches(letters, 'n'))
    });
    let force = |word: &String| {
        word == "--force"
            || word
                .strip_prefix('-')
                .is_some_and(|letters| cluster_reaches(letters, 'f'))
    };
    if sub == "clean" && !dry && rest.iter().any(force) {
        return Some("`git clean -f`".to_owned());
    }
    let only_index = has("--staged") && !has("--worktree");
    if (sub == "checkout" || (sub == "restore" && !only_index)) && everything {
        return Some(format!("`git {sub} .`"));
    }
    (sub == "push"
        && rest.iter().any(|word| {
            force(word)
                || word.starts_with('+')
                || ["--force-with-lease", "--force-if-includes"]
                    .iter()
                    .any(|long| word == long || word.starts_with(&format!("{long}=")))
        }))
    .then(|| "`git push --force`".to_owned())
}

/// `/^-[a-zA-Z]*X/`: a run of letters (after the dash) that includes `X` before the first non-letter.
fn cluster_reaches(letters: &str, wanted: char) -> bool {
    for c in letters.chars() {
        if c == wanted {
            return true;
        }
        if !c.is_ascii_alphabetic() {
            return false;
        }
    }
    false
}

/// One simple command: its words past wrappers, and its redirections apart from them (`split_redirects`).
struct Simple {
    argv: Vec<String>,
    redirects: Vec<String>,
}

impl Simple {
    fn read(part: &str) -> Self {
        let (argv, redirects) = split_redirects(part);
        Simple {
            argv: words(&argv.join(" "), false),
            redirects,
        }
    }

    /// The words with the redirections after them, as the readers of nested scripts take them.
    fn whole(&self) -> Vec<String> {
        [self.argv.as_slice(), self.redirects.as_slice()].concat()
    }
}

fn written_words(command: &Simple) -> Vec<String> {
    let name = base(command.argv.first().map_or("", String::as_str)).to_owned();
    let words: Vec<String> = command.argv.iter().map(|token| unhide(token)).collect();
    let mut found: Vec<String> = command
        .redirects
        .windows(2)
        .filter(|pair| pair[0].starts_with('>'))
        .map(|pair| unhide(&pair[1]))
        .collect();
    let targets = operands_of(&words);
    // Without one of these `wipefs` only lists what it finds.
    let wipes = || {
        words.iter().any(|word| {
            word == "--all"
                || word.starts_with("--offset")
                || word
                    .strip_prefix('-')
                    .is_some_and(|rest| cluster_reaches(rest, 'a') || cluster_reaches(rest, 'o'))
        })
    };
    if matches!(name.as_str(), "tee" | "shred" | "truncate" | "blkdiscard")
        || (name == "wipefs" && wipes())
    {
        found.extend(targets);
    } else if matches!(name.as_str(), "cp" | "mv") {
        found.extend(targets.last().cloned());
    }
    found
}

fn writes_device(command: &Simple) -> Option<String> {
    written_words(command)
        .into_iter()
        .find(|target| is(&BLOCK_DEVICE, target))
}

fn writes_ssh_keys(command: &Simple, place: &Place) -> Option<String> {
    let tokens = &command.argv;
    let name = base(tokens.first().map_or("", String::as_str));
    let words: Vec<String> = tokens.iter().map(|token| unhide(token)).collect();
    let operands = operands_of(&words);
    let mut changed = written_words(command);
    if name == "mv" || matches!(name, "touch" | "chmod" | "chown") {
        changed.extend(operands.clone());
    }
    if name == "sed"
        && words.iter().any(|word| {
            word.strip_prefix('-')
                .is_some_and(|rest| cluster_reaches(rest, 'i'))
        })
    {
        changed.extend(operands);
    }
    if name == "dd" {
        changed.extend(
            words
                .iter()
                .filter_map(|word| word.strip_prefix("of=").map(str::to_owned)),
        );
    }
    let ssh = format!("{}/.ssh", place.home);
    changed
        .into_iter()
        .find(|target| locate(target, place).is_some_and(|at| is_under(&at, &ssh)))
}

/// The command by which a disk tool erases or repartitions a disk or a volume.
fn erases_disk(name: &str, tokens: &[String]) -> Option<String> {
    let words: Vec<String> = tokens
        .iter()
        .skip(1)
        .map(|token| unhide(token))
        .filter(|word| name != "diskutil" || word != "quiet")
        .collect();
    let word = |at: usize| words.get(at).map_or("", String::as_str);
    match name {
        "diskutil" if is(&DISKUTIL_ERASE, word(0)) => Some(format!("`diskutil {}`", word(0))),
        "diskutil" if is(&DISKUTIL_GROUP, word(0)) && is(&DISKUTIL_GROUP_ERASE, word(1)) => {
            Some(format!("`diskutil {} {}`", word(0), word(1)))
        }
        "sgdisk" => words
            .iter()
            .find(|word| is(&SGDISK_ERASE, word))
            .map(|flag| format!("`sgdisk {flag}`")),
        "cryptsetup" => words
            .iter()
            .find(|word| matches!(word.as_str(), "luksFormat" | "luksErase" | "erase"))
            .map(|verb| format!("`cryptsetup {verb}`")),
        "nvme" if matches!(word(0), "format" | "sanitize") => Some(format!("`nvme {}`", word(0))),
        "zpool" if matches!(word(0), "create" | "destroy" | "labelclear") => {
            Some(format!("`zpool {}`", word(0)))
        }
        "mkswap" if words.iter().any(|word| is(&BLOCK_DEVICE, word)) => Some("`mkswap`".to_owned()),
        "parted" if words.iter().any(|word| is(&BLOCK_DEVICE, word)) => words
            .iter()
            .find(|word| {
                matches!(
                    word.as_str(),
                    "mklabel" | "mktable" | "mkpart" | "rm" | "resizepart"
                )
            })
            .map(|verb| format!("`parted {verb}`")),
        _ => None,
    }
}

/// Whether a formatting tool is given a disk: not when it only shows its help, or formats an image file.
fn formats_disk(tokens: &[String]) -> bool {
    let words: Vec<String> = tokens.iter().skip(1).map(|token| unhide(token)).collect();
    let device = words.iter().any(|word| word.starts_with("/dev/"));
    let help = words
        .iter()
        .any(|word| matches!(word.as_str(), "--help" | "--version" | "-V"));
    let file = words
        .iter()
        .any(|word| !word.starts_with('-') && !word.contains('$') && word.contains(['.', '/']));
    !help && (device || !file)
}

/// The shell's folder after `cd <target>` (or `pushd`): `home` for a bare `cd`; `None` when it cannot be told.
fn after_cd(tokens: &[String], place: &Place) -> Option<String> {
    let target = tokens.iter().skip(1).find(|token| {
        !(token.starts_with('-')
            && token.len() > 1
            && token[1..]
                .chars()
                .all(|c| matches!(c, 'L' | 'P' | 'e' | '@' | '-')))
    });
    match target {
        None => Some(place.home.clone()),
        Some(target) if target == "-" => None,
        Some(target) => locate(target, place),
    }
}

/// What one simple command does that is destructive, run in `place`.
fn command_danger(name: &str, command: &Simple, place: &Place) -> Option<Danger> {
    let tokens = &command.argv;
    let danger = |why: String, catastrophic: bool| Some(Danger { why, catastrophic });
    if let Some(removed) = removes_protected(tokens, place) {
        return danger(removed, removes_root(tokens, place));
    }
    if removes_root(tokens, place) {
        return danger("recursive removal of a protected folder".to_owned(), true);
    }
    if let Some(found) = find_deletes(tokens, place) {
        return Some(found);
    }
    if let Some(changed) = changes_tree(tokens, place) {
        let root = operands_of(tokens)
            .iter()
            .any(|target| changes_root(target, place));
        return danger(changed, root);
    }
    if is(&SYSTEM, name) {
        let formats = !is(&POWER_OFF, name) && formats_disk(tokens);
        return danger(format!("`{name}`"), formats);
    }
    if let Some(erases) = erases_disk(name, tokens) {
        return danger(erases, true);
    }
    if name == "dd" {
        let device = tokens.iter().skip(1).find_map(|token| {
            let text = unhide(token);
            (text.to_lowercase().starts_with("of=/dev/") && !is(&DD_DEVICE_HARMLESS, &text))
                .then(|| text["of=".len()..].to_owned())
        });
        if let Some(device) = device {
            let disk = is(&BLOCK_DEVICE, &device);
            return danger("dd writing to a device".to_owned(), disk);
        }
    }
    if let Some(device) = writes_device(command) {
        return danger(format!("a write to {device}"), true);
    }
    if let Some(discards) = git_discards(tokens) {
        // An isolated child undoing a failed attempt in its own worktree: refused headless, it could never start over.
        let own_here = place
            .own
            .as_deref()
            .zip(place.cwd.as_deref())
            .is_some_and(|(own, cwd)| crate::paths::is_within(Path::new(cwd), Path::new(own)))
            && !tokens.iter().any(|token| token == "-C");
        if !own_here {
            return danger(discards, false);
        }
    }
    writes_ssh_keys(command, place)
        .and_then(|key| danger(format!("a write to {}", unhide(&key)), false))
}

/// Shell words that stand before a command and run it.
const KEYWORDS: &[&str] = &[
    "if", "then", "elif", "else", "while", "until", "do", "!", "{",
];

/// `part` from its command on, past the shell keywords before it.
pub(super) fn past_keywords(part: &str) -> &str {
    let mut rest = part.trim_start_matches(js_space);
    loop {
        let end = rest.find(js_space).unwrap_or(rest.len());
        if !KEYWORDS.contains(&&rest[..end]) {
            return rest;
        }
        rest = rest[end..].trim_start_matches(js_space);
    }
}

fn is_catastrophic(danger: Option<&Danger>) -> bool {
    danger.is_some_and(|danger| danger.catastrophic)
}

/// The first danger found, unless a later one is catastrophic and it is not.
fn worse(found: Option<Danger>, next: impl FnOnce() -> Option<Danger>) -> Option<Danger> {
    if is_catastrophic(found.as_ref()) {
        return found;
    }
    let next = next();
    if found.is_none() || is_catastrophic(next.as_ref()) {
        next
    } else {
        found
    }
}

/// The most folders one line is judged in.
const MAX_PLACES: usize = 8;

/// Where the next command of one shell level may run.
struct Standing {
    places: Vec<Place>,
    /// The folders to add back once the block a `cd` stands in ends: inside it the `cd` ran, after it the line may also
    /// stand where it was.
    skipped: Vec<Place>,
    /// The backtick that opened this level closes it.
    backtick: bool,
    /// The command a substitution interrupts, up to it.
    cut: Option<String>,
}

impl Standing {
    fn new(places: Vec<Place>, backtick: bool) -> Self {
        Standing {
            places,
            skipped: Vec::new(),
            backtick,
            cut: None,
        }
    }

    /// Ends the block a `cd` may have been left out with.
    fn end_block(&mut self) {
        for place in std::mem::take(&mut self.skipped) {
            if self.places.len() < MAX_PLACES && self.places.iter().all(|at| at.cwd != place.cwd) {
                self.places.push(place);
            }
        }
    }

    /// The folders after the `cd` in `tokens`; `may_skip` when a shell keyword before it may leave it out.
    fn change(&mut self, tokens: &[String], may_skip: bool) {
        let before = std::mem::take(&mut self.places);
        for place in &before {
            let cwd = after_cd(tokens, place);
            if self.places.iter().all(|at| at.cwd != cwd) {
                self.places.push(Place {
                    cwd,
                    ..place.clone()
                });
            }
        }
        if may_skip {
            self.skipped.extend(before);
        }
    }
}

/// Words that start the other branch of a block or close it.
const BLOCK_ENDS: &[&str] = &["else", "elif", "fi", "done", "esac"];

/// Words that leave the block or the shell, so what follows `cd X || exit` runs in X.
const LEAVES: &[&str] = &["exit", "return", "continue", "break"];

/// Whether a `cd` before `part` may not have run: its block ended, or `part` runs because it failed.
fn ends_block(separator: Option<&String>, part: &str) -> bool {
    let first = part.split(js_space).find(|word| !word.is_empty());
    first.is_some_and(|word| {
        BLOCK_ENDS.contains(&word)
            || (separator.is_some_and(|separator| separator == "||") && !LEAVES.contains(&word))
    })
}

/// A substitution's output in the command it interrupts: a word that cannot be placed.
const SUBSTITUTED: &str = "$_";

/// Whether `separator` opens a subshell or a substitution on the level `now`.
fn opens(separator: &str, now: &Standing) -> bool {
    matches!(separator, "(" | "$(") || (separator == "`" && !now.backtick)
}

/// Moves between shell levels at a separator: a subshell or a substitution starts where its parent stands, and its own
/// `cd` ends with it. `line` is the command before the separator; returns the one a closed substitution interrupted.
fn cross(
    separator: &str,
    line: &str,
    levels: &mut Vec<Standing>,
    now: &mut Standing,
) -> Option<String> {
    if opens(separator, now) {
        now.cut = (!line.trim_matches(js_space).is_empty()).then(|| line.to_owned());
        let inner = Standing::new(now.places.clone(), separator == "`");
        levels.push(std::mem::replace(now, inner));
    } else if matches!(separator, ")" | "`")
        && let Some(parent) = levels.pop()
    {
        *now = parent;
        return now.cut.take().map(|cut| cut + SUBSTITUTED);
    }
    None
}

/// Why `command` is destructive, run in `start`; `None` when it is not. A catastrophic part anywhere on the line is the
/// answer, else the first destructive one.
pub(crate) fn destructive_in(command: &str, start: &Place) -> Option<Danger> {
    let mut bodies: Vec<String> = Vec::new();
    let masked = mask(command, &mut bodies);
    let mut first = is(&FORK_BOMB, &masked).then(|| Danger {
        why: "a fork bomb".to_owned(),
        catastrophic: false,
    });
    let parts = split_commands(&masked);
    let mut levels: Vec<Standing> = Vec::new();
    let mut now = Standing::new(vec![start.clone()], false);
    let mut piped: Vec<String> = Vec::new();
    let mut line = String::new();
    for at in (0..parts.len()).step_by(2) {
        let cut = (at > 0)
            .then(|| cross(&parts[at - 1], &line, &mut levels, &mut now))
            .flatten();
        if ends_block(at.checked_sub(1).and_then(|at| parts.get(at)), &parts[at]) {
            now.end_block();
        }
        let from_pipe: Vec<String> = if at > 0 && parts[at - 1] == "|" {
            std::mem::take(&mut piped)
        } else {
            Vec::new()
        };
        // The words after a substitution are read on their own too: a `)` may close less than it seems to.
        let whole_line = cut.map(|cut| cut + &parts[at]);
        line = whole_line.clone().unwrap_or_else(|| parts[at].clone());
        let unfinished = parts
            .get(at + 1)
            .is_some_and(|separator| opens(separator, &now));
        for text in std::iter::once(&parts[at]).chain(whole_line.as_ref()) {
            let part = past_keywords(text);
            let command = Simple::read(part);
            let whole = command.whole();
            piped = fed_to_pipe(&whole, &bodies);
            let name = base(command.argv.first().map_or("", String::as_str)).to_owned();
            let scripts = nested_scripts(&name, &whole, &bodies, &from_pipe);
            for place in &now.places {
                first = worse(first, || command_danger(&name, &command, place));
                for script in &scripts {
                    first = worse(first, || destructive_in(script, place));
                }
            }
            if is_catastrophic(first.as_ref()) {
                return first;
            }
            if (name == "cd" || name == "pushd") && !unfinished {
                let keywords = &text[..text.len() - part.len()];
                now.change(&command.argv, !keywords.trim_matches(js_space).is_empty());
                if keywords.contains('!') {
                    now.end_block();
                }
            }
        }
    }
    first
}

static POWER_OFF: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^(?:shutdown|reboot|halt|poweroff)$"));

static DD_DEVICE_HARMLESS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^of=/dev/(?:(?:null|zero|stdout|stderr|tty)$|fd/)"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*FORK_BOMB,
        &*SYSTEM,
        &*POWER_OFF,
        &*DISKUTIL_ERASE,
        &*DISKUTIL_GROUP,
        &*DISKUTIL_GROUP_ERASE,
        &*SGDISK_ERASE,
        &*BLOCK_DEVICE,
        &*WHOLE_FOLDER,
        &*HOME_PREFIX,
        &*USER_HOME,
        &*DD_DEVICE_HARMLESS,
    );
}

/// Why `command` run in `cwd` is destructive. The root a recursive removal may not reach is the session's `workspace`
/// (canonical), else the nearest checkout (a `.git` entry on the way up). Without a `cwd` no workspace or folder is known.
pub(crate) fn danger_of(
    command: &str,
    cwd: Option<&str>,
    home: &str,
    own: Option<&str>,
    workspace: Option<&str>,
) -> Option<Danger> {
    let place = Place {
        home: home.to_owned(),
        workspace: cwd.and_then(|cwd| {
            workspace
                .map(str::to_owned)
                .or_else(|| marker_dir(cwd).map(|root| canonical_text(&root)))
        }),
        cwd: cwd.map(str::to_owned),
        own: own.filter(|_| cwd.is_some()).map(str::to_owned),
    };
    destructive_in(command, &place)
}

/// The nearest folder at or above `from` that holds a `.git` entry (`gitMarkerDir`).
fn marker_dir(from: &str) -> Option<String> {
    let mut dir = canonical_resolve(from);
    loop {
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        let parent = dir.parent()?.to_path_buf();
        if parent == dir {
            return None;
        }
        dir = parent;
    }
}

fn canonical_resolve(from: &str) -> std::path::PathBuf {
    let path = Path::new(from);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn danger(command: &str) -> bool {
        danger_of(command, Some("/work/repo"), "/home/me", None, None).is_some()
    }

    fn wipes(command: &str, cwd: &str, own: Option<&str>) -> bool {
        danger_of(command, Some(cwd), "/home/me", own, None)
            .is_some_and(|danger| danger.catastrophic)
    }

    #[test]
    fn each_protected_root_and_what_holds_it_is_catastrophic_to_remove() {
        for root in protected_roots("/home/me", Some("/work/repo")) {
            if root != "/work/repo" {
                assert!(wipes(&format!("rm -rf {root}"), "/tmp", None), "{root}");
                assert!(
                    wipes(&format!("find {root} -delete"), "/tmp", None),
                    "{root}"
                );
                assert!(
                    wipes(&format!("chmod -R 700 {root}"), "/tmp", None),
                    "{root}"
                );
            }
        }
        for command in [
            "rm -rf /home",
            "rm -fr -- ~/",
            "cd ~ && rm -rf *",
            "git reset --hard; rm -rf ~",
            "bash -c 'rm -rf ~/.gnupg'",
            "find ~ -exec rm {} \\;",
            "find ~ -type f -delete",
            "mkfs.ext4 /dev/sdb",
            "dd if=a of=/dev/sda",
            "echo x > /dev/sda",
            "diskutil eraseDisk JHFS+ x disk2",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
    }

    #[test]
    fn a_command_after_a_shell_keyword_is_read_like_any_other() {
        for command in [
            "if true; then rm -rf ~; fi",
            "if true; then ls; else rm -rf ~; fi",
            "if false; then ls; elif rm -rf ~; then ls; fi",
            "for x in a; do rm -rf ~; done",
            "while ! rm -rf ~; do sleep 1; done",
            "until rm -rf ~; do sleep 1; done",
            "! rm -rf ~",
            "{ rm -rf ~; }",
            "if true; then sudo rm -rf ~; fi",
            "if true; then find ~ -delete; fi",
            "if true; then chmod -R 700 ~; fi",
            "if true; then dd if=a of=/dev/sda; fi",
            "if true; then echo 'rm -rf ~' | sh; fi",
            "if true; then cd ~; rm -rf *; fi",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
        assert!(danger("if true; then git reset --hard; fi"));
        assert!(!wipes(
            "if true; then git reset --hard; fi",
            "/work/repo",
            None
        ));
        for command in [
            "echo then rm -rf ~",
            "echo ! rm -rf ~",
            "for x in rm -rf ~; do ls; done",
            "if true; then rm -rf build; fi",
        ] {
            assert!(!danger(command), "{command}");
        }
    }

    #[test]
    fn a_find_is_narrowed_only_by_tests_before_it_deletes() {
        for command in [
            "find ~ -delete 2>/dev/null",
            "find ~ -delete > /dev/null 2>&1",
            "find ~ -delete -name x",
            "find ~ ! -name keep -delete",
            "find ~ -not -name keep -delete",
            "find ~ -name '*' -delete",
            "find ~ -path './*' -delete",
            "find ~ -follow -delete",
            "find ~ -fprintf log %p -delete",
            "find ~ -type f -noleaf -mindepth 1 -delete",
            "find ~ -name keep -prune -o -delete",
            "find ~ \\( -name a -o -type f \\) -delete",
            "find ~ ! \\( -name a -o -name b \\) -delete",
            "find -x ~ -delete",
            "find -d ~ -delete",
            "find -E ~ -delete",
            "find -s ~ -delete",
            "find -L ~ -delete",
            "find -H ~ -delete",
            "find -P ~ -delete",
            "find -X ~ -delete",
            "find -xs ~ -delete",
            "find -- ~ -delete",
            "find -f ~ -delete",
            "find -x -f ~ -- -delete",
            "find ~ -ok rm {} \\;",
            "find ~ -okdir rm {} \\;",
            "find ~ -exec sudo rm {} +",
            "find ~ -exec command rm -rf {} \\;",
            "find ~ -exec sh -c 'rm -rf \"$1\"' _ {} \\;",
            "find ~ -exec sudo bash -c 'rm -rf \"$@\"' _ {} +",
            "find ~ -type f,l -delete",
            "find ~ ! -type l -delete",
            "find $(echo x) ~ -delete",
            "find ~ -exec echo {} \\; -delete",
            "find ~ -exec grep -q x {} + -delete",
            "find ~ ! -exec grep -q keep {} \\; -delete",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
        for command in [
            "find ~ -type f -name '*.log' -mtime +7 -delete",
            "find ~ ! -mtime -7 -delete",
            "find ~ \\( -name '*.pyc' -o -name '*.pyo' \\) -delete",
            "find ~ -name node_modules -prune -o -name '*.pyc' -delete",
            "find ~ -name '*.pyc' -exec rm {} + 2>/dev/null",
            "find ~ -delete-me",
            "find build -delete",
            "find ~ -type l -delete",
            "find ~ -xtype l -delete",
            "find ~ -exec sh -c 'grep -q old \"$1\" && rm \"$1\"' _ {} \\;",
            "find ~ -exec sh -c 'echo rm \"$1\"' _ {} \\;",
            "find ~ -name '*.pyc' -exec sh -c 'rm \"$1\"' _ {} \\;",
            "find ~ -type f -exec grep -q foo {} \\; -delete",
            "find ~ -exec sh -c 'test -s \"$1\"' _ {} \\; -exec rm {} \\;",
            "find build/$(uname) -delete",
        ] {
            assert!(!wipes(command, "/work/repo", None), "{command}");
        }
    }

    #[test]
    fn a_tool_that_erases_a_disk_is_catastrophic_and_one_that_reads_it_is_not() {
        for command in [
            "diskutil partitionDisk disk2 GPT JHFS+ x 100%",
            "diskutil reformat disk2s1",
            "diskutil quiet eraseDisk JHFS+ x disk2",
            "diskutil apfs deleteContainer disk2",
            "diskutil apfs deleteVolume disk2s1",
            "diskutil coreStorage delete x",
            "diskutil appleRAID delete x",
            "sgdisk -Z /dev/sda",
            "sgdisk --zap-all /dev/sda",
            "mke2fs -t ext4 /dev/sdb",
            "cryptsetup -q luksFormat /dev/sdb",
            "nvme format /dev/nvme0n1",
            "dd if=a of=/dev/mapper/root",
            "dd if=a of=/dev/dm-0",
            "dd if=a of=/dev/disk/by-id/usb-x",
            "mkswap /dev/sdb1",
            "parted -s /dev/sda mklabel gpt",
            "zpool create tank /dev/sdb",
            "wipefs -a /dev/sda",
            "newfs_apfs disk2s1",
            "mkfs.ext4 $DEV",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
        for command in [
            "diskutil list",
            "diskutil info disk2",
            "diskutil apfs list",
            "sgdisk -p /dev/sda",
            "cryptsetup status x",
            "nvme list",
            "wipefs /dev/sda",
            "parted /dev/sda print",
            "zpool status",
            "mkswap ./swapfile",
        ] {
            assert!(!danger(command), "{command}");
        }
    }

    #[test]
    fn formatting_an_image_file_is_not_catastrophic() {
        for command in [
            "mke2fs -t ext4 disk.img",
            "mkfs.ext4 -F ./out/disk.img",
            "mkfs.ext4 --help",
        ] {
            assert!(!wipes(command, "/work/repo", None), "{command}");
        }
    }

    #[test]
    fn the_words_after_a_substitution_belong_to_the_same_command() {
        for command in [
            "sudo chown -R $(whoami) ~",
            "sudo chown -R \"$(whoami)\" ~",
            "chown -R `whoami` /",
            "chown -R $(id -u):$(id -g) ~",
            "rm -rf $(ls build) ~",
            "rm -rf \"$(ls build)\" ~",
            "bash -euo pipefail -c 'find ~ -delete'",
            "bash -ceuo pipefail 'find ~ -delete'",
            "bash -euo pipefail <<E\nfind ~ -delete\nE",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
        for command in [
            "rm -rf build/$(git rev-parse HEAD)",
            "chown -R $(whoami) build",
            "echo $(date) ~",
            "cd $(mktemp -d) && rm -rf *",
            "cd \"$(git rev-parse --show-toplevel)\" && rm -rf *",
        ] {
            assert!(!wipes(command, "/work/repo", None), "{command}");
        }
    }

    #[test]
    fn a_protected_folder_is_read_in_every_spelling_and_position() {
        for command in [
            "rm -rf ~/.SSH",
            "rm -rf /USR",
            "rm -rf ~/{*,.*}",
            "rm -rf {~,build}",
            "rm -rf ~/{.ssh,.cache}",
            "rm -rf ~/**",
            "rm -rf ~/*/",
            "rm -rf ~/.[!.]*",
            "rm -rf ~/..?*",
            "rm -rf ${HOME:?}",
            "rm -rf \"${HOME:?}\"/*",
            "rm -rf ~me",
            "rm -rf ~bob/",
            ">/dev/null rm -rf ~",
            "2>/dev/null sudo rm -rf ~",
            ">/dev/null 2>&1 rm -rf ~",
            "su -c 'rm -rf ~'",
            "su root -c 'rm -rf /'",
            "bash -c -- 'rm -rf ~'",
            "bash -c -e 'rm -rf ~'",
            "echo rm -rf ~ | sh",
            "echo -n 'rm -rf ~' | sh",
            "cd -- ~ && rm -rf *",
            "cd ~ 2>/dev/null && rm -rf *",
        ] {
            assert!(wipes(command, "/work/repo", None), "{command}");
        }
        for command in [
            "rm -rf \"~\"",
            "rm -rf '~'",
            "rm -rf \\~",
            "rm -rf ~/{a,b}",
            "rm -rf ~bob/.cache/x",
            "rm -rf ~/*.tmp",
            "rm -rf ./*.log 2>/dev/null",
            "echo rm -rf ~",
            "su -c 'rm -rf build'",
        ] {
            assert!(!danger(command), "{command}");
        }
    }

    #[test]
    fn what_is_below_a_root_or_filtered_is_not_catastrophic() {
        for command in [
            "rm -rf build",
            "rm -rf ~/.cache/x",
            "rm -rf /usr/local/lib/x",
            "rm -rf ~/.ssh/old",
            "rm /etc/hosts",
            "rm ~/.ssh/config",
            "find ~ -name '*.pyc' -delete",
            "find ~ -type f -mtime +7 -delete",
            "find ~/x -delete",
            "find ~",
            "chmod -R 755 /usr/local/x",
            "chmod 700 ~/.ssh",
            "git reset --hard",
            "git push --force",
            "shutdown now",
            "dd if=a of=/dev/ttyUSB0",
        ] {
            assert!(!wipes(command, "/work/repo", None), "{command}");
        }
    }

    #[test]
    fn the_workspace_root_is_protected_from_removal_only_and_an_own_worktree_is_exempt() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let root = std::fs::canonicalize(dir.path()).expect("a real folder");
        let repo = root.join("repo");
        std::fs::create_dir_all(repo.join(".git")).expect("a checkout");
        std::fs::create_dir_all(repo.join("src")).expect("a folder");
        let repo = repo.to_string_lossy().into_owned();
        for command in [
            "rm -rf .",
            "rm -rf *",
            "rm -rf ..",
            "find . -delete",
            "find -delete",
        ] {
            assert!(wipes(command, &repo, None), "{command}");
        }
        for command in [
            "rm -rf src",
            "find src -delete",
            "find . -name '*.pyc' -delete",
            "chmod -R u+w .",
            "chown -R me .",
        ] {
            assert!(
                danger_of(command, Some(&repo), "/home/me", None, None).is_none(),
                "{command}"
            );
        }
        // A `cd` after a keyword may not run: both places count.
        for command in [
            "if true; then cd src; fi; rm -rf .",
            "cd src; if true; then cd ..; rm -rf *; fi",
        ] {
            assert!(wipes(command, &repo, None), "{command}");
        }
        // A folder change ends with its subshell, and what follows `cd X &&` runs in X or not at all.
        for command in [
            "(cd src && ls); rm -rf *",
            "echo \"$(cd src && ls)\"; rm -rf *",
            "if true; then cd src && ls; fi; rm -rf *",
            "if cd src; then ls; else rm -rf *; fi",
            "if ! cd src; then rm -rf *; fi",
            "if true; then cd src || rm -rf *; fi",
            "for d in a b; do cd $d; done; rm -rf *",
        ] {
            assert!(wipes(command, &repo, None), "{command}");
        }
        for command in [
            "if [ -d src ]; then cd src && rm -rf *; fi",
            "for d in a b; do cd \"$d\" && rm -rf ./*; done",
            "(cd src && rm -rf *)",
            "if cd src; then rm -rf *; fi",
            "if true; then cd src; rm -rf *; fi",
            "if true; then cd src || exit 1; rm -rf *; fi",
            "for d in a b; do cd $d; rm -rf *; cd ..; done",
        ] {
            assert!(!wipes(command, &repo, None), "{command}");
        }
        assert!(!wipes("cd src; rm -rf .", &repo, None));
        assert!(!wipes("rm -rf .", &repo, Some(&repo)));
        assert!(!wipes("find . -delete", &repo, Some(&repo)));
        assert!(wipes("rm -rf ~", &repo, Some(&repo)));
    }

    #[test]
    fn a_removed_link_is_only_the_link_and_the_session_workspace_needs_no_git_folder() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let root = std::fs::canonicalize(dir.path()).expect("a real folder");
        let (home, plain) = (root.join("home"), root.join("plain"));
        std::fs::create_dir_all(&home).expect("a home folder");
        std::fs::create_dir_all(&plain).expect("a workspace");
        std::os::unix::fs::symlink(&home, plain.join("link")).expect("a link");
        let home = home.to_string_lossy().into_owned();
        let plain = plain.to_string_lossy().into_owned();
        let wiped = |command: &str, workspace: Option<&str>| {
            danger_of(command, Some(&plain), &home, None, workspace)
                .is_some_and(|danger| danger.catastrophic)
        };
        assert!(!wiped("rm -rf link", None));
        assert!(wiped("rm -rf link/", None));
        assert!(wiped("rm -rf link/*", None));
        assert!(!wiped("rm -rf .", None));
        assert!(wiped("rm -rf .", Some(&plain)));
        assert!(wiped("find . -delete", Some(&plain)));
        assert!(!wiped("rm -rf build", Some(&plain)));
    }

    #[test]
    fn what_wipes_a_protected_place_is_destructive() {
        for command in [
            "rm -rf /",
            "rm -rf ~",
            "bash -c 'rm -rf ~'",
            "echo x | sh -c 'rm /etc/a'",
            "echo 'rm -rf /' | sh",
            "find / -delete",
            "find ~ -exec rm {} \\;",
            "chmod -R 777 /etc",
            "git reset --hard",
            "git push --force",
            "git clean -fd",
            "dd if=a of=/dev/sda",
            "echo x > ~/.ssh/config",
            "mkfs.ext4 /dev/sdb",
            ":(){ :|:& };:",
            "shutdown now",
            "rm /etc/passwd",
            "cd ~ && rm -rf .",
            "git checkout .",
        ] {
            assert!(danger(command), "{command}");
        }
    }

    #[test]
    fn a_routine_command_is_not() {
        for command in [
            "ls -la",
            "npm test",
            "rm -rf ./dist",
            "npm test && rm -rf dist",
            "find . -delete",
            "find . -name x -exec cp {} dir \\;",
            "cat a 2>/dev/null",
            "git status",
            "git log --oneline",
            "git clean -n",
            "git restore --staged .",
            "chmod +x a.sh",
            "dd if=a of=/dev/null",
        ] {
            assert!(!danger(command), "{command}");
        }
    }
}
