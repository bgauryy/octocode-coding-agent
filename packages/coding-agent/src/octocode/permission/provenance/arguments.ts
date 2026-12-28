import { browserMcpUrls } from "@octocodeai/octocode-common/browser-mcp";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { resolveToolPath } from "../../shared/home.ts";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isWithin } from "@octocodeai/octocode-common/paths";
import { toolEffect } from "../tool-effects.ts";
import { runsLater } from "../file-access.ts";
import { SHELL_TOOLS } from "../shell.ts";
import { loadsAsInstructions, writesInstructions } from "./instruction-files.ts";
import { leaves, str } from "./leaves.ts";
import { isNetworkCommand } from "./network.ts";

/** The sink name of text sent to another agent outside this process (`/agents external` prompts, `sendMessage` to another Octocode process): no tool call carries it. */
export const EXTERNAL_SEND = "external send";

/**
 * Files that run when invoked: scripts by extension, anything under a `bin/` or `scripts/` folder, files make, just and
 * direnv run, and CI workflows. Untrusted text written there is an action waiting to happen, so it stays a sink; any
 * other workspace file just stores it.
 */
const EXECUTABLE =
	/\.(?:sh|bash|zsh|fish|ksh|ps1|psm1|bat|cmd|command)$|(?:^|\/)(?:bin|scripts)\/|(?:^|\/)(?:makefile|gnumakefile|justfile|\.envrc)$|(?:^|\/)\.github\/workflows\//i;

/**
 * Arguments that act: shell commands, file paths, the content of files that run or configure later sessions (or lie
 * outside the workspace), MCP calls, memory notes, a subagent's task. Content written into an ordinary workspace file is data.
 */
export function consequential(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	workspaceRoot: (cwd: string) => string | undefined,
): string[] {
	if (SHELL_TOOLS.has(toolName)) return [str(input.command) ?? ""];
	if (toolName === EXTERNAL_SEND) return leaves(input);
	// A task is an instruction to an agent with tools of its own.
	if (toolName === "agent") return leaves(input);
	const declared = toolEffect(toolName);
	if (declared?.kind === "write") {
		// A change whose targets the tool cannot name is all consequential, as is a whole patch.
		const changes = declared.changes?.(input);
		if (changes === undefined) return leaves(input);
		return changes.flatMap((change) =>
			storesData(change.path, cwd, workspaceRoot) ? [change.path] : leaves(change.detail ?? change.path),
		);
	}
	if (toolName === "memory") return input.op === "set" ? leaves(input) : [];
	if (isMcpToolName(toolName)) return leaves(input);
	return [];
}

/** The reasons a provenance hit gives a call: outside text reached it, and it writes, or could write, that into an instruction file. */
export const hitReasons = (
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
): Array<"provenance" | "instruction.write"> => [
	"provenance",
	...(writesInstructions(toolName, input, cwd) ? (["instruction.write"] as const) : []),
];

/** What the prompt says of an `instruction.write`. */
export const INSTRUCTION_WRITE_WHY =
	"it writes that text into a file later sessions load as instructions (AGENTS.md, CLAUDE.md, SYSTEM.md), or could";

/**
 * `target` is an ordinary workspace file: inside the repository, not run or loaded by later sessions (`runsLater`,
 * `loadsAsInstructions`), not executable.
 */
function storesData(target: string, cwd: string, workspaceRoot: (cwd: string) => string | undefined): boolean {
	const workspace = workspaceRoot(cwd);
	if (workspace === undefined) return false;
	const root = canonicalPath(workspace);
	const file = canonicalPath(resolveToolPath(cwd, target));
	return (
		isWithin(file, root) &&
		!runsLater(file, root) &&
		!loadsAsInstructions(file) &&
		!EXECUTABLE.test(file.slice(root.length))
	);
}

/** Arguments that leave the machine: the web URL or search query, a browser navigation, a network command. */
export function egress(toolName: string, input: Record<string, unknown>): string[] {
	const url = str(input.url);
	if (toolName === EXTERNAL_SEND) return [str(input.text) ?? ""];
	if (toolName === "web") return [url, str(input.query)].filter((value): value is string => value !== undefined);
	const opened = browserMcpUrls(toolName, input);
	if (opened.length > 0) return opened;
	const command = SHELL_TOOLS.has(toolName) ? str(input.command) : undefined;
	return command && isNetworkCommand(command) ? [command] : [];
}
