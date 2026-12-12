import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";
import { verifyTaskCallbacks } from "./task-callback-cases.ts";

it("executes ordered task prompt queues, persists receipts, gates completion and recovers handoffs", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-callbacks-"));
	try {
		await verifyTaskCallbacks(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
