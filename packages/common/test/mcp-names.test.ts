import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isPluginMcpServerName, mcpNamespace, parseMcpToolName } from "../src/mcp-names.ts";
import { projectMcpConfigPath } from "../src/mcp-paths.ts";

it("namespaces server tools, keeping plugin separators", () => {
	expect(mcpNamespace("my-server")).toBe("mcp__my_server");
	expect(isPluginMcpServerName("plugin:tools:db")).toBe(true);
	expect(isPluginMcpServerName("plugin:tools")).toBe(false);
	expect(mcpNamespace("plugin:tools:db")).toBe("mcp__plugin_tools_db");
});

it("names the writable project MCP file under the given config directory", () => {
	expect(projectMcpConfigPath("/p", ".cfg")).toBe(join("/p", ".cfg", "mcp.json"));
});

it("parses MCP tool names by the shared fixture table, tool names may hold `__`", () => {
	const cases: { name: string; server: string | null; tool: string | null }[] = JSON.parse(
		readFileSync(join(import.meta.dirname, "fixtures", "mcp-tool-names.json"), "utf8"),
	);
	for (const { name, server, tool } of cases) {
		expect(parseMcpToolName(name), name).toEqual(server === null ? undefined : { server, tool });
	}
});
