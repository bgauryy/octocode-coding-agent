import { describe, expect, it } from "vitest";
import { MCP_BROWSER_ENV, MCP_DESKTOP_ENV, MCP_GRAPH_ENV } from "@octocodeai/octocode-common/env";
import { BROWSER_BIN, DESKTOP_BIN } from "@octocodeai/octocode-common/mcp-names";
import data from "../src/default_mcp_config.json" with { type: "json" };
import { defaultServerNames, parseDefaultMcpConfig } from "../src/presets/default-config.ts";
import { builtinPresets } from "../src/presets/index.ts";

describe("default_mcp_config.json", () => {
	it("registers every server it lists, in its order, and nothing else", () => {
		expect(builtinPresets({}).map(({ name }) => name)).toEqual(Object.keys(data.servers));
		expect(defaultServerNames()).toEqual(["octocode", "graph", "freellama", "browser", "desktop"]);
	});

	it("refuses an `agents` map and any other key: assignments are the harness document's", () => {
		expect(() => parseDefaultMcpConfig({ servers: {}, agents: { main: { servers: [] } } })).toThrow(
			/unknown key `agents`/,
		);
		expect(() => parseDefaultMcpConfig({})).toThrow(/`servers` object/);
		expect(parseDefaultMcpConfig({ servers: {} })).toEqual({ servers: {} });
		expect(Object.keys(data)).toEqual(["servers"]);
	});

	it("assigns the main agent every server but the desktop, which it delegates", () => {
		const defaultActive = builtinPresets({}).map(({ name, config }) => [name, config?.defaultActive]);
		expect(defaultActive).toEqual([
			["octocode", undefined],
			["graph", undefined],
			["freellama", undefined],
			["browser", undefined],
			["desktop", false],
		]);
	});

	it("keeps the launch names and flags the rest of Octocode uses for the browser and desktop", () => {
		expect(data.servers.browser).toMatchObject({ command: BROWSER_BIN, enabledEnv: MCP_BROWSER_ENV });
		expect(data.servers.desktop).toMatchObject({ command: DESKTOP_BIN, enabledEnv: MCP_DESKTOP_ENV });
		expect(data.servers.graph).toMatchObject({
			command: "octocode-graph",
			args: ["mcp"],
			enabledEnv: MCP_GRAPH_ENV,
			install: { npm: "@octocodeai/octocode-graph", version: "1.0.0", bin: "octocode-graph", hostDependency: true },
		});
	});
});
