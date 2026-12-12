import { it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyTeamRouting, verifyTeamMessaging } from "./team-routing-cases.ts";

it("routes orchestrator, lead and worker messages on their communication edges", verifyTeamRouting);

it("enforces the hierarchy on public team sends while retaining received reply routes", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-team-hierarchy-"));
	try {
		await verifyTeamMessaging(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
