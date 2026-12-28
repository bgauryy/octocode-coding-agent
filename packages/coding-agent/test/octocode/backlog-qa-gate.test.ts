import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeSharedAgentDb, events } from "../../../db/src/api.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import {
	qaRequired,
	type QaMode,
	type QaRequest,
	type QaReview,
	type QaReviewer,
	type QaVerdictWord,
} from "../../src/octocode/backlog/qa-gate.ts";
import { isUnderReview } from "../../src/octocode/backlog/review-marker.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-qa-gate-")));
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
const DONE = { summary: "did it", verification: "passed: ran the check", files: ["src/a.ts"] };

const verdict = (word: QaVerdictWord, findings: string[] = []): QaReview => ({
	verdict: { verdict: word, summary: `${word}: reviewed`, findings },
	model: "anthropic/claude-haiku",
	cost: 0.0123,
});

/** A registered backlog tool whose QA reviewer is a scripted port: the model and the child are external boundaries. */
function setup(options: { qa?: QaMode; reviewer?: QaReviewer | undefined } = {}) {
	const requests: QaRequest[] = [];
	let reply: QaReview = verdict("Ready");
	const queue: QaReview[] = [];
	const review: QaReviewer = async (request) => {
		requests.push(request);
		return queue.shift() ?? reply;
	};
	const fake = fakeHost(options.qa ? { backlog: { qa: options.qa } } : {});
	const reviewer = "reviewer" in options ? options.reviewer : review;
	registerBacklog(fake.api, {
		commands: new Subcommands(),
		isSubagent: false,
		...(reviewer ? { review: reviewer } : {}),
	});
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd, idle: false });
	const call = async (params: Record<string, unknown>) =>
		(
			(await fake.tools
				.get(backlogToolName(params.op))
				.execute("id", { reason: "test", ...params }, undefined, undefined, ctx)) as {
				content: Array<{ text: string }>;
			}
		).content[0].text;
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	const open = async (item: Record<string, unknown> = {}) => {
		await call({
			op: "add",
			items: [{ title: "Work", ...READY, state: "todo", priority: "p1", type: "feature", ...item }],
		});
		await call({ op: "claim", id: "B1" });
	};
	/** A person reopens the finished item and the holder claims it again. */
	const reopen = async (note: string) => {
		store().update("B1", { state: "todo", note }, { id: "user", kind: "human" });
		await call({ op: "claim", id: "B1" });
	};
	return {
		call,
		store,
		open,
		reopen,
		requests,
		answer: (next: QaReview) => (reply = next),
		queue: (...next: QaReview[]) => queue.push(...next),
	};
}

const notes = (store: BacklogStore) =>
	store
		.notes(store.get("B1")!, -1)
		.map((note) => note.text)
		.join("\n");

describe("which items the QA gate covers", () => {
	const item = (type: string, priority: number) => ({ type, priority }) as never;
	it.each([
		["important", "feature", 0, true],
		["important", "bug", 1, true],
		["important", "bug", 2, false],
		["important", "feature", 3, false],
		["important", "research", 0, false],
		["important", "epic", 0, false],
		["all", "feature", 3, true],
		["all", "research", 2, true],
		["all", "epic", 0, false],
		["off", "bug", 0, false],
	] as const)("%s: %s p%i -> %s", (mode, type, priority, expected) => {
		expect(qaRequired(item(type, priority), mode)).toBe(expected);
	});
});

