import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let savedDb: string | undefined;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-backlog-audit-")));
	savedDb = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});

afterEach(() => {
	closeSharedAgentDb();
	if (savedDb === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function setup() {
	const fake = fakeHost();
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false });
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd });
	const call = async (params: Record<string, unknown>) => {
		const name = backlogToolName(params.op);
		const tool = fake.tools.get(name);
		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "t",
			name,
			arguments: { ...params, reason: "test" },
		});
		const result = (await tool.execute("id", args, undefined, undefined, ctx)) as { content: Array<{ text: string }> };
		return result.content[0].text;
	};
	await call({
		op: "add",
		items: [{ goal: "Result can be checked", why: "Users need it", title: "first", state: "todo" }],
	});
	return { call, store: () => openBacklog(ctx, { isSubagent: false }).store };
}

describe("a stale version refusal explains the change", () => {
	it("lists the QA note and the goal edit after the caller's version, and the version to retry with", async () => {
		const { call, store } = await setup();
		const stale = store().get("B1")!.version;
		await call({ op: "note", id: "B1", note: "QA Changes required: src/a.ts:4 drops the error\nmore detail" });
		await call({ op: "edit", items: [{ id: "B1", goal: "The new criterion holds" }] });
		// Contract change: a note on a stale version is appended with a Warning carrying the same audit list.
		const error = await call({ op: "note", id: "B1", note: "late", version: stale });
		expect(error).toContain("Warning: B1 moved");
		expect(error).toContain(`Since version ${stale}`);
		expect(error).toContain("QA Changes required: src/a.ts:4 drops the error");
		expect(error).not.toContain("more detail");
		expect(error).toMatch(/goal Result can be checked → The new criterion holds/);
		// Contract change: an edit of a field no one else moved applies; goal and steps edits after a goal change still refuse.
		const planned = await call({ op: "edit", items: [{ id: "B1", priority: "p1", version: stale }] });
		expect(planned).toContain("Warning:");
		const conflict = await call({ op: "edit", items: [{ id: "B1", goal: "Conflict", version: stale }] }).catch(
			(e: Error) => e.message,
		);
		expect(conflict).toContain(`Since version ${stale}`);
		expect(conflict).toContain("Retry with version");
		const steps = await call({ op: "edit", items: [{ id: "B1", steps: ["Check it"], version: stale }] }).catch(
			(e: Error) => e.message,
		);
		expect(steps).toContain(`Since version ${stale}`);
		expect(steps).toContain("Retry with version");
		expect(store().tasks.list({ item: "B1" })).toHaveLength(0);
	});

	it("caps the list at the latest eight entries", async () => {
		const { call, store } = await setup();
		const stale = store().get("B1")!.version;
		for (let i = 0; i < 10; i++) await call({ op: "note", id: "B1", note: `n${i}` });
		// Contract change: the stale note applies; its Warning lists the same capped audit.
		const error = await call({ op: "note", id: "B1", note: "late", version: stale });
		expect(error).toContain("Warning:");
		expect(error.split("\n").filter((line) => line.startsWith("- ")).length).toBeLessThanOrEqual(8);
		expect(error).toContain("n9");
	});
});
