import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaReview } from "../../src/octocode/backlog/qa-gate.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-loop-lag-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const ready: QaReview = { verdict: { verdict: "Ready", summary: "fine", findings: [] }, model: "m", cost: 0 };

describe("the main loop during a backlog claim, note and done with QA", () => {
	it("is never blocked for 200 ms in a checkout with 900 changed files", async () => {
		const cwd = path.join(tmp, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
		git("init", "-q");
		git("config", "user.email", "t@t");
		git("config", "user.name", "t");
		fs.mkdirSync(path.join(cwd, "src"));
		for (let n = 0; n < 900; n++) fs.writeFileSync(path.join(cwd, "src", `f${n}.ts`), `export const v${n} = ${n};\n`);
		git("add", "-A");
		git("commit", "-qm", "base");
		for (let n = 0; n < 900; n++) fs.appendFileSync(path.join(cwd, "src", `f${n}.ts`), "// changed\n");

		const fake = fakeHost({ backlog: { qa: "all" } });
		registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false, review: async () => ready });
		const ctx = fakeCtx({ cwd, idle: false });
		const call = async (params: Record<string, unknown>) =>
			(
				(await fake.tools
					.get(backlogToolName(params.op))
					.execute("id", { reason: "test", ...params }, undefined, () => undefined, ctx)) as {
					content: Array<{ text: string }>;
				}
			).content[0].text;

		const cycle = async (n: number) => {
			await call({
				op: "add",
				items: [
					{ title: `Work ${n}`, goal: "Result can be checked", why: "Users need it", state: "todo", priority: "p1" },
				],
			});
			await call({ op: "claim", id: `B${n}` });
			await call({ op: "note", id: `B${n}`, note: "progress" });
			return call({
				op: "done",
				id: `B${n}`,
				completion: { summary: "did", verification: "passed: ran the check", files: ["src/f1.ts"] },
			});
		};
		// The first cycle loads the lazily imported modules, which is a one-off cost and not a block in a running session.
		expect(await cycle(1)).toContain("QA Ready");
		let worst = 0;
		let last = performance.now();
		const tick = setInterval(() => {
			const now = performance.now();
			worst = Math.max(worst, now - last - 5);
			last = now;
		}, 5);
		const text = await cycle(2);
		clearInterval(tick);
		expect(text).toContain("QA Ready");
		expect(worst).toBeLessThan(200);
	}, 60_000);
});
