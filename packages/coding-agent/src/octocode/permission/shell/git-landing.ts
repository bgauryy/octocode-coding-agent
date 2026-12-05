import { hostEnvironment, shellParse } from "./native.ts";

/** The branch an earlier `git switch` or `git checkout` on the same line leaves the checkout on. */
export interface SwitchedBranch {
	name: string;
	/** The line makes it (`-c`, `-b`), so no ref says it exists yet; a detached HEAD is one that no default branch matches. */
	created: boolean;
}

export interface GitLanding {
	/** `git merge`, `git pull`… */
	command: string;
	/** Where it acts, spelled as the line spells it: `""` is the command's own directory. It may be any of them, after a `cd a; …`. */
	dirs: string[];
	switchedTo?: SwitchedBranch;
}

/**
 * The git commands of a bash line that land commits on a branch, and where they act, for the `worktree.merge` ask, as the
 * Rust parse reads them (wrappers, lists, `cd`, `git -C`, `sh -c`, `eval`, a shell's heredoc or piped `echo`, `find -exec`).
 * A line it cannot read, or a git call whose directory it cannot place, yields nothing. `env` is the line's environment
 * (`CDPATH` makes a bare `cd name` unplaceable).
 */
export const gitLandings = (command: string, env: NodeJS.ProcessEnv = process.env): GitLanding[] =>
	shellParse<GitLanding[]>("gitLandings", { command, env: hostEnvironment(env) });
