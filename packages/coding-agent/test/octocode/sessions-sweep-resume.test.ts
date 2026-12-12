import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentEvents, transcripts } from "../../../db/src/api.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { SessionIndex } from "../../src/octocode/sessions/store.ts";
import { applySweep } from "../../src/octocode/sessions/sweep-apply.ts";
import { planSweep } from "../../src/octocode/sessions/sweep-plan.ts";
import { tmp } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

describe("resuming row-only sessions after a sweep plan", () => {
	it("preserves a row catalogued while another candidate is being removed", async () => {
		const root = tmp();
		const db = openAgentDb(path.join(root, "agent.db"));
		try {
			const index = new SessionIndex(db);
			index.start("recent");
			index.end("recent");
			const plan = await planSweep(index, undefined, { listed: async () => new Set<string>() });
			expect(plan.forgets.map((entry) => entry.id)).toContain("recent");
			const scratch = path.join(root, "scratch");
			fs.writeFileSync(scratch, "old");
			plan.candidates.push({ kind: "scratch", root, path: scratch, bytes: 3, reason: "old" });
			const remove = fs.promises.rm.bind(fs.promises);
			vi.spyOn(fs.promises, "rm").mockImplementation(async (file, options) => {
				await remove(file, options);
				if (file === scratch)
					db.db.prepare("UPDATE sessions SET file=? WHERE id='recent'").run(path.join(root, "new.jsonl"));
			});
			const result = await applySweep(index, plan);
			expect(result.forgotten).not.toContain("recent");
			expect(index.get("recent")).toBeDefined();
			expect(result.skipped).toContainEqual({
				path: "session recent",
				reason: "session ownership or location changed",
			});
		} finally {
			db.close();
		}
	});
	it.each(["running", "current", "during-removal"] as const)("keeps %s session rows and old events", async (mode) => {
		const root = tmp();
		const db = openAgentDb(path.join(root, "agent.db"));
		const index = new SessionIndex(db);
		try {
			const ws = registeredWorkspace(root, db);
			const id = "resumed-without-files";
			index.start(id);
			index.end(id);
			agentEvents.append(db.db, ws.id, {
				id: "old-event",
				time: "2020-01-01T00:00:00.000Z",
				name: "agent",
				parentId: null,
				sessionId: id,
				type: "create",
				data: {},
				version: 1,
			});
			const env = { ...process.env, OCTOCODE_HOME: path.join(root, "home") };
			const plan = await planSweep(index, undefined, {
				env,
				listed: async () => new Set<string>(),
				retention: { days: 30, sessionDays: 0 },
			});
			expect(plan.candidates.filter((candidate) => candidate.session === id)).toEqual([]);
			expect(plan.forgets.map((entry) => entry.id)).toContain(id);
			expect(plan.orphans).toContain(id);
			if (mode === "running") index.start(id);
			if (mode === "during-removal") {
				const scratch = path.join(root, "scratch");
				fs.writeFileSync(scratch, "old scratch");
				plan.candidates.push({ kind: "scratch", root, path: scratch, bytes: 11, reason: "old" });
				const remove = fs.promises.rm.bind(fs.promises);
				vi.spyOn(fs.promises, "rm").mockImplementation(async (file, options) => {
					await remove(file, options);
					if (file === scratch) index.start(id);
				});
			}
			const result = await applySweep(index, plan, { env, ...(mode === "current" ? { current: id } : {}) });
			expect(result.failed).toEqual([]);
			expect(result.forgotten).not.toContain(id);
			expect(result.expired.events).toBe(0);
			expect(result.skipped).toContainEqual({
				path: `session ${id}`,
				reason: mode === "current" ? "became the current session" : "is running",
			});
			expect(index.get(id)).toBeDefined();
			expect(agentEvents.list(db.db, ws.id, undefined, 50, { sessionId: id })).toHaveLength(1);
			if (mode !== "current") expect(index.get(id)?.pid).toBe(process.pid);
		} finally {
			db.close();
		}
	});
});

describe("retention when transcript discovery misses a file", () => {
	it.each(["damaged", "mirror-only", "catalog-only", "restored", "absent", "offline", "rebound", "conflict"] as const)(
		"checks %s history against its recorded path",
		async (mode) => {
			const root = tmp();
			const db = openAgentDb(path.join(root, "agent.db"));
			try {
				const index = new SessionIndex(db);
				const env = { ...process.env, OCTOCODE_HOME: path.join(root, "home") };
				const dir = path.join(root, "custom");
				fs.mkdirSync(dir);
				const file = path.join(dir, "history.jsonl");
				const folder = path.join(env.OCTOCODE_HOME, "agent", "sessions", "history");
				fs.mkdirSync(folder, { recursive: true });
				const old = new Date(1000);
				fs.utimesSync(folder, old, old);
				db.db.prepare("INSERT INTO sessions(id,file) VALUES ('history',?)").run(mode === "mirror-only" ? null : file);
				if (mode !== "catalog-only")
					transcripts.writeStamp(db.mirror.db, "history", mode === "conflict" ? file + ".other" : file, "{}", {
						size: 1,
						mtime: "1000000",
						binding: "1:1",
					});
				if (mode === "damaged" || mode === "mirror-only" || mode === "catalog-only") {
					index.addSessionDir(dir);
					fs.writeFileSync(file, "{");
				}
				if (mode === "offline") fs.rmdirSync(dir);
				const plan = await planSweep(index, undefined, {
					env,

					retention: { days: 30, sessionDays: 0 },
				});
				if (mode === "restored" || mode === "rebound") {
					expect(plan.orphans).toContain("history");
					if (mode === "restored") fs.writeFileSync(file, "recovered");
					else
						transcripts.writeStamp(
							db.mirror.db,
							"history",
							file + ".other",
							"{}",
							{ size: 1, mtime: "1000000", binding: "1:2" },
							file,
						);
				}
				const result = await applySweep(index, plan, { env });
				expect(result.failed).toEqual([]);
				const keep = mode !== "absent";
				expect(transcripts.has(db.mirror.db, "history")).toBe(keep && mode !== "catalog-only");
				expect(fs.existsSync(folder)).toBe(keep);
				if (keep) expect(index.get("history")).toBeDefined();
			} finally {
				db.close();
			}
		},
	);
});
