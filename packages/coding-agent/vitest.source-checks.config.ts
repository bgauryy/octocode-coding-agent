import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import octocode from "./vitest.octocode.config.ts";

// Only these source and fixture checks run during a build. The full suite keeps its
// normal process cleanup and MCP preflight, including when it runs these files.
export default defineConfig({
	...octocode,
	test: {
		...octocode.test,
		include: [
			"test/octocode/architecture.test.ts",
			"test/octocode/permission-gate-lists.test.ts",
			"test/octocode/permission-decision-corpus.test.ts",
		],
		globalSetup: [
			fileURLToPath(new URL("../../vitest.run-lock.global.ts", import.meta.url)),
			"test/source-checks.global.ts",
			"test/home-guard.global.ts",
		],
	},
});
