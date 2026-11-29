import { agentMcpAssignment, MCP_DEFER_ROLES, type McpDeferRole } from "../../../../mcp/src/api.ts";
import { activeHarness } from "../shared/active-harness.ts";

/**
 * What a subagent started without a role gets where a role's fields would decide (`profiles.ts`): the resolved harness
 * document's `general` section and `agents.general.mcp.servers`. A role's own field replaces each, an absent one included.
 */

/** The skills its `skill` tool lists (a role's `skills.list`); the rest stay loadable by name. */
export const generalCatalog = (): readonly string[] => activeHarness().general.catalog;

/**
 * The MCP tool roles it defers (a role's `mcp.defer`). A roleless child does mixed work, so without this every such
 * child would declare its coordinator's promoted read-only and judge tools in full on every request; deferred, they stay
 * callable and load through the `mcp` tool.
 */
export const generalMcpDefer = (): readonly McpDeferRole[] =>
	activeHarness().general.mcpDefer.map((role) => {
		const known = MCP_DEFER_ROLES.find((candidate) => candidate === role);
		if (!known) throw new Error(`harness document: general.mcpDefer names unknown role "${role}"`);
		return known;
	});

/**
 * The servers a roleless child runs: `agents.general.mcp.servers`; an MCP config that still carries an `agents` map (the
 * legacy form, read only) answers when the document assigns none.
 */
export const generalServers = (): readonly string[] | undefined =>
	activeHarness().agents.general?.mcp?.servers ?? agentMcpAssignment("general")?.servers;

/** The skills a child's `skill` tool lists: its role's `catalog:` (absent: every bundled skill), else the general defaults. */
export const childCatalog = (profile: { catalog?: readonly string[] } | undefined): readonly string[] | undefined =>
	profile ? profile.catalog : generalCatalog();

/** The MCP tool roles a child defers: its role's `mcpDefer:`, else the general defaults. */
export const childMcpDefer = (
	profile: { mcpDefer?: readonly McpDeferRole[] } | undefined,
): readonly McpDeferRole[] | undefined => (profile ? profile.mcpDefer : generalMcpDefer());
