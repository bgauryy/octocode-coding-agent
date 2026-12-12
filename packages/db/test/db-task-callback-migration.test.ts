import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";
import { verifyTaskCallbackMigration } from "./task-callback-migration-cases.ts";

it("adds task callback data to an existing database without losing rows or audits", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-task-upgrade-"));
	try {
		verifyTaskCallbackMigration(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
