//! Whether an `rm` about to delete whole folders would take a protected one with it. The `rm` stand-in of the agent shells
//! asks (`packages/coding-agent/src/octocode/cli/rm-guard.ts`) with the words the shell already expanded, which the check
//! of the command's text (`shell/destructive.rs`) never sees: an empty variable, a glob, an `rm` inside a script. Both
//! protect the same folders (`removal_roots`). It stops accidents: a program that deletes by itself does not ask.
//!
//! Folders are compared by what they are, not by how they are spelled, so another case, a link on the way or a second
//! mount of the same folder makes no difference.

use crate::paths::canonical_path;
use crate::shell::removal_roots;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::Path;

/// Where the `rm` runs and what is protected there.
#[derive(Clone, Copy, Debug)]
pub struct RmPlace<'a> {
    /// The folder relative operands start from.
    pub cwd: &'a Path,
    pub home: &'a str,
    /// The session's workspace root, when it has one: not whichever checkout the `rm` runs in.
    pub workspace: Option<&'a str>,
    /// The agent's own isolated worktree, which is its own to clear.
    pub own_worktree: Option<&'a str>,
}

/// Why the call is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RmRefusal {
    /// The operand that is the protected folder or holds it; `None` when the operands together are all its visible entries.
    pub operand: Option<usize>,
    /// The protected folder.
    pub root: String,
}

/// A name of one folder reaches the same identity as every other name of it.
#[cfg(unix)]
type Identity = (u64, u64);
#[cfg(not(unix))]
type Identity = std::path::PathBuf;

/// What `path` names, as `rm` takes it: a link itself, unless a trailing `/` or `/.` makes the system follow it.
#[cfg(unix)]
fn named(path: &Path) -> Option<Identity> {
    use std::os::unix::fs::MetadataExt;
    let found = fs::symlink_metadata(path).ok()?;
    Some((found.dev(), found.ino()))
}

#[cfg(not(unix))]
fn named(path: &Path) -> Option<Identity> {
    let link = fs::symlink_metadata(path).ok()?.file_type().is_symlink();
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) if link && !follows(path.as_os_str()) => {
            Some(fs::canonicalize(parent).ok()?.join(name))
        }
        _ => fs::canonicalize(path).ok(),
    }
}

#[cfg(not(unix))]
fn follows(path: &OsStr) -> bool {
    let bytes = path.as_encoded_bytes();
    let last = bytes
        .rsplit(|byte| std::path::is_separator(char::from(*byte)))
        .next();
    matches!(last, Some(b"" | b"." | b".."))
}

/// What `path` leads to, with links followed.
#[cfg(unix)]
fn reached(path: &Path) -> Option<Identity> {
    use std::os::unix::fs::MetadataExt;
    let found = fs::metadata(path).ok()?;
    Some((found.dev(), found.ino()))
}

#[cfg(not(unix))]
fn reached(path: &Path) -> Option<Identity> {
    fs::canonicalize(path).ok()
}

/// Every folder whose removal takes a protected root along: the roots and all that hold one, both as spelled (a link on
/// the way counts itself) and with links resolved.
fn holders(roots: &[String]) -> HashMap<Identity, &str> {
    let mut found = HashMap::new();
    for root in roots {
        for folder in Path::new(root).ancestors() {
            for identity in [named(folder), reached(folder)].into_iter().flatten() {
                found.entry(identity).or_insert(root.as_str());
            }
        }
        for folder in canonical_path(Path::new(root)).ancestors() {
            if let Some(identity) = reached(folder) {
                found.entry(identity).or_insert(root.as_str());
            }
        }
    }
    found
}

/// The names in `folder` that a `*` matches.
fn visible_entries(folder: &str) -> Vec<OsString> {
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name())
        .filter(|name| !name.as_encoded_bytes().starts_with(b"."))
        .collect()
}

