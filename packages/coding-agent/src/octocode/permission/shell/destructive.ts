import os from "node:os";
import { ownWorktreeRoot } from "../../worktree-paths/own-worktree.ts";
import { shellParse } from "./native.ts";

const posix = (file: string): string => file.replaceAll("\\", "/");

/** `~`, `$HOME` and `${HOME}` spellings of `target` expanded against `home`. */
export const expandHome = (target: string, home: string): string =>
	shellParse<string>("expandHome", { command: target, home });

/**
 * Why a shell command would be destructive (wipe `/`, home or the workspace root, `rm` in a system folder, any change in
 * `~/.ssh`, `chmod -R` on a protected root, a git call that discards work, write to a disk device, format a disk, power
 * off, fork-bomb), else undefined. Relative targets resolve against `cwd`, which `cd` moves along the line. It reads the
 * command's words; it is not a security boundary.
 */
export function catastrophicCommand(command: string, cwd?: string): string | undefined {
	const own = cwd === undefined ? undefined : ownWorktreeRoot(cwd);
	return (
		shellParse<string | null>("catastrophic", {
			command,
			home: posix(os.homedir()),
			...(cwd === undefined ? {} : { cwd: posix(cwd) }),
			...(own === undefined ? {} : { own: posix(own) }),
		}) ?? undefined
	);
}
