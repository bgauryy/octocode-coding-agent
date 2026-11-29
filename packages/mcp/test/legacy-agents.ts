import data from "../src/default_mcp_config.json" with { type: "json" };

/** The per-agent map the default MCP config carried before assignments moved to the harness document: still read, never written. */
export const LEGACY_AGENTS = {
	main: { servers: ["octocode", "freellama", "browser"] },
	general: { servers: ["octocode"] },
	researcher: { servers: ["octocode"] },
	reviewer: { servers: ["octocode"] },
	implementer: { servers: ["octocode"] },
	lean: { servers: [] },
	browser: { tools: ["mcp__browser__open", "mcp__browser__run", "octocode"] },
	desktop: { tools: ["desktop", "browser", "octocode"] },
} as Record<string, Record<string, string[]>>;

/** A config as an older install carries it: the servers plus the legacy map. */
export const legacyConfig = (): {
	servers: Record<string, unknown>;
	agents: Record<string, Record<string, string[]>>;
} => ({
	servers: structuredClone(data.servers) as never,
	agents: structuredClone(LEGACY_AGENTS),
});
