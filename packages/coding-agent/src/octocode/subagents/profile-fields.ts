import { type AgentMcp, MCP_DEFER_ROLES, type McpDeferRole } from "../../../../mcp/src/api.ts";
import { mcpNamespace } from "@octocodeai/octocode-common/mcp-names";
import type { AgentEntry } from "../shared/harness-document.ts";
import { HOOK_MODES, type HookMode } from "../shared/hook-mode.ts";
import { toolList } from "./profile-tools.ts";

/** `hooks:` front matter: `true` is `all` and `false` is `off`; any other value fails the profile. */
export function hookModeOf(value: unknown): HookMode | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value ? "all" : "off";
	const mode = HOOK_MODES.find((each) => each === value);
	if (mode) return mode;
	throw new Error(`hooks must be false, off, decisions, true or all, not ${JSON.stringify(value)}`);
}

/** `mcpDefer:` front matter: a role name or a list of them (`none` or empty: nothing deferred); an unknown role fails the profile. */
export function deferRoleNames(value: unknown): McpDeferRole[] | undefined {
	if (value === undefined || value === null) return undefined;
	const names = typeof value === "string" ? toolList(value) : value;
	if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
		throw new Error(`mcpDefer must be a role name or a list of them, not ${JSON.stringify(value)}`);
	const roles = names.map((name) => name.trim()).filter((name) => name && name !== "none");
	const unknown = roles.filter((name) => !MCP_DEFER_ROLES.some((role) => role === name));
	if (unknown.length > 0)
		throw new Error(`mcpDefer names unknown role ${unknown.join(", ")} (use ${MCP_DEFER_ROLES.join(", ")} or none)`);
	return roles.length > 0 ? MCP_DEFER_ROLES.filter((role) => roles.includes(role)) : undefined;
}

/** `skills:` and `catalog:` front matter: a comma-separated string or a YAML list of skill names. */
export function skillNames(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return toolList(value);
	if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
		return value.map((entry) => entry.trim()).filter(Boolean);
	throw new Error("skills must be a comma-separated string or a list of skill names");
}

/** What a bundled agent's document entry sets, in the front matter's own terms; each key replaces the file's. */
export interface EntryFields {
	frontmatter: Record<string, unknown>;
	/** Its MCP servers or tool entries, in `assignedMcp`'s form. */
	assigned?: AgentMcp;
}

/** A tool name or pattern as is; a bare server name as every tool of that server. */
const mcpToolEntry = (entry: string): string => (entry.startsWith("mcp__") ? entry : `${mcpNamespace(entry)}__*`);

/** The profile fields an agent entry of the resolved harness document sets; throws for an entry that contradicts itself. */
export function entryFields(id: string, entry: AgentEntry): EntryFields {
	const fail = (problem: string) => new Error(`harness document agents.${id}: ${problem}`);
	const { tools, excludeTools, model, thinking, skills, mcp } = entry;
	if (thinking !== undefined && model === undefined) throw fail("thinking needs a model");
	if (thinking !== undefined && model!.includes(":")) throw fail(`model "${model}" already names its thinking level`);
	if (mcp?.servers !== undefined && mcp.tools !== undefined) throw fail("mcp gives either servers or tools");
	const frontmatter: Record<string, unknown> = {
		...(tools ? { tools: tools.join(",") } : {}),
		...(excludeTools ? { excludeTools: excludeTools.join(",") } : {}),
		...(model ? { model: thinking ? `${model}:${thinking}` : model } : {}),
		...(skills?.list ? { catalog: skills.list } : {}),
		...(skills?.preload ? { skills: skills.preload } : {}),
		...(mcp?.defer ? { mcpDefer: mcp.defer } : {}),
	};
	const assigned: AgentMcp | undefined = mcp?.tools
		? { tools: mcp.tools.map(mcpToolEntry) }
		: mcp?.servers
			? { servers: mcp.servers }
			: undefined;
	return { frontmatter, ...(assigned ? { assigned } : {}) };
}
