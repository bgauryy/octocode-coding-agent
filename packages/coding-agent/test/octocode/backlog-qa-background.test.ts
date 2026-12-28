import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaFinding } from "../../src/octocode/backlog/qa-owed.ts";
import type { QaRequest, QaReview, QaReviewer } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { oneWrite } from "../../src/octocode/backlog/tool-support.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { diffOf } from "../../src/octocode/subagents/qa-review.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

/** `done` in a live session: the completion is written at once and the review follows in the background. */
let tmp: string;
let repo: string;
let saved: string | undefined;
const git = (...args: string[]) =>
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const write = (name: string, text: string) => fs.writeFileSync(path.join(repo, name), text);

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-qa-background-")));
	repo = path.join(tmp, "repo");
	fs.mkdirSync(repo);
	git("init", "-q");
	write("a.ts", "original\n");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const verdict = (word: "Ready" | "Changes required", findings: string[] = []): QaReview => ({
	verdict: { verdict: word, summary: `${word}: reviewed`, findings },
	model: "m",
	cost: 0,
});
const READY = verdict("Ready");
const CHANGES = verdict("Changes required", ["a.ts:1 drops the error"]);
const DONE = { summary: "fixed it", verification: "passed: ran the repro", files: ["a.ts"] };

/** A reviewer whose answers the test gives, one pending review per request. */
function heldReviewer() {
	const pending: { request: QaRequest; answer: (review: QaReview) => void; signal?: AbortSignal }[] = [];
	const reviewer: QaReviewer = (request, _ctx, signal) =>
		new Promise((resolve) => void pending.push({ request, answer: resolve, signal }));
	return { reviewer, pending };
}

function session(reviewer: QaReviewer, options: { mode?: string; id?: string; ready?: boolean } = {}) {
	const findings: QaFinding[] = [];
	const fake = fakeHost();
	registerBacklog(fake.api, {
		commands: new Subcommands(),
		isSubagent: false,
		review: reviewer,
		findings: (finding) => void findings.push(finding),
		reviewerReady: () => options.ready ?? true,
	});
	const base = fakeCtx({ cwd: repo, idle: false, mode: options.mode });
	const id = options.id ?? "session-test";
	const ctx = { ...base, sessionManager: { ...base.sessionManager, getSessionId: () => id } };
	const call = async (params: Record<string, unknown>) =>
		(
			(await fake.tools
				.get(backlogToolName(params.op))
				.execute("id", { reason: "test", ...params }, undefined, undefined, ctx)) as {
				content: Array<{ text: string }>;
			}
		).content[0].text;
	const store = () => new BacklogStore(() => workspaceDb(repo).agent, workspaceDb(repo).workspace.id);
	const open = async (...priorities: string[]) => {
		for (const priority of priorities) {
			const added = await call({
				op: "add",
				items: [{ title: "Crash", type: "bug", goal: "No crash", why: "Lost work", state: "todo", priority }],
			});
			await call({ op: "claim", id: /B\d+/.exec(added)![0] });
		}
	};
	const qa = (ref: string) => store().get(ref)!.completions.at(-1)?.qa;
	const notes = (ref: string) =>
		store()
			.notes(store().get(ref)!, -1)
			.map((note) => note.text)
			.join("\n");
	const shutdown = () => fake.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	return { call, store, open, qa, notes, findings, shutdown };
}

const refs = () => git("for-each-ref", "refs/octocode");

describe("done in a live session", () => {
	it("completes a p1 item while its review is still running", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1");
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(text).toMatch(/QA owed: .*in the background/);
		expect(t.store().get("B1")!.state).toBe("done");
		expect(t.qa("B1")).toBe("owed");
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
	});

	it.each([
		["a p0 item", "p0", "tui"],
		["a print run", "p1", "print"],
		["a json run", "p1", "json"],
	])("waits for the verdict of %s", async (_name, priority, mode) => {
		const t = session(async () => CHANGES, { mode });
		await t.open(priority);
		const text = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(text).toMatch(/QA Changes required[^]*a\.ts:1 drops the error/);
		expect(t.qa("B1")).toBeUndefined();
		expect(t.findings).toEqual([]);
	});

	it("records findings on the item and tells the session once", async () => {
		const t = session(async () => CHANGES);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(t.findings).toHaveLength(1));
		expect(t.findings[0]).toMatchObject({ ref: "B1", verdict: "Changes required" });
		expect(t.findings[0].note).toContain("a.ts:1 drops the error");
		expect(t.qa("B1")).toBeUndefined();
		expect(t.notes("B1")).toContain("a.ts:1 drops the error");
		expect(t.store().get("B1")).toMatchObject({ state: "done", review: { verdict: "Changes required" } });
	});

	it("records Ready without a message and drops the trees it compared", async () => {
		const t = session(async () => READY);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(t.qa("B1")).toBeUndefined());
		await vi.waitFor(() => expect(refs()).toBe(""));
		expect(t.notes("B1")).toContain("QA Ready");
		expect(t.findings).toEqual([]);
	});

	it("keeps the verdict when only a note was added meanwhile", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		await t.call({ op: "note", id: "B1", note: "announced" });
		held.pending[0].answer(READY);
		await vi.waitFor(() => expect(t.qa("B1")).toBeUndefined());
	});

	it("still tells the session of findings when the item was reopened meanwhile, and leaves the item alone", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		t.store().update("B1", { state: "todo", note: "more to do" }, { id: "user", kind: "human" });
		held.pending[0].answer(CHANGES);
		await vi.waitFor(() => expect(t.findings).toHaveLength(1));
		expect(t.store().get("B1")!.state).toBe("todo");
		expect(t.notes("B1")).not.toContain("drops the error");
	});

	it("reviews the files as they were at done, whatever is edited or committed after", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1");
		write("a.ts", "the fix\n");
		await t.call({ op: "done", id: "B1", completion: DONE });
		write("a.ts", "later work\n");
		git("commit", "-qam", "later");
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		const { request } = held.pending[0];
		for (const baseline of [request.baseline, undefined]) {
			const { diff } = await diffOf(repo, request.files, baseline, request.reported);
			expect(diff).toContain("+the fix");
			expect(diff).not.toContain("later work");
		}
	});

	it("runs at most three reviews at once", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1", "p1", "p1", "p1");
		await t.call({ op: "done", items: [1, 2, 3, 4].map((n) => ({ id: `B${n}`, completion: DONE })) });
		await vi.waitFor(() => expect(held.pending).toHaveLength(3));
		held.pending[0].answer(READY);
		await vi.waitFor(() => expect(held.pending).toHaveLength(4));
	});
});

