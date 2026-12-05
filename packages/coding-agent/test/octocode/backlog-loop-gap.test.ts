import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaRequest, QaReview } from "../../src/octocode/backlog/qa-gate.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-loop-gap-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const READY = { goal: "Result can be checked", why: "Users need it" };
const REVIEW_MS = 400;
const MAX_GAP_MS = 200;

/** The longest gap between ticks of a 10 ms timer while `work` runs: how long the work held the event loop. */
async function longestLoopGap(work: () => Promise<unknown>): Promise<number> {
	let last = performance.now();
	let worst = 0;
	const probe = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
	}, 10);
	try {
		await work();
	} finally {
		clearInterval(probe);
	}
	return worst;
}

describe("backlog writes and the QA review do not hold the event loop", () => {
	it("keeps a note and a done with a reviewing child under the loop-gap limit", async () => {
		const fake = fakeHost({ backlog: { qa: "all" } });
		registerBacklog(fake.api, {
			commands: new Subcommands(),
			isSubagent: false,
			review: async (_request: QaRequest): Promise<QaReview> => {
				await new Promise((resolve) => setTimeout(resolve, REVIEW_MS));
				return { skipped: "scripted reviewer" };
			},
		});
		const cwd = path.join(tmp, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const ctx = fakeCtx({ cwd, idle: false });
		const call = async (params: Record<string, unknown>) =>
			fake.tools
				.get(backlogToolName(params.op))
				.execute("id", { reason: "test", ...params }, undefined, undefined, ctx);

		await call({ op: "add", items: [{ title: "Work", ...READY, state: "todo", priority: "p1", type: "feature" }] });
		await call({ op: "claim", id: "B1" });

		const noteGap = await longestLoopGap(() => call({ op: "note", id: "B1", note: "progress" }));
		expect(noteGap).toBeLessThan(MAX_GAP_MS);

		const started = performance.now();
		const doneGap = await longestLoopGap(() =>
			call({
				op: "done",
				id: "B1",
				completion: { summary: "did it", verification: "passed: ran the check", files: ["src/a.ts"] },
			}),
		);
		expect(performance.now() - started).toBeGreaterThanOrEqual(REVIEW_MS - 50);
		expect(doneGap).toBeLessThan(MAX_GAP_MS);
	});
});
