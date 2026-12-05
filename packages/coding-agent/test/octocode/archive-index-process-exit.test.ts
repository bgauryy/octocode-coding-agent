import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { tmp } from "./helpers.ts";

it("keeps archive requests alive and lets an idle archive worker exit with its process", () => {
	const resolver = fileURLToPath(new URL("../../scripts/source-resolver.ts", import.meta.url));
	const fixture = fileURLToPath(new URL("./fixtures/archive-index-process-exit.ts", import.meta.url));
	const child = spawnSync(process.execPath, ["--import", resolver, fixture], {
		encoding: "utf8",
		env: { ...process.env, OCTOCODE_HOME: tmp() },
		timeout: 10_000,
	});
	expect(child.error, child.stderr).toBeUndefined();
	expect(child.status, child.stderr).toBe(0);
	expect(child.stdout).toContain("indexed twice");
});