/// The root whose visible entries `operands` cover, as an expanded `~/*` does. A root with one visible entry does not
/// count: deleting that entry by its name looks the same.
fn emptied_root<'a>(operands: &[&OsStr], cwd: &Path, roots: &'a [String]) -> Option<&'a String> {
    let mut names: HashMap<Identity, HashSet<OsString>> = HashMap::new();
    let mut parents: HashMap<std::path::PathBuf, Option<Identity>> = HashMap::new();
    for operand in operands {
        let path = cwd.join(operand);
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            continue;
        };
        let folder = parents
            .entry(parent.to_path_buf())
            .or_insert_with(|| reached(parent));
        if let Some(folder) = folder {
            names
                .entry(folder.clone())
                .or_default()
                .insert(name.to_owned());
        }
    }
    roots.iter().find(|root| {
        let Some(named) = reached(Path::new(root)).and_then(|identity| names.get(&identity)) else {
            return false;
        };
        let entries = visible_entries(root);
        entries.len() > 1 && entries.iter().all(|name| named.contains(name))
    })
}

/// Why a recursive `rm` with these words is refused, or `None`. Every word is judged before the first delete. Options may
/// be among them: they name no folder. An operand that does not exist is no reason, nor is an empty one: `rm` skips both.
#[must_use]
pub fn rm_refusal(operands: &[&OsStr], place: &RmPlace) -> Option<RmRefusal> {
    let roots = removal_roots(place.home, place.workspace, place.own_worktree);
    let holders = holders(&roots);
    let given: Vec<(usize, &OsStr)> = operands
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, operand)| !operand.is_empty())
        .collect();
    for (at, operand) in &given {
        if let Some(root) = named(&place.cwd.join(operand)).and_then(|found| holders.get(&found)) {
            return Some(RmRefusal {
                operand: Some(*at),
                root: (*root).to_owned(),
            });
        }
    }
    let given: Vec<&OsStr> = given.into_iter().map(|(_, operand)| operand).collect();
    emptied_root(&given, place.cwd, &roots).map(|root| RmRefusal {
        operand: None,
        root: root.clone(),
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    struct Fake {
        _dir: tempfile::TempDir,
        root: PathBuf,
    }

    /// A machine in a temporary folder: a home with a workspace in it, and a folder outside both.
    fn fake() -> Fake {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let root = fs::canonicalize(dir.path()).expect("a real folder");
        for folder in [
            "users/me/docs",
            "users/me/.ssh",
            "users/me/work/src/deep",
            "users/me/work/.git",
            "out/x",
        ] {
            fs::create_dir_all(root.join(folder)).expect("a folder");
        }
        for file in [
            "users/me/a b\nc",
            "users/me/work/README",
            "users/me/.ssh/id",
        ] {
            fs::write(root.join(file), "x").expect("a file");
        }
        Fake { _dir: dir, root }
    }

    impl Fake {
        fn at(&self, path: &str) -> String {
            self.root.join(path).to_string_lossy().into_owned()
        }

        fn judge(&self, cwd: &str, operands: &[&str], own: bool) -> Option<RmRefusal> {
            let (home, workspace) = (self.at("users/me"), self.at("users/me/work"));
            let operands: Vec<&OsStr> = operands.iter().map(OsStr::new).collect();
            rm_refusal(
                &operands,
                &RmPlace {
                    cwd: &self.root.join(cwd),
                    home: &home,
                    workspace: Some(&workspace),
                    own_worktree: own.then_some(workspace.as_str()),
                },
            )
        }

        fn refuses(&self, cwd: &str, operands: &[&str]) -> bool {
            self.judge(cwd, operands, false).is_some()
        }
    }

    #[test]
    fn a_protected_root_and_what_holds_it_is_refused_however_it_is_spelled() {
        let fake = fake();
        for operand in [
            "/",
            "//",
            "/.",
            "/usr",
            "/usr/../usr/",
            "/etc",
            &fake.at("users/me"),
            &fake.at("users/me/"),
            &fake.at("users/me/."),
            &fake.at("users/me/docs/.."),
            &fake.at("users"),
            &fake.at("users/me/.ssh"),
            &fake.at("users/me/work"),
            "../../users/me",
        ] {
            assert!(fake.refuses("out/x", &[operand]), "{operand}");
        }
        assert!(fake.refuses("users/me/work", &["-rf", "."]));
        assert!(fake.refuses("users/me/work/src", &[".."]));
        assert!(fake.refuses("users/me", &["work"]));
    }

    #[test]
    fn what_is_below_a_root_missing_or_empty_is_not_refused() {
        let fake = fake();
        for operand in [
            "",
            "-rf",
            "--",
            "src",
            "README",
            "./src/deep/",
            "no/such/..",
            "/usr/local/lib/no-such-thing",
            &fake.at("users/me/docs"),
            &fake.at("users/me/.ssh/id"),
            &fake.at("users/me/no-such"),
            &fake.at("out"),
        ] {
            assert!(!fake.refuses("users/me/work", &[operand]), "{operand:?}");
        }
        // A folder that is gone holds nothing a relative name could reach.
        assert!(!fake.refuses("gone", &["..", "x"]));
    }

    #[test]
    fn one_bad_operand_refuses_the_call_and_is_named() {
        let fake = fake();
        let home = fake.at("users/me");
        assert_eq!(
            fake.judge("users/me/work", &["-rf", "src", "README", &home], false),
            Some(RmRefusal {
                operand: Some(3),
                root: home
            })
        );
    }

    #[test]
    fn a_link_is_only_a_link_until_a_slash_follows_it() {
        let fake = fake();
        symlink(fake.root.join("users/me"), fake.root.join("out/link")).expect("a link");
        symlink(fake.root.join("users"), fake.root.join("out/up")).expect("a link");
        assert!(!fake.refuses("out", &["link"]));
        assert!(fake.refuses("out", &["link/"]));
        assert!(fake.refuses("out", &["link/."]));
        assert!(fake.refuses("out", &["up/me"]));
        assert!(!fake.refuses("out", &["up/me/docs"]));
        // `..` applies after the link: this is the folder that holds the home folder.
        assert!(fake.refuses("out", &["link/.."]));
    }

    #[test]
    fn a_home_that_is_a_link_is_protected_as_the_link_and_as_the_folder() {
        let fake = fake();
        symlink(fake.root.join("users/me"), fake.root.join("out/home")).expect("a link");
        let home = fake.at("out/home");
        let cwd = fake.root.join("users/me/work");
        let place = RmPlace {
            cwd: &cwd,
            home: &home,
            workspace: None,
            own_worktree: None,
        };
        for operand in [&home, &fake.at("users/me"), &fake.at("users")] {
            assert!(
                rm_refusal(&[OsStr::new(operand)], &place).is_some(),
                "{operand}"
            );
        }
        assert!(rm_refusal(&[OsStr::new("src")], &place).is_none());
    }

    #[test]
    fn every_visible_entry_of_a_root_is_the_root() {
        let fake = fake();
        let all = ["docs", "a b\nc"];
        // `work` is refused by itself, so the glob of a home without one shows the rule.
        let home = fake.at("users/me");
        let cwd = fake.root.join("users/me");
        fs::rename(cwd.join("work"), fake.root.join("out/work")).expect("moved");
        let place = RmPlace {
            cwd: &cwd,
            home: &home,
            workspace: None,
            own_worktree: None,
        };
        let judge = |operands: &[&str]| {
            let operands: Vec<&OsStr> = operands.iter().map(OsStr::new).collect();
            rm_refusal(&operands, &place)
        };
        let refusal = Some(RmRefusal {
            operand: None,
            root: home.clone(),
        });
        assert_eq!(judge(&all), refusal);
        let absolute = all.map(|name| format!("{home}/{name}"));
        assert_eq!(judge(&[&absolute[0], &absolute[1]]), refusal);
        assert_eq!(judge(&[&all[..1], &["nope"]].concat()), None);
        // One entry left: an ordinary delete of it.
        fs::remove_file(cwd.join("a b\nc")).expect("removed");
        assert_eq!(judge(&["docs"]), None);
        // The same names in a folder that is no root.
        assert!(!fake.refuses("out", &["x", "work"]));
    }

    #[test]
    fn the_workspace_is_the_sessions_and_an_own_worktree_is_its_own_to_clear() {
        let fake = fake();
        fs::create_dir_all(fake.root.join("out/x/.git")).expect("another checkout");
        fs::create_dir_all(fake.root.join("out/x/a")).expect("a folder");
        fs::create_dir_all(fake.root.join("out/x/b")).expect("a folder");
        assert!(!fake.refuses("out/x", &["a", "b"]));
        assert!(!fake.refuses("out", &["x"]));
        assert!(fake.refuses("users/me/work", &["src", "README"]));
        assert!(
            fake.judge("users/me/work", &["src", "README"], true)
                .is_none()
        );
        assert!(
            fake.judge("users/me/work", &[&fake.at("users/me")], true)
                .is_some()
        );
    }
}
