//! The containment half of `isolate: true`: an isolated child works in a private worktree and its changes land on a saved
//! ref, so a write into the parent's main tree would bypass the review and the merge. Ports
//! `permission/isolated-tree.ts` (`isolatedTreeRefusal`): `file` paths, what the shell parse shows a command writes, the
//! repository a command with no file to name changes, a ref it moves (a worktree shares every branch, tag and stash with
//! the main checkout), and a write the parse cannot place when the command names the main tree. The child's scratch
//! folder lives in the main tree on purpose and stays writable. It is not a sandbox: a program that writes by itself
//! (`node script.js`) is not seen.

use super::mutation::shell_mutation;
use super::syntax::parse_syntax;
use crate::paths::{canonical_path, is_within, shell_path};
use std::path::{Path, PathBuf};

/// The part of a word's source text before anything expands: `../main/$X` names the main tree whatever `$X` holds.
fn literal_start(raw: &str) -> &str {
    let raw = raw.strip_prefix(['"', '\'']).unwrap_or(raw);
    raw.split(['$', '`', '*', '?', '[', '{', '"', '\''])
        .next()
        .unwrap_or("")
}

/// Why a shell command is refused: the file it changes in the main tree, the ref it moves, a write after a `cd` the
/// guard cannot follow, or a write whose target it cannot place in a command that names the main tree.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ShellRefusal {
    Write(String),
    RefMove(String),
    Cd,
    Unplaceable,
}

/// The tree an isolated child may not change and where the child runs, as `isolatedTreeRefusal` reads them.
pub(crate) struct Isolation<'a> {
    pub cwd: &'a str,
    pub home: &'a Path,
    /// The main tree, canonical.
    pub main: &'a Path,
    /// The main tree as the team workspace variable spells it, besides the canonical form.
    pub spelled: &'a str,
    /// The folders of the main tree the child may write, canonical.
    pub scratch: &'a [PathBuf],
}

impl Isolation<'_> {
    fn lands_in_main(&self, target: &Path) -> bool {
        is_within(target, self.main) && !self.scratch.iter().any(|root| is_within(target, root))
    }

    /// A word of a shell command lands in the main tree (`shellPath`: `..` follows the symlinks before it).
    fn shell_into_main(&self, raw: &str) -> bool {
        self.lands_in_main(&canonical_path(&shell_path(self.cwd, raw, self.home)))
    }

    /// Why `command` is refused, or `None` when it may run.
    pub(crate) fn shell_refusal(&self, command: &str) -> Option<ShellRefusal> {
        let effect = shell_mutation(command, 0);
        let found = effect
            .writes
            .iter()
            .chain(&effect.databases)
            .chain(&effect.areas)
            .chain(&effect.unread_areas)
            .find(|file| self.shell_into_main(file));
        if let Some(file) = found {
            return Some(ShellRefusal::Write(file.clone()));
        }
        if let Some(moved) = effect.ref_moves.first() {
            return Some(ShellRefusal::RefMove(moved.clone()));
        }
        if effect.after_directory_change {
            return Some(ShellRefusal::Cd);
        }
        // An awk call outside its allowlist or a swapped program is uncertain here too: what it runs may write the main tree.
        if !effect.uncertain && effect.awk_unread.is_none() && effect.program_swap.is_none() {
            return None;
        }
        let main = self.main.to_string_lossy();
        let names_main = command.contains(self.spelled)
            || command.contains(&*main)
            || parse_syntax(command).commands.iter().any(|part| {
                part.tokens
                    .iter()
                    .any(|token| self.shell_into_main(literal_start(&token.raw)))
            });
        names_main.then_some(ShellRefusal::Unplaceable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(text: &str) -> bool {
        let home = PathBuf::from("/home/test");
        let main = canonical_path(Path::new("/work/main"));
        let scratch = [canonical_path(Path::new(
            "/work/main/.octocode/agent/temp/agents/impl-1",
        ))];
        Isolation {
            cwd: "/work/wt",
            home: &home,
            main: &main,
            spelled: "/work/main",
            scratch: &scratch,
        }
        .shell_refusal(text)
        .is_some()
    }

    #[test]
    fn what_the_shell_changes_in_the_main_tree_is_refused() {
        for text in [
            "touch /work/main/x",
            "echo x > /work/main/x",
            "git -C /work/main reset --hard",
            "tar xf a.tar -C /work/main",
            "git branch -f main HEAD",
            "git update-ref refs/heads/x HEAD",
            "git stash",
            "git tag -d v1",
            "git push . HEAD:main",
            "cd /work/main/src && echo x > y",
            "cd .. && echo x > y",
        ] {
            assert!(command(text), "{text}");
        }
    }

    #[test]
    fn work_in_the_own_worktree_and_new_refs_are_allowed() {
        for text in [
            "echo x > out.txt",
            "git commit -am x",
            "git branch topic",
            "git checkout -b topic",
            "git stash list",
            "git push origin topic",
            "cat /work/main/a.ts",
            "git -C /work/wt status",
        ] {
            assert!(!command(text), "{text}");
        }
    }

    #[test]
    fn an_unplaceable_write_is_refused_only_when_the_command_names_the_main_tree() {
        assert!(command("AWKPATH=/work/main gawk -i inplace '{print}' f"));
        assert!(!command("awk -F $X '{print}' f"));
    }
}
