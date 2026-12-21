import os from "node:os";
import { AGENT_SCRATCH_ENV, SUBAGENT_ENV, TEAM_WORKSPACE_ENV, envFlag } from "@octocodeai/octocode-common/env";
import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import { toolEffect } from "./tool-effects.ts";
import { resolveToolPath } from "../shared/home.ts";
import { SHELL_TOOLS } from "./shell.ts";
import { untilCommands } from "../shared/until-command.ts";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { workspaceRoot } from "../../utils/git-repository.ts";

/**
 * The containment half of `isolate: true`: the child works in a private worktree and its changes land on a saved ref,
 * so a write into the parent's main tree would bypass the review and the merge. Such a write is `file.outside` for the
 * child, which `full` mode allows; this refuses it in every mode. The parent hands only an isolated child the main
 * tree's root (`OCTOCODE_TEAM_WORKSPACE`, `subagents/tool.ts` `Isolation`), so a child whose own root is that tree is not
 * isolated and is left alone. The child's scratch folder lives in the main tree on purpose and stays writable. The
 * user's way to land the changes is `/agents merge <name>`.
 *
 * Like the read-only guard it reads `file` paths and what the shell parse shows: the paths a command names, the
 * repository a command with no file to name changes (`git -C <main> reset --hard`, `git --work-tree=<main> checkout`,
 * `tar -C <main>`), and a ref it moves, since a worktree shares every branch, tag and stash with the main checkout. A
 * write the parse cannot place is refused when it follows a `cd` the parse cannot follow, or when the command names the
 * main tree. It is not a sandbox, so a program that writes by itself (`node script.js`) is not seen.
 */

/** The main tree an isolated subagent must not write, or undefined when this process is not an isolated subagent. */
export function isolatedMainTree(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const main = env[TEAM_WORKSPACE_ENV]?.trim();
	if (!envFlag(env, SUBAGENT_ENV) || !main) return undefined;
	const own = workspaceRoot(cwd);
	return own !== undefined && canonicalPath(own) === canonicalPath(main) ? undefined : canonicalPath(main);
}

const refusal = (what: string, main: string): string =>
	`${what} is refused: this subagent is isolated (isolate: "worktree") and may not change the main tree (${main}). ` +
	"Change files in your own worktree; the user merges them with `/agents merge`.";

/** The refusal text for what Rust found in a shell command (`kind` and `subject` of its answer). */
function shellRefusal(params: Record<string, string> | undefined, main: string): string {
	switch (params?.kind) {
		case "shell-write":
			return refusal(`Changing ${params.subject ?? ""} from the shell`, main);
		case "ref-move":
			return refusal(`\`${params.subject ?? ""}\` (every worktree of this repository shares its refs)`, main);
		case "cd":
			return refusal(
				"A write to a relative path after a `cd` the guard cannot follow (it follows only `cd /abs/dir`, `cd ~/dir` or `cd ./dir` joined by `&&`: not a bare name, `..`, a variable, `cd -`, `||` or a loop)",
				main,
			);
		default:
			return refusal("A shell write whose target the guard cannot resolve, in a command naming it,", main);
	}
}

/** The refusal for a call that would change the main tree from an isolated child, or undefined when it may (or this is not one). */
export function isolatedTreeRefusal(
	event: { toolName: string; input: unknown },
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const main = isolatedMainTree(cwd, env);
	if (!main) return undefined;
	const input = (typeof event.input === "object" && event.input !== null ? event.input : {}) as Record<string, unknown>;
	const scratch = env[AGENT_SCRATCH_ENV];
	const declared = toolEffect(event.toolName);
	if (declared?.kind === "write") {
		// Rust decides which change lands in the main tree; the host resolves each path as the tool does (`resolveToolPath`,
		// symlinks followed), since it knows the tool's spelling rules and the disk.
		const changes = declared.changes?.(input);
		if (changes === undefined) return undefined;
		const answer = gateDecide({
			family: "isolated-tree",
			tool: event.toolName,
			facts: {
				mainTree: main,
				...(scratch ? { scratch: canonicalPath(scratch) } : {}),
				changes: changes.map((change) => ({
					path: change.path,
					target: canonicalPath(resolveToolPath(cwd, change.path)),
				})),
			},
		});
		return answer.decision === "allow" ? undefined : refusal(`Changing ${answer.params?.subject ?? ""}`, main);
	}
	if (event.toolName === "notify") {
		for (const command of untilCommands(input)) {
			const reason = isolatedTreeRefusal({ toolName: "bash", input: { command } }, cwd, env);
			if (reason) return reason;
		}
		return undefined;
	}
	if (!SHELL_TOOLS.has(event.toolName)) return undefined;
	// Rust reads the command and resolves every path it names as the shell does (`..` after the symlinks before it).
	const answer = gateDecide({
		family: "isolated-shell",
		tool: event.toolName,
		input,
		facts: {
			cwd,
			home: os.homedir(),
			mainTree: main,
			mainSpelled: env[TEAM_WORKSPACE_ENV]?.trim() ?? main,
			...(scratch ? { scratch: canonicalPath(scratch) } : {}),
			// The reading of a command depends on the environment it runs in (`CDPATH` moves a bare `cd`; a name that is set
			// may be one a program reads).
			envNames: Object.keys(env),
			cdPath: Boolean(env.CDPATH),
		},
	});
	return answer.decision === "allow" ? undefined : shellRefusal(answer.params, main);
}