describe("done on an important item", () => {
	it("is reviewed first: the reviewer gets the goal, summary, verification and files; a pass completes it with the verdict recorded", async () => {
		const t = setup();
		await t.open();
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.requests).toHaveLength(1);
		expect(t.requests[0]).toMatchObject({
			ref: "B1",
			goal: READY.goal,
			summary: DONE.summary,
			verification: "passed: ran the check (status: passed)",
			files: DONE.files,
		});
		expect(t.store().get("B1")?.state).toBe("done");
		expect(notes(t.store())).toMatch(/QA Ready \(anthropic\/claude-haiku, \$0\.0123\)/);
		expect(text).toMatch(/QA Ready/);
	});

	it("completes on Changes required: the findings are recorded with the completion and shown in the reply as open", async () => {
		const t = setup();
		await t.open();
		t.answer(verdict("Changes required", ["src/a.ts:4 drops the error"]));
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		const item = t.store().get("B1")!;
		expect(item.state).toBe("done");
		expect(item.completions).toHaveLength(1);
		expect(notes(t.store())).toMatch(/QA Changes required.*src\/a\.ts:4 drops the error.*findings open/s);
		expect(text).toMatch(/QA Changes required.*src\/a\.ts:4 drops the error.*findings open/s);
		expect(text).not.toMatch(/was not completed/);
	});

	it("completes on Verification incomplete with its findings recorded as open", async () => {
		const t = setup();
		await t.open();
		t.answer(verdict("Verification incomplete", ["no test exercises the failure path"]));
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.store().get("B1")?.state).toBe("done");
		expect(notes(t.store())).toMatch(/QA Verification incomplete.*no test exercises the failure path/s);
		expect(text).toMatch(/QA Verification incomplete.*no test exercises the failure path.*findings open/s);
	});

	it("reviews a reopened item anew: its second done is reviewed and may pass", async () => {
		const t = setup();
		await t.open();
		t.answer(verdict("Changes required", ["bug"]));
		await t.call({ op: "done", id: "B1", completion: DONE });
		await t.reopen("fixing the finding");
		t.answer(verdict("Ready"));
		await t.call({ op: "done", id: "B1", completion: { ...DONE, summary: "fixed it" } });
		expect(t.requests).toHaveLength(2);
		expect(t.store().get("B1")?.state).toBe("done");
	});

	it("is refused by the store's own checks before a review is paid for: a stale version, an open step", async () => {
		const t = setup();
		await t.open();
		const stale = t.store().get("B1")!.version;
		await t.call({ op: "note", id: "B1", note: "progress" });
		// Contract change: a note moved the version, nothing the done depends on: it refuses only when a goal or state moved.
		await t.call({ op: "edit", items: [{ id: "B1", goal: "A different criterion" }] });
		await expect(t.call({ op: "done", id: "B1", completion: DONE, version: stale })).rejects.toThrow(
			/changed elsewhere/,
		);
		t.store().tasks.add({ item: "B1", goal: "a step" }, { id: "user", kind: "human" });
		await expect(t.call({ op: "done", id: "B1", completion: DONE })).rejects.toThrow(/open tasks/);
		expect(t.requests).toHaveLength(0);
		const item = t.store().get("B1")!;
		expect(item.state).toBe("ongoing");
		expect(item.completions).toHaveLength(0);
	});

	it("completes with a skipped note when QA is not configured (no priced small model)", async () => {
		const t = setup();
		await t.open();
		t.answer({ skipped: "no priced small model is connected" });
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.store().get("B1")?.state).toBe("done");
		expect(notes(t.store())).toMatch(/QA skipped: UNVERIFIED.*no priced small model is connected/);
	});

	it("completes with the review owed, a pinned note, receipt qa owed and a qa.unavailable event when no reviewer could start", async () => {
		const t = setup({ qa: "all" });
		await t.open();
		t.answer({ unavailable: "the reviewer could not start: spawn ENOENT" });
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		const item = t.store().get("B1")!;
		expect(item.state).toBe("done");
		expect(item.completions[0]?.qa).toBe("owed");
		expect(notes(t.store())).toMatch(/QA owed: .*spawn ENOENT.*it reruns when a reviewer can start/);
		expect(text).toMatch(/QA owed: .*spawn ENOENT/);
		const { agent, workspace } = workspaceDb(path.join(tmp, "repo"));
		const logged = events.read(agent.db, { workspaceId: workspace.id, after: 0, topic: "qa.unavailable" });
		expect(logged.map((row) => JSON.parse(row.payload))).toEqual([
			{ item: "B1", cause: "the reviewer could not start: spawn ENOENT" },
		]);
	});

	describe("an owed review", () => {
		const owe = async (t: ReturnType<typeof setup>) => {
			await t.open();
			t.answer({ unavailable: "the reviewer could not start: down" });
			await t.call({ op: "done", id: "B1", completion: DONE });
			await t.call({ op: "add", items: [{ title: "Next", ...READY, state: "todo", priority: "p1", type: "feature" }] });
			await t.call({ op: "claim", id: "B2" });
		};
		const noteText = (t: ReturnType<typeof setup>) =>
			t
				.store()
				.notes(t.store().get("B1")!, -1)
				.map((note) => note.text)
				.join("\n");

		it("does not rerun while the reviewer is still unavailable", async () => {
			const t = setup({ qa: "all" });
			await owe(t);
			await t.call({ op: "done", id: "B2", completion: DONE });
			expect(t.requests.map((request) => request.ref)).toEqual(["B1", "B2"]);
			expect(t.store().get("B1")?.completions.at(-1)?.qa).toBe("owed");
			expect(t.store().get("B2")?.completions.at(-1)?.qa).toBe("owed");
		});

		it("reruns at the next successful reviewer start, and a Ready verdict clears the debt", async () => {
			const t = setup({ qa: "all" });
			await owe(t);
			t.answer(verdict("Ready"));
			const text = await t.call({ op: "done", id: "B2", completion: DONE });
			expect(t.requests.map((request) => request.ref)).toEqual(["B1", "B2", "B1"]);
			const one = t.store().get("B1")!;
			expect(one.state).toBe("done");
			expect(one.completions.at(-1)?.qa).toBeUndefined();
			expect(text).toMatch(/B1: owed QA review ran, Ready/);
			expect(noteText(t)).toMatch(/Owed review, now run\. QA Ready/);
		});

		it("keeps the item done when the rerun finds changes required: the debt is settled and the findings stay open in the note", async () => {
			const t = setup({ qa: "all" });
			await owe(t);
			t.queue(verdict("Ready"), verdict("Changes required", ["src/a.ts:1 wrong"]));
			const text = await t.call({ op: "done", id: "B2", completion: DONE });
			const one = t.store().get("B1")!;
			expect(one.state).toBe("done");
			expect(one.completions.at(-1)?.qa).toBeUndefined();
			expect(noteText(t)).toMatch(/Owed review, now run\. QA Changes required[^]*src\/a\.ts:1 wrong[^]*findings open/);
			expect(text).toMatch(/B1: owed QA review ran, Changes required: the findings are open in its note/);
			expect(t.store().get("B2")?.state).toBe("done");
		});
	});

	it("reviews a p2 item whose summary says the goal is unmet", async () => {
		const t = setup();
		await t.open({ priority: "p2" });
		t.answer(verdict("Changes required", ["goal not met"]));
		const text = await t.call({
			op: "done",
			id: "B1",
			completion: { ...DONE, summary: "goal not met: ps still spawns twice" },
		});
		expect(t.requests).toHaveLength(1);
		expect(text).toMatch(/QA Changes required.*goal not met/s);
		expect(t.store().get("B1")?.state).toBe("done");
	});

	it("completes as before when the session has no reviewer at all (a child session)", async () => {
		const t = setup({ reviewer: undefined });
		await t.open();
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.store().get("B1")?.state).toBe("done");
		expect(notes(t.store())).not.toMatch(/QA/);
	});
});

