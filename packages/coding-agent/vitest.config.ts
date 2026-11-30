import os from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../../vitest.base.ts";

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			// Skill assets are standalone templates with their own package.json (their dependencies install where they are copied); `dist/` is build output.
			exclude: ["test/octocode/**", "**/node_modules/**", "dist/**", "src/octocode/native/skills/*/assets/**"],
			environment: "node",
			setupFiles: ["test/setup-env.ts"],
			// Absolute: the common and mcp configs inherit this config from their own roots.
			globalSetup: [fileURLToPath(new URL("test/home-guard.global.ts", import.meta.url))],
			testTimeout: 30000,
			// Like the e2e suite: a third of the cores, 2 to 4 workers, so a full run leaves the host usable.
			maxWorkers: Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 3))),
			// Tests run offline by default; opt in with allowNetwork() from test/test-network-env.ts. No default MCP server
			// starts either (as in `test/octocode/setup-env.ts`): a server that connects or fails mid-test republishes the
			// tool roles, so a session holds only the servers its test configures.
			env: {
				OCTOCODE_OFFLINE: "1",
				OCTOCODE_MCP: "0",
				OCTOCODE_MCP_DESKTOP: "0",
				OCTOCODE_MCP_BROWSER: "0",
				OCTOCODE_MCP_FREELLAMA: "0",
				OCTOCODE_MODELS_DEV: "0",
			},
			unstubEnvs: true,
			reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
			silent: "passed-only",
			server: {
				deps: {
					external: [/@silvia-odwyer\/photon-node/],
				},
			},
		},
	}),
);
