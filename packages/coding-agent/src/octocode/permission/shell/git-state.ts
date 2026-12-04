import { gateDecide } from "../../../core/rust-core/gate-decide.ts";

/**
 * The first git index or history mutation `command` runs (`git add`, `git commit`, `git stash`, `git reset`,
 * `git switch main`, `git checkout -- <path>`, `git worktree add`...), past wrappers, command chains, `eval` and the
 * scripts of `bash -c`, a heredoc or `echo … | sh`; else undefined. Rust reads the command (`octocode-core-policy`
 * `shell/git_state.rs`; its lists are `permission/gate-lists.json`): this asks it as a subagent in the shared tree, which
 * is refused every mutation.
 */
export function gitStateMutation(command: string): string | undefined {
	const answer = gateDecide({
		family: "git-state",
		tool: "bash",
		input: { command },
		facts: { subagent: true, isolated: false, peersKnown: false, orchestratorKnown: false },
	});
	return answer.params?.what;
}
