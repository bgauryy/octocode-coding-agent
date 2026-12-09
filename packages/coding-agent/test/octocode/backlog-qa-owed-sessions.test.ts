import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaReview, QaReviewer } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

/**
 * An owed review that one session's `done` reruns for another session's item: the real tool and store, and a reviewer
 * stand-in that answers by item and records what it reviewed. Asserted on who holds which item afterwards.
 */
vi.mock("../../src/octocode/subagents/small-call.ts", () => ({ smallModelLabel: () => "anthropic/haiku" }));

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-qa-owed-")));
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
const changes: QaReview = {
	verdict: { verdict: "Changes required", summary: "incomplete", findings: ["src/a.ts:1 still wrong"] },
	model: "m",
	cost: 0,
};

/** Answers each item's reviews in turn from `script`, recording every ref it was asked to review. */
function scriptedReviewer(script: Record<string, QaReview[]>) {
	const reviewed: string[] = [];
	const reviewer: QaReviewer = async (request) => {
		reviewed.push(request.ref);
		return script[request.ref]?.shift() ?? ready;
	};
	return { reviewer, reviewed };
}

function workspace(reviewer: QaReviewer) {
	const fake = fakeHost({ backlog: { qa: "all" } });
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false, review: reviewer });
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const session = (id: string) => {
		const base = fakeCtx({ cwd, idle: false });
		const ctx = { ...base, sessionManager: { ...base.sessionManager, getSessionId: () => id } };
		return async (params: Record<string, unknown>) => {
			try {
				await fake.tools
					.get(backlogToolName(params.op))
					.execute("id", { reason: "test", ...params }, undefined, undefined, ctx);
				return true;
			} catch {
				return false;
			}
		};
	};
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	return { session, store };
}

const ITEM = { type: "bug", priority: "p1", state: "todo", goal: "The crash is gone", why: "Users lose work" };
const COMPLETION = { summary: "fixed it", verification: "passed: ran the repro", files: ["src/a.ts"] };

describe("an owed QA rerun of another session's item", () => {
	it("records a Ready review across sessions without changing completion ownership", async () => {
		const { reviewer } = scriptedReviewer({ B1: [{ unavailable: "down" }, ready] });
		const { session, store } = workspace(reviewer);
		const holder = session("session-holder");
		const other = session("session-other");
		await holder({ op: "add", items: [{ title: "Crash on save", ...ITEM }] });
		await holder({ op: "claim", id: "B1" });
		expect(await holder({ op: "done", id: "B1", completion: COMPLETION })).toBe(true);
		const original = store().get("B1")!.completions.at(-1)!;
		await other({ op: "add", items: [{ title: "Another fix", ...ITEM }] });
		await other({ op: "claim", id: "B2" });
		expect(await other({ op: "done", id: "B2", completion: COMPLETION })).toBe(true);
		const completed = store().get("B1")!;
		expect(completed.completions).toHaveLength(2);
		expect(completed.completions.at(-1)).toMatchObject({
			actor: original.actor,
			summary: original.summary,
			verification: original.verification,
			replaces: original.id,
		});
		expect(completed.completions.at(-1)?.qa).toBeUndefined();
		expect(completed.assignee).toBe("session-holder");
		expect(store().audit("B1").at(-1)?.actor.id).toBe("session-other");
	});

	it.each([ready, changes])(
		"leaves an item changed during owed review untouched ($verdict.verdict)",
		async (outcome) => {
			let attempts = 0;
			const { session, store } = workspace(async (request) => {
				if (request.ref !== "B1") return ready;
				if (++attempts === 1) return { unavailable: "down" };
				store().update("B1", { title: "Changed while reviewing" }, { id: "session-holder" });
				return outcome;
			});
			const holder = session("session-holder");
			const other = session("session-other");
			await holder({ op: "add", items: [{ title: "Crash on save", ...ITEM }] });
			await holder({ op: "claim", id: "B1" });
			await holder({ op: "done", id: "B1", completion: COMPLETION });
			const before = store().get("B1")!;
			await other({ op: "add", items: [{ title: "Another fix", ...ITEM }] });
			await other({ op: "claim", id: "B2" });
			expect(await other({ op: "done", id: "B2", completion: COMPLETION })).toBe(true);
			expect(store().get("B1")).toMatchObject({
				state: "done",
				title: "Changed while reviewing",
				version: before.version + 1,
				completions: before.completions,
			});
		},
	);

	it("finds actual review debt beyond historical text matches", async () => {
		const { reviewer, reviewed } = scriptedReviewer({ B1: [{ unavailable: "down" }, ready] });
		const { session, store } = workspace(reviewer);
		const holder = session("session-holder");
		expect(await holder({ op: "add", items: [{ title: "Crash on save", ...ITEM }] })).toBe(true);
		expect(await holder({ op: "claim", id: "B1" })).toBe(true);
		expect(await holder({ op: "done", id: "B1", completion: COMPLETION })).toBe(true);
		const backlog = store();
		backlog.agent.db
			.prepare(
				"WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 502) INSERT INTO backlog (workspace_id, seq, title, state, priority, created_by, created_at, updated_at) SELECT ?, i, 'QA owed historical discussion', 'done', 0, 'user', 1, 1 FROM n",
			)
			.run(backlog.repo);
		expect(await holder({ op: "add", items: [{ title: "Another fix", ...ITEM }] })).toBe(true);
		expect(await holder({ op: "claim", id: "B503" })).toBe(true);
		expect(await holder({ op: "done", id: "B503", completion: COMPLETION })).toBe(true);
		expect(reviewed).toEqual(["B1", "B503", "B1"]);
		expect(store().get("B1")?.completions.at(-1)?.qa).toBeUndefined();
	});

	it("settles a non-Ready rerun on the item without moving it or blocking the done that ran it", async () => {
		const { reviewer, reviewed } = scriptedReviewer({
			B1: [{ unavailable: "the reviewer could not start: down" }, changes],
			B2: [ready],
		});
		const { session, store } = workspace(reviewer);
		const holder = session("session-holder");
		const other = session("session-other");
		expect(await holder({ op: "add", items: [{ title: "Crash on save", ...ITEM }] })).toBe(true);
		expect(await holder({ op: "claim", id: "B1" })).toBe(true);
		expect(await holder({ op: "done", id: "B1", completion: COMPLETION })).toBe(true);
		expect(store().get("B1")?.completions.at(-1)?.qa).toBe("owed");

		expect(await other({ op: "add", items: [{ title: "Crash on load", ...ITEM }] })).toBe(true);
		expect(await other({ op: "claim", id: "B2" })).toBe(true);
		expect(await other({ op: "done", id: "B2", completion: COMPLETION })).toBe(true);

		expect(reviewed).toEqual(["B1", "B2", "B1"]);
		expect(store().get("B2")?.state).toBe("done");
		const settled = store().get("B1")!;
		expect(settled.state).toBe("done");
		expect(settled.completions.at(-1)?.qa).toBeUndefined();
		expect(
			store()
				.notes(settled, -1)
				.map((note) => note.text)
				.join("\n"),
		).toMatch(/QA Changes required[^]*findings open/);
	});
});
