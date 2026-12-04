import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import type { ToolCallEvent, ToolInfo } from "../../core/features/index.ts";
import { currentToolRoles, createMcpToolName, type McpServerStatus } from "../../../../mcp/src/api.ts";
import { untilCommand } from "../shared/until-command.ts";

/**
 * Deliberately closed: shell interpreters, delegation and arbitrary MCP annotations are not read guarantees. Rust decides
 * which tool runs (`octocode-core-policy` `gate_question`; the lists are `permission/gate-lists.json`): the research and
 * question tools, a memory, archive or backlog read, a foreground read-only shell command (a native `bash`, or a `notify`
 * that waits on a command), and an MCP tool a server entry declares read-only (`roles`, which count from a project entry only
 * in a trusted project) while that server is enabled and connected. This collects the facts and renders the sentence for a
 * refusal. A server's arguments are the server's: plan mode does not read them.
 */
export function planningRefusal(
	event: Pick<ToolCallEvent, "toolName" | "input">,
	definition?: ToolInfo,
	servers: readonly McpServerStatus[] = [],
): string | undefined {
	const native = definition?.sourceInfo.owner === "native";
	const mcpFeature = definition?.sourceInfo.owner === "builtin" && definition.sourceInfo.path === "builtin:mcp";
	const answer = gateDecide({
		family: "plan-tool",
		tool: event.toolName,
		input: event.input,
		facts: {
			native,
			mcpFeature,
			mcpRead:
				mcpFeature &&
				currentToolRoles().readOnly.has(event.toolName) &&
				servers.some(
					(server) =>
						server.enabled &&
						server.state === "connected" &&
						event.toolName.startsWith(createMcpToolName(server.name, "")),
				),
			// The reading of a shell command depends on the environment it runs in.
			envNames: Object.keys(process.env),
			cdPath: Boolean(process.env.CDPATH),
		},
	});
	if (answer.decision === "allow") return undefined;
	// notify changes only this session's own notifications; its command must be one plan mode would run as bash.
	if (native && event.toolName === "notify" && untilCommand(event.input) !== undefined)
		return "Plan mode blocks this command: only read-only shell commands may be checked. Use path.unlocked, or a notify request without a command.";
	if (native && event.toolName === "bash")
		return "Plan mode blocks this bash command: only read-only shell commands (ls, cat, rg, git log, git diff...) run in the foreground, with no redirects, installs, builds, test runners, interpreters or background jobs. Use native research tools for the rest; only the user can leave with /plan --off or approve the displayed revision.";
	return `Plan mode blocks ${event.toolName}. Use native research tools and questions; only the user can leave with /plan --off or approve the displayed revision.`;
}
