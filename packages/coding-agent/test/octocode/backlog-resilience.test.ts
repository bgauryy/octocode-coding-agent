import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import { citeReceipt } from "../../src/octocode/backlog/receipt-citation.ts";
import { itemHint } from "../../src/octocode/subagents/item-hint.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { JOB_TYPE } from "../../src/octocode/shared/messages.ts";
import { beginVerification, finishVerification } from "../../src/octocode/files/bash/verification.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let savedDb: string | undefined;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-backlog-resilience-")));
	savedDb = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});

afterEach(() => {
	closeSharedAgentDb();
	if (savedDb === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function setup(count = 1) {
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
	const fail = (params: Record<string, unknown>) =>
		call(params).then(
			() => "",
			(e: Error) => e.message,
		);
	for (let i = 1; i <= count; i++)
		await call({
			op: "add",
			items: [{ goal: "Result can be checked", why: "Users need it", title: `item ${i}`, state: "todo" }],
		});
	const store = () => openBacklog(ctx, { isSubagent: false }).store;
	const actorId = () => openBacklog(ctx, { isSubagent: false }).actor;
	return { call, fail, store, ctx, actorId };
}

const DONE = { summary: "did it", verification: "passed: ran the check", files: ["src/a.ts"] };

describe("steps show their version and tolerate a wrong one", () => {
	it("prints the version on get and on a step reply, and applies a step given its item's higher version", async () => {
		const t = await setup();
		const task = t.store().tasks.add({ item: "B1", goal: "Do it" }, t.actorId());
		expect(await t.call({ op: "get", id: "B1" })).toContain("- T1 [todo] Do it · v1");
		await t.call({ op: "note", id: "B1", note: "bump" });
		const reply = await t.call({ op: "step", id: task.ref, note: "Passed: x", version: t.store().get("B1")!.version });
		expect(reply).toContain("Warning: T1 was at v1");
		expect(reply).toContain("T1 → done");
		expect(reply).toMatch(/ · v2/);
	});

	it("takes an item id: its only open step, else a list, else a pointer to note and done", async () => {
		const t = await setup(3);
		const actor = t.actorId();
		t.store().tasks.add({ item: "B1", goal: "Only" }, actor);
		t.store().tasks.add({ item: "B2", goal: "One" }, actor);
		t.store().tasks.add({ item: "B2", goal: "Two" }, actor);
		const one = await t.call({ op: "step", id: "B1", note: "Passed: ok" });
		expect(one).toContain("Warning: B1 is an item id; stepped its only open task T1");
		const many = await t.fail({ op: "step", id: "B2", note: "ok" });
		expect(many).toContain("Open steps on B2: T2 [todo] v1, T3 [todo] v1");
		const none = await t.fail({ op: "step", id: "B3", note: "ok" });
		expect(none).toContain('no open steps (use op "note"');
		expect(await t.fail({ op: "step", id: "B99", note: "ok" })).toContain("step needs a task id, e.g. T12.");
	});

	it("repeats a step start and a finished step without writing", async () => {
		const t = await setup();
		t.store().tasks.add({ item: "B1", goal: "Do it" }, t.actorId());
		await t.call({ op: "step", id: "T1", stage: "start" });
		const started = t.store().tasks.get("T1")!.version;
		expect(await t.call({ op: "step", id: "T1", stage: "start" })).toContain("Warning: T1 is already ongoing");
		expect(t.store().tasks.get("T1")!.version).toBe(started);
		await t.call({ op: "step", id: "T1", note: "Passed: ok" });
		const done = t.store().tasks.get("T1")!;
		expect(await t.call({ op: "step", id: "T1", note: "Passed: ok", version: 1 })).toContain("is already done");
		expect(t.store().tasks.get("T1")!.version).toBe(done.version);
	});
});

describe("a stale version applies when nothing it depends on moved", () => {
	it("warns on note, claim, done and edit, and refuses a changed goal or an impossible version", async () => {
		const t = await setup(4);
		// note
		const v = t.store().get("B1")!.version;
		await t.call({ op: "note", id: "B1", note: "one" });
		expect(await t.call({ op: "note", id: "B1", note: "two", version: v })).toContain("Warning: B1 moved");
		// claim and done on an unclaimed todo item
		await t.call({ op: "note", id: "B2", note: "one" });
		expect(await t.call({ op: "claim", id: "B2", version: 1 })).toContain("Warning: B2 moved v1");
		const doneV = t.store().get("B3")!.version;
		await t.call({ op: "note", id: "B3", note: "one" });
		const doneReply = await t.call({ op: "done", id: "B3", completion: DONE, version: doneV });
		expect(doneReply).toContain("Warning: B3 moved");
		expect(t.store().get("B3")!.state).toBe("done");
		// edit: disjoint applies, same field refuses
		const e = t.store().get("B4")!.version;
		await t.call({ op: "edit", items: [{ id: "B4", goal: "Changed goal" }] });
		expect(await t.call({ op: "edit", items: [{ id: "B4", priority: "p1", version: e }] })).toContain(
			"Warning: B4 moved",
		);
		expect(await t.fail({ op: "edit", items: [{ id: "B4", goal: "Again", version: e }] })).toContain(
			"Retry with version",
		);
		expect(await t.fail({ op: "claim", id: "B4", version: 9 })).toMatch(/version/);
		expect(await t.fail({ op: "claim", id: "B4", version: e })).toContain("Retry with version");
	});

	it("refuses a stale claim when >= 100 audit rows hide an earlier goal change", async () => {
		const t = await setup();
		await t.call({ op: "edit", items: [{ id: "B1", goal: "Hidden goal change" }] });
		for (let i = 0; i < 101; i++) {
			await t.call({ op: "edit", items: [{ id: "B1", priority: i % 2 === 0 ? "p1" : "p2" }] });
		}
		expect(await t.fail({ op: "claim", id: "B1", version: 1 })).toContain("B1 changed elsewhere");
	});

	it("repeats a claim and a close of the same kind without a write, while preserving subagent ownership checks", async () => {
		const t = await setup(2);
		await t.call({ op: "claim", id: "B1" });
		const v = t.store().get("B1")!.version;
		expect(await t.call({ op: "claim", id: "B1" })).toContain("Warning: B1 is already ongoing for you");
		expect(t.store().get("B1")!.version).toBe(v);
		await t.call({ op: "close", id: "B2", close: { kind: "obsolete", text: "gone" } });
		const c = t.store().get("B2")!.version;
		expect(await t.call({ op: "close", id: "B2", close: { kind: "obsolete", text: "gone" } })).toContain(
			"Warning: B2 is already closed (obsolete)",
		);
		expect(t.store().get("B2")!.version).toBe(c);
		expect(await t.fail({ op: "close", id: "B2", close: { kind: "wont_do", text: "no" } })).not.toBe("");

		// A subagent handed B1 still may not repeat-claim an unassigned item or repeat-close B2.
		const childHost = fakeHost();
		const parentId = t.actorId().id;
		registerBacklog(childHost.api, {
			commands: new Subcommands(),
			isSubagent: true,
			actor: { id: parentId, owners: new Set([parentId]), item: "B1" },
		} as never);
		const childTool = childHost.tools.get("backlog");
		const childFail = (params: Record<string, unknown>) =>
			Promise.resolve()
				.then(() =>
					childTool.execute(
						"id",
						validateToolArguments(childTool, {
							type: "toolCall",
							id: "c",
							name: "backlog",
							arguments: { ...params, reason: "test" },
						}),
						undefined,
						undefined,
						t.ctx,
					),
				)
				.then(
					() => "",
					(err: Error) => err.message,
				);
		expect(await childFail({ op: "close", id: "B2", close: { kind: "obsolete", text: "gone" } })).not.toBe("");
	});
});

describe("helpful normalizations", () => {
	it("maps top-level verify on done, and touchingPaths to paths", async () => {
		const t = await setup(2);
		const reply = await t.call({
			op: "done",
			id: "B1",
			completion: { summary: "did it", files: ["src/a.ts"] },
			verify: "passed: ran the check",
		});
		expect(reply).toContain("Warning: mapped top-level verify to completion.verification.");
		await t.call({ op: "edit", items: [{ id: "B2", touchingPaths: ["src/b.ts"] }] });
		expect(t.store().get("B2")!.paths).toEqual(["src/b.ts"]);
	});

	it("hints at an agent name where an item id was expected", async () => {
		const t = await setup();
		expect(await t.fail({ op: "get", id: "humble-tuna" })).toContain(
			"No backlog item humble-tuna (looks like an agent name",
		);
		expect(await t.fail({ op: "get", id: "B77" })).toBe("No backlog item B77.");
	});

	it("resolves a bash job id to the receipt of a verify: true run", () => {
		const receipt = finishVerification(beginVerification("yarn test", "/repo", "s1", Date.now()), {
			code: 0,
			signal: null,
			seconds: 1,
		});
		const entries = [
			{ type: "custom_message", customType: JOB_TYPE, details: { id: "bash-7", verification: receipt } },
			{ type: "custom_message", customType: JOB_TYPE, details: { id: "bash-8" } },
		];
		const cited = citeReceipt(
			{ receipt: "bash-7", verification: { status: "passed", summary: "yarn test" } } as never,
			entries,
		);
		expect((cited.completion as { receipt: string }).receipt).not.toBe("bash-7");
		expect(cited.notes[0]).toContain("Warning: resolved job id bash-7 to receipt");
		const unverified = citeReceipt(
			{ receipt: "bash-8", verification: { status: "passed", summary: "x" } } as never,
			entries,
		);
		expect((unverified.completion as { receipt: string }).receipt).toBe("bash-8");
	});

	it("refuses done when a bash job id ran without verify: true", async () => {
		const t = await setup();
		expect(
			await t.fail({
				op: "done",
				id: "B1",
				completion: { ...DONE, receipt: "bash-8" },
			}),
		).toMatch(/bash-8|receipt|verify/i);
	});
});

describe("itemHint", () => {
	it("warns when the task names open items beside the one handed over", async () => {
		const t = await setup(3);
		await t.call({ op: "close", id: "B3", close: { kind: "obsolete", text: "gone" } });
		const hint = itemHint(t.ctx, { item: "B1", task: "Work on B1, also B2 and B3" });
		expect(hint).toContain("Warning: task also names open item B2,");
		expect(hint).not.toContain("B3");
		expect(itemHint(t.ctx, { item: "B1", task: "Only B1" })).toBe("");
	});
});