describe("a background review that gives no verdict", () => {
	it("stays owed when the session ends, and the next session's reviewer runs it on the same trees", async () => {
		const held = heldReviewer();
		const first = session(held.reviewer, { id: "session-first" });
		await first.open("p1");
		write("a.ts", "the fix\n");
		await first.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		await first.shutdown();
		expect(held.pending[0].signal?.aborted).toBe(true);
		expect(first.qa("B1")).toBe("owed");
		expect(first.store().get("B1")!.review?.startedAt).toBeUndefined();

		write("a.ts", "later work\n");
		const requests: QaRequest[] = [];
		const second = session(
			async (request) => {
				requests.push(request);
				return request.ref === "B1" ? CHANGES : READY;
			},
			{ id: "session-second" },
		);
		await second.open("p1");
		await second.call({ op: "done", id: "B2", completion: DONE });
		await vi.waitFor(() => expect(second.findings).toHaveLength(1));
		expect(second.findings[0].ref).toBe("B1");
		expect(second.qa("B1")).toBeUndefined();
		const rerun = requests.find((request) => request.ref === "B1")!;
		const { diff } = await diffOf(repo, rerun.files, rerun.baseline, rerun.reported);
		expect(diff).toContain("+the fix");
		expect(diff).not.toContain("later work");
		await vi.waitFor(() => expect(refs()).toBe(""));
	});

	it("lands a verdict that arrives as the session ends, and leaves no marker", async () => {
		const held = heldReviewer();
		const t = session(held.reviewer);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		// Blocks the verdict's write, so the session ends in the middle of it.
		let release!: () => void;
		const blocked = oneWrite(() => new Promise<void>((resolve) => (release = resolve)));
		held.pending[0].answer(CHANGES);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const ended = t.shutdown();
		release();
		await Promise.all([blocked, ended]);
		expect(t.qa("B1")).toBeUndefined();
		expect(t.store().get("B1")!.review?.startedAt).toBeUndefined();
	});

	it.each([
		["cannot start", async (): Promise<QaReview> => ({ unavailable: "down" })],
		[
			"fails unexpectedly",
			async (): Promise<QaReview> => {
				throw new Error("boom");
			},
		],
	])("stays owed and is free to rerun when the reviewer %s", async (_name, reviewer) => {
		const t = session(reviewer);
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => {
			expect(t.store().get("B1")!.review?.round).toBe(1);
			expect(t.store().get("B1")!.review?.startedAt).toBeUndefined();
		});
		expect(t.qa("B1")).toBe("owed");
		expect(t.findings).toEqual([]);
	});

	it("is recorded as skipped, not owed, when no reviewer is configured", async () => {
		const t = session(async () => ({ skipped: "no small model" }));
		await t.open("p1");
		await t.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(t.qa("B1")).toBe("skipped"));
		expect(t.findings).toEqual([]);
	});

	it("is not promised when no reviewer can start: the reply says none ran", async () => {
		const t = session(async () => ({ skipped: "no small model" }), { ready: false });
		await t.open("p1");
		const reply = await t.call({ op: "done", id: "B1", completion: DONE });
		expect(reply).toContain("no small model");
		expect(reply).not.toContain("in the background");
		expect(t.qa("B1")).toBe("skipped");
	});

	it("is not started a second time by another session while it runs", async () => {
		const held = heldReviewer();
		const first = session(held.reviewer, { id: "session-first" });
		await first.open("p1");
		await first.call({ op: "done", id: "B1", completion: DONE });
		await vi.waitFor(() => expect(held.pending).toHaveLength(1));
		const reviewed: string[] = [];
		const second = session(
			async (request) => {
				reviewed.push(request.ref);
				return READY;
			},
			{ id: "session-second", mode: "print" },
		);
		await second.open("p1");
		await second.call({ op: "done", id: "B2", completion: DONE });
		expect(reviewed).toEqual(["B2"]);
	});
});
