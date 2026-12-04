import os from "node:os";
import type { GateAnswer, ShellDetail, ShellModeFacts } from "@octocodeai/octocode-contracts/gate-question";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import { getOctocodeHome } from "../../config.ts";
import { workspaceRoot } from "../../utils/git-repository.ts";
import { activeCommandSandbox } from "../../utils/command-sandbox.ts";
import { ownWorktreeRoot } from "../worktree-paths/own-worktree.ts";
import { optionalString } from "../shared/util.ts";
import { envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { shellTargetPath, stateStoreFacts } from "./file-access.ts";
import type { BashFileTarget } from "./bash-types.ts";
import { globalMemoryFile, workspaceMemoryFile } from "./memory-files.ts";
import type { PermissionMode } from "./mode-names.ts";
import { SHELL_TOOLS } from "./shell.ts";

/**
 * What Rust decides of a shell command under a permission mode: its action class (`shell`, `shell.destructive`,
 * `shell.unsandboxed`), the places it writes and what each adds (`file.outside` for a write outside the workspace, through a
 * hard link or into a file a later session loads; the `shell.target` reason for a target no check can place), and the
 * refusal, in every mode, of a write to Octocode's state or a curated memory file. The host supplies where this machine's
 * state folders, memory files and workspace are; the sentence of a refusal is rendered here from its reason code.
 */

/** The facts of one shell question: the machine's state folders, memory files and workspace, and the places the source policy already reports. */
function facts(
	mode: PermissionMode,
	cwd: string,
	known: readonly (BashFileTarget & { allowed: boolean })[],
	env: NodeJS.ProcessEnv,
): ShellModeFacts {
	const root = workspaceRoot(cwd);
	const own = ownWorktreeRoot(cwd, env);
	const workspaceMemory = workspaceMemoryFile(cwd);
	return {
		mode,
		grants: [],
		cwd,
		home: os.homedir(),
		commandSandbox: activeCommandSandbox() !== undefined,
		...(root === undefined ? {} : { workspace: root }),
		...(own === undefined ? {} : { ownWorktree: own }),
		octocodeHome: canonicalPath(getOctocodeHome()),
		stores: stateStoreFacts(),
		memory: {
			globalFile: globalMemoryFile(env).path,
			workspaceFile: workspaceMemory.path,
			workspaceRoot: workspaceMemory.root,
			subagent: envFlag(env, SUBAGENT_ENV),
		},
		known: known.filter((target) => target.kind === "write").map((target) => shellTargetPath(target) ?? null),
		envNames: Object.keys(env),
		cdPath: Boolean(env.CDPATH),
	};
}

/**
 * Rust's reading of a shell call, or undefined for a call that is not one (another tool, no command). Only a `bash` call is read for its write targets.
 * `known` are the write targets the source policy already reports; they are not asked again.
 */
export function shellMode(
	invocation: { toolName: string; input: unknown },
	cwd: string,
	mode: PermissionMode,
	known: readonly (BashFileTarget & { allowed: boolean })[] = [],
	env: NodeJS.ProcessEnv = process.env,
): GateAnswer | undefined {
	const input = typeof invocation.input === "object" && invocation.input !== null ? invocation.input : {};
	const { command, type, sandbox } = input as Record<string, unknown>;
	if (!SHELL_TOOLS.has(invocation.toolName) || optionalString(command) === undefined) return undefined;
	const question = {
		family: "shell-mode" as const,
		tool: invocation.toolName,
		input: { command, ...(type === "powershell" ? { type } : {}), ...(sandbox === false ? { sandbox } : {}) },
		facts: facts(mode, cwd, known, env),
	};
	// No cache across calls: the answer depends on the file system (symlinks, hard links, what exists), which changes between calls.
	return gateDecide(question);
}

/** What the answer found, which every `shell-mode` answer carries. */
export function shellDetail(answer: GateAnswer): ShellDetail {
	if (!answer.shell) throw new Error("a shell-mode answer carries no shell detail");
	return answer.shell;
}

/** The sentence for a write Rust refuses in every mode (`shell.state-folder`, `shell.memory-file`), or undefined for any other answer. */
export function shellRefusal(answer: GateAnswer): string | undefined {
	const shown = answer.params?.shown ?? "";
	if (answer.code === "shell.state-folder") {
		const real = answer.params?.real ?? "";
		const resolved = real === shown ? "" : ` (${shown} → ${real})`;
		return `${shown} is in Octocode's state folder${resolved}; Bash does not change it. Ask the user to change it themselves.`;
	}
	if (answer.code === "shell.memory-file")
		return answer.params?.subagent === "true"
			? `${shown} is a curated memory file; Bash does not change it, and a subagent's memory is read-only: put the note in your report's \`Noticed:\` line instead.`
			: `${shown} is a curated memory file; Bash does not change it. Save, update or delete notes with the \`memory\` tool.`;
	return undefined;
}
