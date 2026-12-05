import os from "node:os";
import type {
	GateAnswer,
	GateQuestion,
	ShellDetail,
	ShellModeFacts,
} from "@octocodeai/octocode-contracts/gate-question";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import { getOctocodeHome } from "../../config.ts";
import { workspaceRoot } from "../../utils/git-repository.ts";
import { activeCommandSandbox } from "../../utils/command-sandbox.ts";
import { ownWorktreeRoot } from "../worktree-paths/own-worktree.ts";
import { optionalString } from "../shared/util.ts";
import { envFlag, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { stateStoreFacts } from "./file-access.ts";
import type { SourceDecision } from "./source-policy/rules.ts";
import { globalMemoryFile, workspaceMemoryFile } from "./memory-files.ts";
import type { PermissionMode } from "./mode-names.ts";
import { SHELL_TOOLS } from "./shell.ts";

/**
 * What Rust decides of a shell command under a permission mode: its action class (`shell`, `shell.destructive`,
 * `shell.unsandboxed`), the places it reads and writes and what each adds (`file.outside` for a write outside the
 * workspace, through a hard link or into a file a later session loads; `read.outside` for a read the source policy reports
 * outside it; the `shell.target` reason for a target no check can place), which of those classes ask in the mode, and the
 * refusal, in every mode, of a write to Octocode's state or a curated memory file. The host supplies where this machine's
 * state folders, memory files and workspace are and what the source policy reports; the sentence of a refusal is
 * rendered here from its reason code.
 */

/** What the source policy reports of a shell call: its redirect and `tee` targets with its verdicts, and its broad Bash allowance. */
export type ShellSource = Pick<SourceDecision, "shellTargets" | "shellBroadAllowance">;

/** The facts of one shell question: the machine's state folders, memory files and workspace, and the places the source policy reports. */
function facts(
	mode: PermissionMode,
	cwd: string,
	source: ShellSource | undefined,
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
		sourceTargets: (source?.shellTargets ?? []).map(({ kind, raw, path, uncertain, allowed }) => ({
			kind,
			raw,
			...(path === undefined ? {} : { path }),
			...(uncertain === undefined ? {} : { uncertain }),
			allowed,
		})),
		broadAllowance: source?.shellBroadAllowance === true,
		envNames: Object.keys(env),
		cdPath: Boolean(env.CDPATH),
	};
}

/**
 * Rust's reading of a shell call, or undefined for a call that is not one (another tool, no command). Only a `bash` call is read for its write targets.
 * `source` is what the source policy reports of the call; a write it reports is not read again from the command.
 */
export function shellMode(
	invocation: { toolName: string; input: unknown },
	cwd: string,
	mode: PermissionMode,
	source?: ShellSource,
	env: NodeJS.ProcessEnv = process.env,
): GateAnswer | undefined {
	const question = shellModeQuestion(invocation, cwd, mode, source, env);
	// No cache across calls: the answer depends on the file system (symlinks, hard links, what exists), which changes between calls.
	return question === undefined ? undefined : gateDecide(question);
}

/** The `shell-mode` question `shellMode` puts to Rust, or undefined for a call that is not a shell command. */
export function shellModeQuestion(
	invocation: { toolName: string; input: unknown },
	cwd: string,
	mode: PermissionMode,
	source?: ShellSource,
	env: NodeJS.ProcessEnv = process.env,
): Extract<GateQuestion, { family: "shell-mode" }> | undefined {
	const input = typeof invocation.input === "object" && invocation.input !== null ? invocation.input : {};
	const { command, type, sandbox } = input as Record<string, unknown>;
	if (!SHELL_TOOLS.has(invocation.toolName) || optionalString(command) === undefined) return undefined;
	return {
		family: "shell-mode" as const,
		tool: invocation.toolName,
		input: { command, ...(type === "powershell" ? { type } : {}), ...(sandbox === false ? { sandbox } : {}) },
		facts: facts(mode, cwd, source, env),
	};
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
		// A relative spelling lands where the guard resolved it: from the working directory, following only `cd dir &&`.
		const relative = shown !== "" && !/^[/~$]/.test(shown);
		const where = relative
			? ` The path is relative: the guard resolves it from the working directory and follows only \`cd dir &&\` (not a \`cd\` joined by \`;\` or \`||\`, a variable or a loop); if you meant another folder, join the \`cd\` with \`&&\` or spell the absolute path; otherwise ask the user to change it themselves.`
			: " Ask the user to change it themselves.";
		return `${shown} is in Octocode's state folder${resolved}; Bash does not change it.${where}`;
	}
	if (answer.code === "shell.memory-file")
		return answer.params?.subagent === "true"
			? `${shown} is a curated memory file; Bash does not change it, and a subagent's memory is read-only: put the note in your report's \`Noticed:\` line instead.`
			: `${shown} is a curated memory file; Bash does not change it. Save, update or delete notes with the \`memory\` tool.`;
	return undefined;
}
