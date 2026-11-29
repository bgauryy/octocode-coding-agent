import { describe, expect, it } from "vitest";
import { agentMcpAssignment } from "../src/api.ts";
import { parseDefaultMcpConfig } from "../src/presets/default-config.ts";
import data from "../src/default_mcp_config.json" with { type: "json" };
import { LEGACY_AGENTS, legacyConfig } from "./legacy-agents.ts";

// Standalone: imports nothing from coding-agent, only the MCP package's own api.
describe("agentMcpAssignment", () => {
	it("answers nothing from the shipped config: assignments are the harness document's", () => {
		expect(Object.keys(data)).toEqual(["servers"]);
		for (const agent of Object.keys(LEGACY_AGENTS)) expect(agentMcpAssignment(agent), agent).toBeUndefined();
	});

	it("still reads the legacy map of a config that carries one", () => {
		const config = parseDefaultMcpConfig(legacyConfig());
		for (const [agent, entry] of Object.entries(LEGACY_AGENTS)) {
			const got = agentMcpAssignment(agent, config);
			expect(got, agent).toBeDefined();
			if ("servers" in entry) expect(got?.servers).toEqual(entry.servers);
			else expect(got?.tools?.length).toBe(entry.tools.length);
		}
		expect(agentMcpAssignment("desktop", config)).toEqual({
			tools: ["mcp__desktop__*", "mcp__browser__*", "mcp__octocode__*"],
		});
		expect(agentMcpAssignment("lean", config)).toEqual({ servers: [] });
	});

	it("is undefined for an unlisted agent, including prototype names", () => {
		const config = parseDefaultMcpConfig(legacyConfig());
		expect(agentMcpAssignment("someone-else", config)).toBeUndefined();
		expect(agentMcpAssignment("toString", config)).toBeUndefined();
	});
});
