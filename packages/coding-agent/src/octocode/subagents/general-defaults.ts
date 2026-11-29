import { MCP_DEFER_ROLES, type McpDeferRole } from "../../../../mcp/src/api.ts";
import { builtinHarness } from "../shared/harness-document.ts";

/**
 * What a subagent started without a role gets where a role's front matter would decide (`profiles.ts`); read from the
 * built-in harness document (`native/harness.json`). A role's own field replaces each, an absent one included.
 */

/** The skills its `skill` tool lists (a role's `catalog:`); the rest stay loadable by name. */
export const GENERAL_CATALOG: readonly string[] = builtinHarness().general.catalog;

/**
 * The MCP tool roles it defers (a role's `mcpDefer:`). A roleless child does mixed work, so without this every such
 * child would declare its coordinator's promoted read-only and judge tools in full on every request; deferred, they stay
 * callable and load through the `mcp` tool.
 */
export const GENERAL_MCP_DEFER: readonly McpDeferRole[] = builtinHarness().general.mcpDefer.map((role) => {
	const known = MCP_DEFER_ROLES.find((candidate) => candidate === role);
	if (!known) throw new Error(`native/harness.json: general.mcpDefer names unknown role "${role}"`);
	return known;
});

/** The skills a child's `skill` tool lists: its role's `catalog:` (absent: every bundled skill), else the general defaults. */
export const childCatalog = (profile: { catalog?: readonly string[] } | undefined): readonly string[] | undefined =>
	profile ? profile.catalog : GENERAL_CATALOG;

/** The MCP tool roles a child defers: its role's `mcpDefer:`, else the general defaults. */
export const childMcpDefer = (
	profile: { mcpDefer?: readonly McpDeferRole[] } | undefined,
): readonly McpDeferRole[] | undefined => (profile ? profile.mcpDefer : GENERAL_MCP_DEFER);