describe("done on items the gate does not cover", () => {
	it.each([
		["a p2 feature", { priority: "p2" }],
		["a p3 bug", { priority: "p3", type: "bug" }],
		["a p0 research item", { priority: "p0", type: "research" }],
	])("completes %s at once, with no review", async (_name, item) => {
		const t = setup();
		await t.open(item);
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.requests).toHaveLength(0);
		expect(t.store().get("B1")?.state).toBe("done");
	});

	it("never reviews a close", async () => {
		const t = setup();
		await t.open();
		await t.call({ op: "close", id: "B1", close: { kind: "obsolete", text: "gone" } });
		expect(t.requests).toHaveLength(0);
	});
});

describe("the backlog.qa setting", () => {
	it("off: an important item completes without a review", async () => {
		const t = setup({ qa: "off" });
		await t.open();
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.requests).toHaveLength(0);
		expect(t.store().get("B1")?.state).toBe("done");
	});

	it("all: a small item is reviewed too", async () => {
		const t = setup({ qa: "all" });
		await t.open({ priority: "p3" });
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.requests).toHaveLength(1);
		expect(t.store().get("B1")?.state).toBe("done");
	});

	it("important is the default", async () => {
		const t = setup();
		await t.open({ priority: "p3" });
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(t.requests).toHaveLength(0);
	});
});

