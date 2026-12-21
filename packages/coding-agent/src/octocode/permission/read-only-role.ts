import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import type { GateAnswer } from "@octocodeai/octocode-contracts/gate-question";
import { readOnlyRole } from "../shared/read-only-env.ts";
import { memoryMutation } from "../shared/archive-operation.ts";
import os from "node:os";
import path from "node:path";
import { AGENT_SCRATCH_ENV } from "@octocodeai/octocode-common/env";
import { toolEffect } from "./tool-effects.ts";
import { workspacePaths } from "../shared/home.ts";
import { optionalString } from "../shared/util.ts";
import { SHELL_TOOLS } from "./shell.ts";
import { joiningCd } from "./bash-cwd.ts";
import { workspaceRoot } from "../../utils/git-repository.ts";
import { agentDirStateFacts } from "./later-session-loaded.ts";
import { AGENT_FOLDERS } from "../../storage/agent-layout.ts";
import { browserEscalations } from "./browser-escalation.ts";
import { browserMcpTool } from "@octocodeai/octocode-common/browser-mcp";
import { DESKTOP_SERVER, isMcpToolName, mcpNamespace } from "@octocodeai/octocode-common/mcp-names";
import { mcpCallChange } from "./mcp-reads.ts";
import { untilCommands } from "../shared/until-command.ts";

/**
 * The permission-layer half of a `readOnly: true` profile (reviewer, researcher, browser): the child's prompt says to
 * investigate and report, and this refuses what would change the repository whatever mode the session is in. It
 * allows a write to the child's scratch folder (`OCTOCODE_AGENT_SCRATCH`), to `.octocode/agent/temp/`, to the throwaway folder
 * `.octocode/agent/tmp/` and to Markdown docs under `.octocode/agent/` except its state, checkouts and `MEMORY.md`
 * (`loadedFromAgentDir`): a task names its output path only in its text, so the guard cannot know
 * it, and the documented destinations are `.octocode/agent/<topic>/*.md`. For shell commands it
 * refuses what the parse shows as a change anywhere but the temporary folders (`shell/mutation.ts`), programs
 * that write or run code through their options or change remote state (`shell/role-exec.ts`: `gh pr merge`, `man -P`), and any git call
 * but a listed read (the Rust policy crate's `shell/git_forms.rs`), and any `octocode` run (the product starts a session without these limits); it is
 * not a sandbox, so a program that writes by itself (`node script.js`) is not seen. Any other MCP tool runs only when a
 * trusted server entry declares it read-only (`mcp-reads.ts`). A browser MCP call that leaves the isolated browser
 * (the real profile, another program as the browser, download CDP, an upload from outside the workspace;
 * `browser-escalation.ts`) is refused too, though the profile may grant `browser.control` for the package's own tools.
 * Cookie access, by CDP or the `cookies` tool, is not refused: it is a `browser.cookies` ask that reaches the user.
 */

export { readOnlyRole };

/** The facts of where a read-only role may write: its scratch folder, the workspace's `.octocode/agent/` folders and the names that are state. */
function writableFacts(cwd: string, env: NodeJS.ProcessEnv) {
	const { agent, temp } = workspacePaths(cwd);
	const state = agentDirStateFacts();
	const scratch = env[AGENT_SCRATCH_ENV];
	return {
		cwd,
		home: os.homedir(),
		...(scratch ? { scratch } : {}),
		agentDir: agent,
		tempDir: temp,
		tmpFolder: AGENT_FOLDERS.tmp,
		sessionsFolder: "sessions",
		agentStateNames: state.names,
		agentStatePrefix: state.prefix,
	};
}

/**
 * Whether a read-only child may write `target` (canonical): its scratch folder, `.octocode/agent/temp/`, the workspace's
 * throwaway folder `.octocode/agent/tmp/` (`agentTmpDir`, which retention expires), a topic's `.octocode/agent/<topic>/tmp/`,
 * or a Markdown doc under `.octocode/agent/` outside its state, checkouts and `MEMORY.md`. Rust decides (`role-file-write`):
 * the desktop server's screenshot check asks it too.
 */
export function mayWrite(target: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
	const answer = gateDecide({
		family: "role-file-write",
		tool: "file",
		facts: { ...writableFacts(cwd, env), changes: [{ path: target }] },
	});
	return answer.decision === "allow";
}

const refusal = (what: string): string =>
	`${what} is refused: this is a read-only role. Investigate and report; write only your scratch folder, \`.octocode/agent/temp/\`, \`.octocode/agent/tmp/\`, a topic's \`.octocode/agent/<topic>/tmp/\` or a Markdown doc under \`.octocode/agent/\` (not its state, \`worktrees/\` or \`MEMORY.md\`). The file tool creates missing folders.`;

