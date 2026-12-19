import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeIdleWorkspaceFiles, closeSharedAgentDb } from "../../../db/src/api.ts";
import { parseDbOps } from "../../src/octocode/memory/db-pass/ops.ts";
import { parseMemoryOps } from "../../src/octocode/memory/file/consolidate.ts";
import { parseDefects } from "../../src/octocode/memory/file/defects.ts";
import { replyObject } from "../../src/octocode/memory/file/passes.ts";
import { pendingReviews } from "../../src/octocode/memory/db-pass/review-queue.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { sharedAgentDb, sharedWorkspaceFile } from "../../src/storage/database.ts";
import { decodeCondition, parseUntil } from "../../src/octocode/timer/conditions/index.ts";
import { wakeGateOf } from "../../src/octocode/wake/gate.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

describe("local DB flow resilience", () => {
	it("parseMemoryOps accepts an array and strips null optional fields", () => {
		const ops = parseMemoryOps([
			{
				op: "add",
				section: "Gotchas",
				text: "Use store.whenReady on async DB writes",
				reason: null,
			},
			{
				op: "noop",
				reason: null,
			},
		]);
		expect(ops).toHaveLength(1);
		expect(ops[0]).toEqual({
			op: "add",
			section: "Gotchas",
			text: "Use store.whenReady on async DB writes",
		});
	});

	it("replyObject accepts uppercase JSON fences and a single embedded JSON block, while rejecting ambiguous blocks", () => {
		expect(replyObject('```JSON\n{"ops": []}\n```')).toEqual({ ops: [] });
		expect(replyObject('Result:\n{"verdict": "met", "reason": "done"}\nThanks.')).toEqual({
			verdict: "met",
			reason: "done",
		});
		expect(() => replyObject('First {"a": 1} and second {"b": 2}')).toThrow();
	});

	it("parseMemoryOps and parseDbOps normalize enum casing and drop annotated noops", () => {
		expect(
			parseMemoryOps([
				{ op: "ADD", section: "gotchas", source: "Reflection", text: "Always normalize model enum casing" },
			]),
		).toEqual([{ op: "add", section: "Gotchas", source: "reflection", text: "Always normalize model enum casing" }]);
		expect(() => parseMemoryOps([{ op: "ADD", section: "unknown", text: "Invalid section still fails" }])).toThrow();

		const shown = { notes: new Set([4]), candidates: new Set<number>(), long: new Set<number>() };
		expect(
			parseDbOps(
				JSON.stringify({
					ops: [
						{ op: "NOOP", reason: "nothing to merge" },
						{ op: "ADD", scope: "Project", kind: "Fact", title: "Node 26 works", body: "Verified locally." },
					],
				}),
				shown,
			),
		).toEqual([{ op: "add", scope: "project", kind: "fact", title: "Node 26 works", body: "Verified locally." }]);
	});

	it("parseDefects accepts null or empty defects and strips null optional fields", () => {
		expect(parseDefects(null)).toBeUndefined();
		expect(parseDefects([])).toBeUndefined();
		const defect = parseDefects([
			{
				title: "Fix SQLITE_BUSY in consolidation",
				trigger: "consolidateDatabase threw database is locked when a peer wrote concurrently",
				signature: null,
				line: null,
			},
		]);
		expect(defect?.title).toBe("Fix SQLITE_BUSY in consolidation");
		expect(defect?.signature).toBeUndefined();
		expect(defect?.line).toBeUndefined();
	});

	it("pendingReviews recovers cleanly when the stored review-queue JSON is malformed", () => {
		const root = tmp("db-flows-");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(cwd, { recursive: true });
		vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
		vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
		const store = memoryStore(cwd);
		store.metaWrite(`memory_review_queue:${store.workspaceId ?? "global"}`, "{corrupted-json");
		expect(pendingReviews(store)).toEqual([]);
	});

	it("WakeGate.emit still wakes the session when an onEmit listener throws", () => {
		const fake = fakeHost({ runtime: { eventWindowSeconds: 0 } });
		const cwd = path.join(tmp("wake-throw-"), "repo");
		fs.mkdirSync(cwd, { recursive: true });
		void fakeCtx({ cwd });
		const gate = wakeGateOf(fake.api);
		gate.onEmit(() => {
			throw new Error("database is locked");
		});
		gate.emit(
			{ kind: "job.exit", job: "bash-1", exit: 0, durationMs: 100, startedAt: Date.now() },
			{ customType: "bash-job", content: "Job bash-1 finished.", display: true },
			{ triggerTurn: true },
		);
		expect(fake.sent).toHaveLength(1);
	});

	it("timer backlog conditions normalize bare numbers, lowercase b-refs, and #refs to B<seq>", () => {
		const changed = parseUntil({ changed: { ref: "12, b7, #3", epic: "9" } });
		expect(changed).toMatchObject({ kind: "changed", ref: "B12,B7,B3", epic: "B9" });

		const item = decodeCondition("item", JSON.stringify({ ref: "15, b16", state: "done" }));
		expect(item).toMatchObject({ kind: "item", ref: "B15,B16", state: "done" });

		const landed = parseUntil({ landed: { ref: "42" } });
		expect(landed).toMatchObject({ kind: "landed", ref: "B42" });
	});

	it("closeIdleWorkspaceFiles keeps workspace connections that have live commit or event listeners", () => {
		const root = tmp("db-idle-");
		vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
		vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
		vi.stubEnv("OCTOCODE_TEST_WORKSPACE_FILES", "1");
		sharedAgentDb();
		const wsActive = sharedWorkspaceFile("active-ws");
		const wsIdle = sharedWorkspaceFile("idle-ws");
		const stop = wsActive.onCommit(() => {});
		const closed = closeIdleWorkspaceFiles(0, Date.now() + 10_000);
		expect(closed).toContain(wsIdle.file);
		expect(closed).not.toContain(wsActive.file);
		expect(wsActive.db.isOpen).toBe(true);
		stop();
		const closedAfter = closeIdleWorkspaceFiles(0, Date.now() + 20_000);
		expect(closedAfter).toContain(wsActive.file);
	});
});
