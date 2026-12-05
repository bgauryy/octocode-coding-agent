import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChangeNoticePlan } from "@octocodeai/octocode-contracts/change-notice";
import { openDatabase, type AgentDb } from "../../../db/src/db.ts";
import { EditLog } from "../../src/octocode/team/edits.ts";
import { renderPlan } from "../../src/octocode/team/change-notice/render.ts";
import { digestLine, registerReadDigest } from "../../src/octocode/team/read-digest.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const clean of cleanups.splice(0).reverse()) clean();
});

function logOf(): { log: EditLog; root: string; agent: AgentDb } {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-memories-")));
	const file = path.join(root, "state", "workspaces.db");
	fs.mkdirSync(path.dirname(file));
	const agent = openDatabase({
		file,
		mirrorFile: `${file}.transcripts`,
		archiveDir: path.join(root, "archive"),
		privateParent: false,
	});
	agent.db.prepare("INSERT INTO workspaces (id, name, root, binding) VALUES ('repo', 'demo', ?, 'b')").run(root);
	cleanups.push(() => {
		agent.close();
		fs.rmSync(root, { recursive: true, force: true });
	});
	return { log: new EditLog(agent.db, "repo"), root, agent };
}

describe("file-change memories", () => {
	it("records reason, goal, item, session and line counts per file and reads the newest three back", () => {
		const { log, root } = logOf();
		const a = path.join(root, "src/a.ts");
		for (let n = 1; n <= 4; n++)
			log.recordDetailed(
				`ag${n}`,
				"edit",
				[{ file: a, reason: `why ${n}`, mainGoal: "ship it", added: n, removed: 1 }],
				{ item: "B7", session: "s1" },
				n,
			);
		log.recordDetailed("outside", "edit", [{ file: "/elsewhere/x.ts", reason: "skipped" }], {}, 9);
		const recent = log.recent([a, path.join(root, "src/none.ts")]);
		expect(recent.get(a)?.map((row) => row.reason)).toEqual(["why 4", "why 3", "why 2"]);
		expect(recent.get(a)?.[0]).toMatchObject({
			path: "src/a.ts",
			agent: "ag4",
			mainGoal: "ship it",
			item: "B7",
			session: "s1",
			added: 4,
			removed: 1,
		});
		expect(recent.size).toBe(1);
		expect(log.changes({ withinMs: 100 }, 10).find((row) => row.path === "src/a.ts")?.reason).toBe("why 4");
	});

	it("tells the held item of a session from the backlog", () => {
		const { log, agent } = logOf();
		agent.db.exec(`INSERT INTO backlog (workspace_id, seq, title, state, created_by, created_at, updated_at, assignee)
			VALUES ('repo', 5, 't', 'ongoing', 'u', 1, 1, 'sess-1')`);
		expect(log.itemOf("sess-1", "team-name")).toBe("B5");
		expect(log.itemOf("other", undefined)).toBeUndefined();
	});

	it("digests at most three recent changes of a file on one line: when, who, reason", () => {
		const rows = [1, 2, 3, 4].map((n) => ({
			agent: `ag${n}`,
			at: 1_000_000 - n * 60_000,
			reason: n === 2 ? undefined : `why ${n}`,
		}));
		const line = digestLine(new Map([["/w/a.ts", rows]]), 1_000_000, () => "a.ts");
		expect(line).toBe('[a.ts changed: 1m ago ag1 "why 1"; 2m ago ag2; 3m ago ag3 "why 3"]');
		expect(line).not.toContain("\n");
		expect(digestLine(new Map([["/w/b.ts", []]]), 1)).toBeUndefined();
	});

	it("appends the digest to a read result of a file that was changed, and leaves other results alone", async () => {
		const { log, root } = logOf();
		const file = path.join(root, "a.ts");
		fs.writeFileSync(file, "x\n");
		log.recordDetailed("swift-orca", "edit", [{ file, reason: "fix the retry" }], {}, 1_000);
		let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
		const api = { bus: { on: (_name: string, fn: typeof handler) => void (handler = fn) } };
		registerReadDigest(api as never, { editLog: () => log } as never, () => 61_000);
		const read = {
			content: [{ type: "text", text: "1\tx" }],
			details: { localReads: [{ file, sha256: "a".repeat(64), size: 2, whole: true }] },
		};
		const result = (await handler!(read, { cwd: root })) as { content: Array<{ text: string }> };
		expect(result.content.at(-1)?.text).toBe('[a.ts changed: 1m ago swift-orca "fix the retry"]');
		expect(await handler!({ ...read, details: {} }, { cwd: root })).toBeUndefined();
		expect(await handler!({ ...read, isError: true }, { cwd: root })).toBeUndefined();
	});

	it("names the writer's reason in the change notice and keeps the own-command wording", () => {
		const base = { relation: "held", heldPath: "src/a.ts", atMs: 1 } as const;
		const plan: ChangeNoticePlan = {
			notices: [
				{ ...base, path: "src/a.ts", kind: "changed", actor: "agent", agents: ["swift-orca"] },
				{ ...base, path: "src/b.ts", kind: "changed", actor: "outside", agents: [], during: "yarn fmt" },
			],
			related: [],
			moreRelated: 0,
			deferred: [],
			lastNotified: {},
		};
		const text = renderPlan(plan, new Map([["src/a.ts", "fix the retry"]]))!;
		expect(text).toContain('src/a.ts by swift-orca ("fix the retry")');
		expect(text).toContain("while your `yarn fmt` ran");
		expect(renderPlan(plan)).toContain("src/a.ts by swift-orca;");
	});
});
