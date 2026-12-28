import os from "node:os";
import type { RmGuardFacts } from "../../core/rust-core/napi-bridge-types.ts";
import { workspaceRoot } from "../../utils/git-repository.ts";
import { ownWorktreeRoot } from "../worktree-paths/own-worktree.ts";
import { RM_GUARD_ENV } from "../shared/rm-guard-protocol.ts";

/**
 * What an `rm` in a shell started in `cwd` may not take: the facts the check of the command's text uses too
 * (`permission/shell-mode.ts`). Set for every shell, so a value this process inherited from another agent's shell never
 * reaches its own.
 */
export function rmGuardVariables(cwd: string): Record<string, string> {
	const workspace = workspaceRoot(cwd);
	const ownWorktree = ownWorktreeRoot(cwd);
	const facts: RmGuardFacts = {
		home: os.homedir(),
		...(workspace === undefined ? {} : { workspace }),
		...(ownWorktree === undefined ? {} : { ownWorktree }),
	};
	return { [RM_GUARD_ENV]: JSON.stringify(facts) };
}