/** The sentence for a shell command Rust refuses a read-only role (`role.shell`: `kind`, the `subject` it names, and whether a `cd` joined by `;` may have left a write elsewhere). */
function shellRefusalText(
	answer: GateAnswer,
	event: { toolName: string },
	input: Record<string, unknown>,
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): string {
	const subject = answer.params?.subject ?? "";
	switch (answer.params?.kind) {
		case "powershell":
			return refusal("This PowerShell command (its effects cannot be parsed)");
		case "exec":
			return refusal(`\`${subject}\``);
		case "write": {
			const joined = answer.params?.unjoined === "true" ? joiningCd(command) : undefined;
			// Offer the rewrite only when the guard accepts it as written.
			const accepted =
				joined !== undefined &&
				joined !== command &&
				readOnlyRoleRefusal({ toolName: event.toolName, input: { ...input, command: joined } }, cwd, env) === undefined;
			const hint =
				joined === undefined
					? ""
					: " (a `cd` joined by `;` or a newline may have failed, leaving it here: join it with `&&`)";
			return refusal(`Changing ${subject} from the shell${hint}`) + (accepted ? ` Run exactly: ${joined}` : "");
		}
		case "opaque":
			return refusal(
				`\`${subject}\` (${subject === "octocode" ? "it starts a session of its own, without this role's limits; " : ""}an opaque command: it changes files or repository state without naming a path, so its effect cannot be checked; use the declared read tools, or give your coordinator the exact command and mark what it would settle as unverified)`,
			);
		case "git":
			return refusal(
				`\`${subject}\` (this role's git is status, log, diff, show, blame, grep, ls-files, ls-tree, rev-parse, rev-list, describe, shortlog, cat-file and show-ref, and branch, tag, remote, stash, worktree and notes when they only list; without \`-c\`, \`--git-dir\` or \`--work-tree\`)`,
			);
		case "after-cd":
			return refusal(
				"A write to a relative path after a `cd` the guard cannot follow (it follows only `cd /abs/dir` or `cd ./dir` joined by `&&`: not a bare name, `..`, a variable, `cd -`, `||` or a loop); write with absolute paths or use `cd /absolute/dir && …`",
			);
		case "swap":
			return refusal(`A command that may run a program it does not name: ${subject}`);
		case "uncertain":
			return refusal(
				`A shell command the guard cannot prove writes only places it can name${subject ? `: ${subject}` : ""}; spell the path or script out as a literal (a number of your own in \`sed -n '12p'\`, a plain path)`,
			);
		default:
			return refusal(
				`An awk call the guard cannot prove read-only (${subject}); drop that token from the program, or read with \`rg\` or \`jq\``,
			);
	}
}

/** The refusal for a call a read-only child must not make, or undefined when it may (or this is not a read-only child). */
export function readOnlyRoleRefusal(
	event: { toolName: string; input: unknown },
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (!readOnlyRole(env)) return undefined;
	const input = (typeof event.input === "object" && event.input !== null ? event.input : {}) as Record<string, unknown>;
	if (event.toolName === "memory" && memoryMutation(input)) return refusal("Saving shared memory");
	// The role lists items; it reports follow-ups and its coordinator files them.
	if (event.toolName === "backlogPlan" && input.op !== "list" && input.op !== "stat")
		return refusal("Filing or editing backlog items");
	if (event.toolName === "coordinate" && input.action !== "list" && input.action !== "changes")
		return refusal("Reserving or managing team state");
	if (event.toolName === "models" && input.check === true) return refusal("Running live provider checks");
	if (event.toolName === "notify") {
		for (const command of untilCommands(input)) {
			const reason = readOnlyRoleRefusal({ toolName: "bash", input: { command } }, cwd, env);
			if (reason) return reason;
		}
		return undefined;
	}
	if (browserMcpTool(event.toolName) !== undefined) {
		const { control, outside } = browserEscalations(event.toolName, input, cwd);
		const first =
			control[0] ?? (outside[0] === undefined ? undefined : `Uploading ${outside[0]} from outside the workspace`);
		return first === undefined ? undefined : refusal(first);
	}
	// The desktop server's calls leave the repository alone: the `desktop.control` ask the profile declares decides them.
	if (event.toolName.startsWith(`${mcpNamespace(DESKTOP_SERVER)}__`)) return undefined;
	if (isMcpToolName(event.toolName)) {
		const change = mcpCallChange(event.toolName);
		return change === undefined ? undefined : refusal(`${event.toolName} (${change})`);
	}
	const declared = toolEffect(event.toolName);
	if (declared?.kind === "write") {
		const changes = declared.changes?.(input);
		if (changes === undefined) return refusal("A change that names no readable path");
		// Rust resolves each path as the tool does (`resolveToolPath`, symlinks followed) and decides where the role may write.
		const answer = gateDecide({
			family: "role-file-write",
			tool: event.toolName,
			facts: { ...writableFacts(cwd, env), changes: changes.map((change) => ({ path: change.path })) },
		});
		return answer.decision === "allow" ? undefined : refusal(`Changing ${answer.params?.subject ?? ""}`);
	}
	// A tool that runs programs the guard cannot parse, or changes things no argument names, is refused here.
	if ((declared?.kind === "opaque" || declared?.kind === "exec") && !SHELL_TOOLS.has(event.toolName))
		return refusal(`${event.toolName} (a tool whose effect cannot be checked)`);
	if (!SHELL_TOOLS.has(event.toolName)) return undefined;
	const command = optionalString(input.command) ?? "";
	// Rust reads the command: where it writes against where the role may, what its options run, what no path names, which git
	// call it is, and whether every target can be placed. The sentence is rendered here from the answer.
	const answer = gateDecide({
		family: "role-shell",
		tool: event.toolName,
		input: { command, ...(input.type === "powershell" ? { type: "powershell" } : {}) },
		facts: {
			...writableFacts(cwd, env),
			root: workspaceRoot(cwd) ?? path.resolve(cwd),
			osTmp: os.tmpdir(),
			throwaway: [os.tmpdir(), "/tmp", "/var/tmp", "/dev"],
			// The shell parse reads the environment the command will run in: this process's.
			envNames: Object.keys(process.env),
			cdPath: Boolean(process.env.CDPATH),
		},
	});
	return answer.decision === "allow" ? undefined : shellRefusalText(answer, event, input, command, cwd, env);
}