describe("the review marker", () => {
	it("marks the item under review while the reviewer runs, then clears it and keeps the verdict", async () => {
		const seen: unknown[] = [];
		const t: ReturnType<typeof setup> = setup({
			reviewer: async () => {
				const item = t.store().get("B1")!;
				seen.push({ state: item.state, review: item.review, under: isUnderReview(item, Date.now()) });
				return verdict("Ready");
			},
		});
		await t.open();
		await t.call({ op: "done", id: "B1", completion: DONE });
		expect(seen).toEqual([{ state: "ongoing", review: { startedAt: expect.any(Number), round: 1 }, under: true }]);
		expect(t.store().get("B1")!.review).toEqual({ round: 1, verdict: "Ready" });
	});

	it("never withholds a review: every done of a reopened item is reviewed and completes whatever the verdict", async () => {
		const t = setup();
		await t.open();
		t.answer(verdict("Changes required", ["still wrong"]));
		for (let round = 1; round <= 4; round++) {
			const reply = await t.call({ op: "done", id: "B1", completion: { ...DONE, summary: `try ${round}` } });
			expect(reply).toMatch(/QA Changes required[^]*still wrong/);
			expect(t.store().get("B1")!.state).toBe("done");
			await t.reopen("again");
		}
		expect(t.requests).toHaveLength(4);
	});
});

describe("QA triggers on risk, and the reply says why none ran", () => {
	it("takes a verification that names the check it ran as stated: no review, no refusal", async () => {
		const t = setup();
		await t.open({ priority: "p3" });
		const text = await t.call({ op: "done", id: "B1", completion: { ...DONE, verification: "Ran yarn test" } });
		expect(t.requests).toHaveLength(0);
		expect(t.store().get("B1")!.state).toBe("done");
		expect(text).toMatch(/^QA: not required \(p3 feature, check stated\)$/m);
	});

	it.each([
		["a p2 feature with a passing check", {}, { priority: "p2" }, "QA: not required (p2 feature, check passed)"],
		["any item with QA off", { qa: "off" as const }, {}, "QA: off (backlog.qa)"],
		["a session without a reviewer", { reviewer: undefined }, {}, "QA: no reviewer in this session"],
	])("names the reason for %s", async (_name, options, item, line) => {
		const t = setup(options);
		await t.open(item);
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(text.split("\n")).toContain(line);
		expect(text).not.toContain("QA: not run");
	});
});

describe("a quick item", () => {
	it("is done from todo in one call, without a claim", async () => {
		const t = setup();
		await t.call({
			op: "add",
			items: [{ title: "Fix typo", ...READY, state: "todo", priority: "p3", size: "quick" }],
		});
		expect(t.store().get("B1")!.size).toBe("quick");
		const text = await t.call({ op: "done", id: "B1", completion: { ...DONE, files: ["docs/a.md"] } });
		expect(t.store().get("B1")!.state).toBe("done");
		expect(text).toMatch(/^QA: not required \(quick, no code changed\)$/m);
	});

	it("skips QA when only docs changed, whatever the priority; code follows the priority rule of any item", async () => {
		const t = setup();
		await t.call({
			op: "add",
			items: [
				{ title: "Docs", ...READY, state: "todo", priority: "p0", type: "bug", size: "quick" },
				{ title: "Small code", ...READY, state: "todo", priority: "p3", type: "feature", size: "quick" },
				{ title: "Urgent code", ...READY, state: "todo", priority: "p1", type: "feature", size: "quick" },
			],
		});
		await t.call({ op: "done", id: "B1", completion: { ...DONE, files: ["docs/a.md"] } });
		expect(t.requests).toHaveLength(0);
		for (const id of ["B2", "B3"]) await t.call({ op: "done", id, completion: { ...DONE, files: ["src/a.ts"] } });
		expect(t.requests.map((request) => request.ref)).toEqual(["B3"]);
	});

	it("still gets QA when the summary admits a gap", async () => {
		const t = setup();
		await t.call({ op: "add", items: [{ title: "Docs", ...READY, state: "todo", size: "quick" }] });
		t.answer(verdict("Changes required", ["goal not met"]));
		await t.call({ op: "done", id: "B1", completion: { ...DONE, summary: "goal not met yet", files: ["a.md"] } });
		expect(t.requests).toHaveLength(1);
		expect(t.store().get("B1")?.state).toBe("done");
	});
});
