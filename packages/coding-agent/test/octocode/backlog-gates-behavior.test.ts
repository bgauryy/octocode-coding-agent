import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registerBacklog } from "../../src/octocode/backlog/index.ts";
import type { QaReviewer } from "../../src/octocode/backlog/qa-gate.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { backlogToolName } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

/**
 * The backlog's gates as a holder meets them: the real tool and store, a reviewer stand-in that records every review it
 * is asked for. Asserted on what is stored and what was reviewed, not on reply wording.
 */
vi.mock("../../src/octocode/subagents/small-call.ts", () => ({ smallModelLabel: () => "anthropic/haiku" }));

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-gates-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** A reviewer that asks for changes every time and counts what it was asked to review. */
function strictReviewer() {
	const reviewed: string[] = [];
	const reviewer: QaReviewer = async (request) => {
		reviewed.push(request.ref);
		return {
			verdict: { verdict: "Changes required", summary: "the fix is incomplete", findings: ["a.ts:1 still wrong"] },
			model: "m",
			cost: 0,
		};
	};
	return { reviewer, reviewed };
}

function workspace(reviewer: QaReviewer) {
	const fake = fakeHost();
	registerBacklog(fake.api, { commands: new Subcommands(), isSubagent: false, review: reviewer });
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	/** A session of its own: the backlog tells sessions apart by session id. */
	const session = (id: string) => {
		const base = fakeCtx({ cwd, idle: false });
		const ctx = { ...base, sessionManager: { ...base.sessionManager, getSessionId: () => id } };
		return async (params: Record<string, unknown>) => {
			try {
				await fake.tools
					.get(backlogToolName(params.op))
					.execute("id", { reason: "test", ...params }, undefined, undefined, ctx);
				return true;
			} catch (error) {
				if (process.env.GATES_DEBUG) console.log(`refused ${String(params.op)}: ${(error as Error).message}`);
				return false;
			}
		};
	};
	const store = () => new BacklogStore(() => workspaceDb(cwd).agent, workspaceDb(cwd).workspace.id);
	return { session, store };
}

const READY = { goal: "The crash is gone", why: "Users lose work" };
const COMPLETION = (summary: string) => ({ summary, verification: "passed: ran the repro", files: ["src/a.ts"] });

describe("the QA gate", () => {
	it("still reviews a p1 bug the reviewer sent back, after its holder lowers the priority", async () => {
		const { reviewer, reviewed } = strictReviewer();
		const { session, store } = workspace(reviewer);
		const holder = session("session-holder");
		await holder({
			op: "add",
			items: [{ title: "Crash on save", type: "bug", priority: "p1", state: "todo", ...READY }],
		});
		await holder({ op: "claim", id: "B1" });
		await holder({ op: "done", id: "B1", completion: COMPLETION("first try") });
		expect(store().get("B1")?.state).toBe("ongoing");
		await holder({ op: "edit", items: [{ id: "B1", priority: "p2" }] });
		await holder({ op: "done", id: "B1", completion: COMPLETION("second try") });
		// Either the edit was refused and done was reviewed (and refused) again, or nothing was completed unreviewed.
		const done = store().get("B1")?.state === "done";
		expect(done && reviewed.length < 2).toBe(false);
	});
});

describe("a completed item", () => {
	it("keeps its completion when another session marks it done again", async () => {
		const { reviewer } = strictReviewer();
		const { session, store } = workspace(reviewer);
		const first = session("session-first");
		const other = session("session-other");
		await first({
			op: "add",
			items: [{ title: "Rename a flag", type: "feature", priority: "p3", state: "todo", ...READY }],
		});
		await first({ op: "done", id: "B1", completion: COMPLETION("renamed by the first session") });
		expect(store().get("B1")?.state).toBe("done");
		await other({ op: "done", id: "B1", completion: COMPLETION("overwritten by another session") });
		const summaries = (store().get("B1")?.completions ?? []).map((entry) => entry.summary);
		expect(summaries.at(-1)).toBe("renamed by the first session");
	});
});
