import { describe, expect, it } from "vitest";
import { agentMcpAssignment } from "../src/api.ts";
import data from "../src/default_mcp_config.json" with { type: "json" };

// Standalone: imports nothing from coding-agent, only the MCP package's own api.
describe("agentMcpAssignment", () => {
	it("returns the file's assignment for main, general and every bundled profile", () => {
		for (const [agent, entry] of Object.entries(data.agents)) {
			const got = agentMcpAssignment(agent);
			expect(got, agent).toBeDefined();
			if ("servers" in entry) expect(got?.servers).toEqual(entry.servers);
			else expect(got?.tools?.length).toBe(entry.tools.length);
		}
		expect(agentMcpAssignment("main")).toEqual({ servers: ["octocode", "freellama", "browser"] });
		expect(agentMcpAssignment("general")).toEqual({ servers: ["octocode"] });
		expect(agentMcpAssignment("desktop")).toEqual({
			tools: ["mcp__desktop__*", "mcp__browser__*", "mcp__octocode__*"],
		});
		expect(agentMcpAssignment("lean")).toEqual({ servers: [] });
	});

	it("is undefined for an unlisted agent, including prototype names", () => {
		expect(agentMcpAssignment("someone-else")).toBeUndefined();
		expect(agentMcpAssignment("toString")).toBeUndefined();
	});
});
