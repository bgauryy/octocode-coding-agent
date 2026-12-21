import { mcpRowFacts, mcpRowSummary, type McpServerStatus } from "../../../../mcp/src/api.ts";
import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { McpExposure } from "@octocodeai/octocode-contracts/mcp-server";
import type { InventoryItem } from "../../core/extensibility/inventory-types.ts";

/** Session status plus optional error text when an MCP runtime attaches one. */
export type McpServerStatusWithError = McpServerStatus & { error?: string };

export interface McpItemHealth {
	/** Server is enabled and failed or reported an error message. */
	failed: boolean;
	/** Server is enabled and requires sign-in (`needs-auth`). */
	needsAuth: boolean;
	/** Server is enabled and disconnected (lazy reconnect). */
	disconnected: boolean;
	/** Server is held back by `/security` (`not checked`). */
	withheld: boolean;
	/** Sanitized single-line error reason, if present. */
	error?: string;
}

export interface McpItemFootprint {
	toolCount: number;
	exposure?: McpExposure;
}

const MAX_ERROR_CHARS = 160;
const MCP_EXPOSURES = new Set<McpExposure>(["direct", "deferred", "onDemand", "hidden"]);

function sanitizeErrorReason(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const clean = sanitizeTerminalText(raw).replace(/\s+/g, " ").trim();
	if (!clean) return "";
	return clean.length > MAX_ERROR_CHARS ? `${clean.slice(0, MAX_ERROR_CHARS - 1)}…` : clean;
}

function splitDetail(detail: string): { base: string; suffix: string } {
	const idx = detail.indexOf(" — ");
	return idx === -1 ? { base: detail, suffix: "" } : { base: detail.slice(0, idx), suffix: detail.slice(idx + 3) };
}

/**
 * Parse health & error facts from an MCP `InventoryItem`.
 * Only enabled (`item.on`) servers report active health warnings/errors.
 */
export function mcpItemHealth(item: Pick<InventoryItem, "on" | "detail">): McpItemHealth {
	const { base, suffix } = splitDetail(item.detail);
	const tokens = base.split(" · ");
	const withheld = tokens.some((token) => token.startsWith("not checked"));
	if (!item.on) {
		return { failed: false, needsAuth: false, disconnected: false, withheld };
	}
	const errorMatch = /^(?:⚠\s*)?error:\s*(.+?)(?:\s+·\s+run \/mcp\b.*)?$/.exec(suffix);
	const error = errorMatch?.[1]?.trim() || undefined;
	const failed = tokens.includes("failed") || Boolean(error);
	const needsAuth = tokens.includes("needs sign-in") || tokens.includes("needs-auth");
	const disconnected = tokens.some((token) => token.startsWith("disconnected"));
	return { failed, needsAuth, disconnected, withheld, ...(error ? { error } : {}) };
}

/** Parse tool count and exposure mode (`direct`, `deferred`, `onDemand`, `hidden`) from an MCP `InventoryItem`. */
export function mcpItemFootprint(item: Pick<InventoryItem, "detail">): McpItemFootprint {
	const { base } = splitDetail(item.detail);
	const tokens = base.split(" · ");
	let toolCount = 0;
	let exposure: McpExposure | undefined;
	for (const token of tokens) {
		const countMatch = /^(\d+) tools?$/.exec(token);
		if (countMatch) toolCount = Number(countMatch[1]);
		else if (MCP_EXPOSURES.has(token as McpExposure)) exposure = token as McpExposure;
	}
	return { toolCount, ...(exposure ? { exposure } : {}) };
}

/**
 * One `mcp:<name>` row per MCP server in the session's registry snapshot, worded by the MCP owner's row formatter
 * (`/mcp list` and `/settings list mcp` use the same facts): `Core · connected · 14 tools · direct · every agent · built in`.
 * The MCP owner keeps its own `enabled` setting (in the server's `mcp.json` or a project override) and applies a switch at
 * once, so these rows carry no `toggles` key.
 * Enabled servers that failed, report an error, need sign-in, or are disconnected append an actionable ` — …` diagnostic suffix.
 */
export function mcpItems(servers: readonly McpServerStatusWithError[], home?: string): InventoryItem[] {
	return servers.map((server) => {
		const facts = mcpRowFacts(
			{
				name: server.name,
				enabled: server.enabled,
				state: server.state,
				toolCount: server.toolCount,
				exposure: server.exposure,
				...(server.defaultActive === undefined ? {} : { defaultActive: server.defaultActive }),
				...(server.scope ? { scope: server.scope } : {}),
				source: server.source,
			},
			(file) => homeTilde(file, home),
		);
		const error = facts.on ? sanitizeErrorReason(server.error) : "";
		let diagnostic = "";
		if (facts.on) {
			if (error) diagnostic = ` — ⚠ error: ${error} · run /mcp to inspect or restart`;
			else if (server.state === "failed") diagnostic = " — ⚠ failed · run /mcp to inspect or restart";
			else if (server.state === "needs-auth") diagnostic = ` — ⚠ sign-in required · run /mcp login ${server.name}`;
			else if (server.state === "disconnected") diagnostic = " — disconnected (lazy) · reconnects on use or run /mcp";
		}
		return {
			id: `mcp:${server.name}`,
			name: server.name,
			host: "mcp",
			kind: "mcp",
			depth: 0,
			label: server.name,
			on: facts.on,
			detail: `${facts.group} · ${mcpRowSummary(facts)} · ${facts.source}${diagnostic}`,
		};
	});
}
