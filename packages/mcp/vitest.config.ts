import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import hostConfig from "../coding-agent/vitest.config.ts";

// The host suite turns the graph, browser and FreeLlama defaults off; the presets' own tests here exercise those defaults.
const {
	OCTOCODE_MCP_GRAPH: _graph,
	OCTOCODE_MCP_BROWSER: _browser,
	OCTOCODE_MCP_FREELLAMA: _freellama,
	...env
} = hostConfig.test?.env ?? {};

export default mergeConfig(
	{ ...hostConfig, test: { ...hostConfig.test, env, setupFiles: [] } },
	defineConfig({
		// Every MCP test drives the workspace, so the host ports are installed for all of them (see mcp-host.ts).
		test: {
			setupFiles: [
				fileURLToPath(new URL("../coding-agent/test/setup-env.ts", import.meta.url)),
				fileURLToPath(new URL("../coding-agent/test/mcp-host.ts", import.meta.url)),
			],
		},
	}),
);
