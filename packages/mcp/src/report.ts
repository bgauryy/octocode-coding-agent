/** Plain-text status of the servers: the startup report and `/mcp list` outside the TUI. */

import type { McpContext } from "./host/types.ts";
import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import {
	mcpEntryRowInput,
	mcpRowFacts,
	mcpRowOrigin,
	mcpRowSummary,
	mcpServerState,
	mcpServerToolCount,
} from "./row.ts";
import { describeState, inServerOrder, type McpServer } from "./server.ts";
import type { McpFeatureState } from "./state.ts";

/**
 * One message for everything that needs the user after startup, or only for `only`, servers
 * that connected later.
 */
export function reportProblems(state: McpFeatureState, ctx: McpContext, only?: readonly McpServer[]): void {
	if (!ctx.hasUI) return;
	const problems: Array<{ id: string; title: string; detail: string[] }> = [];
	if (!only)
		for (const error of state.configErrors) {
			const [title = "", ...detail] = error.split("\n").filter((line) => line.trim());
			problems.push({ id: `mcp:config:${title.slice(0, 80)}`, title: `config: ${title}`, detail });
		}
	for (const server of only ?? state.servers) {
		const connectionState = server.connection?.state;
		if (connectionState !== "needs-auth" && connectionState !== "failed") {
			ctx.ui.resolveWarning?.(`mcp:${server.entry.name}`);
			continue;
		}
		const [title = "", ...detail] = `${server.entry.name}: ${describeState(server)}`
			.split("\n")
			.filter((l) => l.trim());
		problems.push({ id: `mcp:${server.entry.name}`, title, detail });
	}
	// One registry entry per problem, so a late failure updates the startup summary instead of adding a block.
	for (const { id, title, detail } of problems)
		ctx.ui.notify(`MCP: ${endSentence([title, ...detail].join(" "))} Run /mcp to fix.`, "warning", {
			id,
			source: "mcp",
			severity: "error",
			title,
			detail,
			fix: { command: "/mcp" },
		});
}

/** The text ended as a sentence: a period is added only when it does not already end in . ! or ?. */
const endSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export function formatStatus(state: McpFeatureState): string {
	const { servers, configErrors, overridden } = state;
	if (servers.length === 0 && configErrors.length === 0 && overridden.length === 0) {
		return `No MCP servers configured. Add them to ${state.configLocations().globalWrite} or ${state.configLocations().projectWrite}.`;
	}
	const lines = inServerOrder(servers).map((server) => {
		const { name } = server.entry;
		const connection = server.connection;
		const facts = mcpRowFacts(
			mcpEntryRowInput(server.entry, { state: mcpServerState(server), toolCount: mcpServerToolCount(server) }),
			(file) => homeTilde(file),
		);
		// A held-back server's state already says to approve it in /security.
		const next = connection?.state === "needs-auth" ? ` — run /mcp login ${name}` : "";
		// The full error follows on its own lines.
		const error =
			connection?.error && connection.state !== "connected"
				? `\n    ${connection.error.split("\n").join("\n    ")}`
				: "";
		// A held-back server is off until approved, whatever its switch: its state says so, and no "enabled" beside it.
		const on = facts.on && !server.entry.withheld;
		return `${name}: ${on ? "enabled · " : ""}${mcpRowSummary(facts)} · ${mcpRowOrigin(facts)}${next}${error}`;
	});
	for (const error of configErrors) lines.push(`config error: ${error}`);
	for (const line of overridden) lines.push(`overridden: ${line}`);
	return lines.join("\n");
}
