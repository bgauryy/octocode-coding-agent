import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb, meta } from "../../../db/src/api.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { SessionIndex } from "../../src/octocode/sessions/store.ts";
import { applySweep, summarizeSweep } from "../../src/octocode/sessions/sweep-apply.ts";
import { planSweep, sweepSessions } from "../../src/octocode/sessions/sweep.ts";
import { setCurrentSession } from "../../src/octocode/shared/home.ts";
import { tmp } from "./helpers.ts";

const DAY = 24 * 3_600_000;
const DEAD_PID = 9_999_999;

let saved: { home?: string; db?: string; days?: string; sessionDays?: string; homeDir?: string };
let home: string;

beforeEach(() => {
	saved = {
		home: process.env.OCTOCODE_HOME,
		db: process.env.OCTOCODE_AGENT_DB,
		days: process.env.OCTOCODE_CLEANUP_DAYS,
		sessionDays: process.env.OCTOCODE_SESSION_RETENTION_DAYS,
	};
	home = tmp();
	process.env.OCTOCODE_HOME = home;
	delete process.env.OCTOCODE_AGENT_DB;
	delete process.env.OCTOCODE_CLEANUP_DAYS;
	delete process.env.OCTOCODE_SESSION_RETENTION_DAYS;
});

afterEach(() => {
	closeSharedAgentDb();
	setCurrentSession(undefined);
	for (const [key, value] of [
		["OCTOCODE_HOME", saved.home],
		["OCTOCODE_AGENT_DB", saved.db],
		["OCTOCODE_CLEANUP_DAYS", saved.days],
		["OCTOCODE_SESSION_RETENTION_DAYS", saved.sessionDays],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const age = (target: string, days: number) => {
	const at = new Date(Date.now() - days * DAY);
	const all = fs.statSync(target).isDirectory()
		? [target, ...fs.readdirSync(target, { recursive: true }).map((name) => path.join(target, String(name)))]
		: [target];
	for (const file of all) fs.lutimesSync(file, at, at);
};

function workspace() {
	const root = fs.realpathSync(tmp("octocode-ws-"));
	const identity = registeredWorkspace(root, sharedAgentDb());
	const state = path.join(identity.root, ".octocode", "agent");
	return { root: identity.root, id: identity.id, state };
}

function transcript(dir: string, id: string, daysOld: number): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.jsonl`);
	fs.writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir })}\n`,
	);
	age(file, daysOld);
	return file;
}

const none = async () => new Set<string>();

describe("global sweep", () => {
	it("keeps both transcripts and shared state when an old file has a newer copy", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const dir = path.join(ws.state, "sessions");
		const old = transcript(dir, "shared", 150);
		const copy = path.join(dir, "new-copy.jsonl");
		fs.copyFileSync(old, copy);
		index.start("shared");
		index.end("shared");
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.filter((c) => c.session === "shared")).toEqual([]);
		expect(plan.forgets.map((row) => row.id)).not.toContain("shared");
	});
	it("keeps an idle folder that names another workspace's session", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const owner = workspace();
		const copy = workspace();
		const folder = path.join(copy.state, "session-data", "bound");
		fs.mkdirSync(folder, { recursive: true });
		age(folder, 100);
		index.agent.db.prepare("INSERT INTO sessions (id,workspace_id) VALUES (?,?)").run("bound", owner.id);
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.some((c) => c.path === folder)).toBe(false);
		expect(plan.forgets.some((row) => row.id === "bound")).toBe(false);
	});
	it("keeps a copied transcript bound to a different workspace", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const owner = workspace();
		const copy = workspace();
		transcript(path.join(copy.state, "sessions"), "bound", 150);
		index.agent.db.prepare("INSERT INTO sessions (id,workspace_id) VALUES (?,?)").run("bound", owner.id);
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.some((c) => c.session === "bound")).toBe(false);
	});
	it("stops a queued sweep when the session database has closed", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const lines: string[] = [];
		closeSharedAgentDb();
		expect(
			await sweepSessions(index, undefined, { force: true, listed: none, report: (line) => lines.push(line) }),
		).toEqual([]);
		expect(lines).toEqual([]);
	});
	it("refuses cleanup when the directory registry is damaged", async () => {
		const index = new SessionIndex(sharedAgentDb());
		meta.write(index.agent.db, "session_dirs", "[42]");
		await expect(planSweep(index, undefined, { listed: none })).rejects.toThrow(/session_dirs/);
	});
	it("does not overwrite a newer claim when an older listing fails", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const now = Date.now();
		await sweepSessions(index, undefined, {
			now,
			force: true,
			listed: async () => {
				meta.write(index.agent.db, "last_sweep", String(now + 1));
				throw new Error("listing failed");
			},
		});
		expect(meta.read(index.agent.db, "last_sweep")).toBe(String(now + 1));
	});
	it("counts timer-only expiry in cleanup summaries", () => {
		expect(
			summarizeSweep({
				removed: [],
				skipped: [],
				failed: [],
				forgotten: [],
				expired: { transcripts: 0, entries: 0, events: 0, timers: 2 },
			}),
		).toContain("expired 2 old database rows");
	});
	it("keeps a catalogued session when another file claims its ID", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const file = transcript(path.join(ws.state, "sessions"), "copy", 150);
		index.agent.db
			.prepare("INSERT INTO sessions (id,workspace_id,file) VALUES (?,?,?)")
			.run("copy", ws.id, file + ".original");
		await sweepSessions(index, undefined, { force: true, listed: none });
		expect(fs.existsSync(file)).toBe(true);
		expect(index.get("copy")).toBeDefined();
	});
	it("does not traverse a linked session-data root", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const outside = tmp();
		const folder = path.join(outside, "other");
		fs.mkdirSync(folder);
		age(folder, 100);
		fs.mkdirSync(ws.state, { recursive: true });
		fs.symlinkSync(outside, path.join(ws.state, "session-data"), "dir");
		await sweepSessions(index, undefined, { force: true, listed: none });
		expect(fs.existsSync(folder)).toBe(true);
	});
	it("sweeps a stale workspace that is not the current one, and the global root, from any cwd", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		fs.mkdirSync(path.join(ws.state, "session-data", "stale-session", "output"), { recursive: true });
		age(path.join(ws.state, "session-data", "stale-session"), 40);
		fs.mkdirSync(path.join(ws.state, "session-data", "fresh-session", "output"), { recursive: true });
		const global = path.join(home, "agent", "sessions", "global-stale");
		fs.mkdirSync(path.join(global, "output"), { recursive: true });
		age(global, 40);

		await sweepSessions(index, "someone-else", { force: true, listed: none });

		expect(fs.existsSync(path.join(ws.state, "session-data", "stale-session"))).toBe(false);
		expect(fs.existsSync(path.join(ws.state, "session-data", "fresh-session"))).toBe(true);
		expect(fs.existsSync(global)).toBe(false);
	});

	it("expires a transcript past sessionDays with its session folder and database rows, never a younger one", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const sessions = path.join(ws.state, "sessions");
		const old = transcript(sessions, "old-session", 100);
		const young = transcript(sessions, "young-session", 60);
		for (const id of ["old-session", "young-session"])
			fs.mkdirSync(path.join(ws.state, "session-data", id, "output"), { recursive: true });
		sharedAgentDb().db.prepare("INSERT INTO sessions (id, workspace_id) VALUES (?, ?)").run("old-session", ws.id);
		sharedAgentDb().db.prepare("INSERT INTO sessions (id, workspace_id) VALUES (?, ?)").run("young-session", ws.id);

		await sweepSessions(index, undefined, { force: true, listed: none });

		expect(fs.existsSync(old)).toBe(false);
		expect(fs.existsSync(path.join(ws.state, "session-data", "old-session"))).toBe(false);
		expect(index.get("old-session")).toBeUndefined();
		expect(fs.existsSync(young)).toBe(true);
		expect(fs.existsSync(path.join(ws.state, "session-data", "young-session"))).toBe(true);
		expect(index.get("young-session")).toBeDefined();
	});

	it("keeps the current session, a running session and a transcript in an unreadable directory", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const sessions = path.join(ws.state, "sessions");
		const current = transcript(sessions, "current-session", 200);
		const live = transcript(sessions, "live-session", 200);
		sharedAgentDb().db.prepare("INSERT INTO sessions (id, pid) VALUES (?, ?)").run("live-session", process.pid);
		sharedAgentDb().db.prepare("INSERT INTO sessions (id, pid) VALUES (?, ?)").run("dead-session", DEAD_PID);
		const other = workspace();
		const hidden = transcript(path.join(other.state, "sessions"), "hidden-session", 200);
		try {
			fs.chmodSync(path.join(other.state, "sessions"), 0o000);
			await sweepSessions(index, "current-session", { force: true, listed: none });
		} finally {
			fs.chmodSync(path.join(other.state, "sessions"), 0o700);
		}
		expect(fs.existsSync(current)).toBe(true);
		expect(fs.existsSync(live)).toBe(true);
		expect(fs.existsSync(hidden)).toBe(true);
	});

	describe("a subagent whose own folder is gone", () => {
		/** An idle child session: output under `temp/sessions/<id>`, a row naming `dir/<id>.jsonl`, and `dir` registered. */
		const child = (index: SessionIndex, ws: ReturnType<typeof workspace>, id: string, dir: string) => {
			const output = path.join(ws.state, "temp", "sessions", id);
			fs.mkdirSync(path.join(output, "output"), { recursive: true });
			fs.writeFileSync(path.join(output, "output", "big.txt"), "x");
			age(output, 40);
			index.agent.db
				.prepare("INSERT INTO sessions (id, workspace_id, dir, file) VALUES (?, ?, ?, ?)")
				.run(id, ws.id, dir, path.join(dir, `${id}.jsonl`));
			index.addSessionDir(dir);
			return output;
		};
		const agentDir = (ws: ReturnType<typeof workspace>, name: string) =>
			path.join(ws.state, "temp", "agents", name, "session");

		it("loses its session output and its row", async () => {
			const index = new SessionIndex(sharedAgentDb());
			const ws = workspace();
			const output = child(index, ws, "gone-child", agentDir(ws, "gone"));
			const kept = child(index, ws, "live-child", agentDir(ws, "live"));
			transcript(agentDir(ws, "live"), "live-child", 40);

			await sweepSessions(index, undefined, { force: true });

			expect(fs.existsSync(output)).toBe(false);
			expect(index.get("gone-child")).toBeUndefined();
			expect(fs.existsSync(kept)).toBe(true);
			expect(index.get("live-child")).toBeDefined();
		});

		it("keeps it while the folder comes back between plan and removal", async () => {
			const index = new SessionIndex(sharedAgentDb());
			const ws = workspace();
			const dir = agentDir(ws, "back");
			fs.mkdirSync(agentDir(ws, "other"), { recursive: true });
			const output = child(index, ws, "back-child", dir);
			const plan = await planSweep(index, undefined);
			expect(plan.candidates.map((c) => c.path)).toContain(output);
			transcript(dir, "back-child", 40);
			await applySweep(index, plan);
			expect(fs.existsSync(output)).toBe(true);
		});

		it("keeps it when the folder's place is a link, is outside every workspace, or cannot be read", async () => {
			const index = new SessionIndex(sharedAgentDb());
			const ws = workspace();
			const away = tmp("octocode-away-");
			fs.mkdirSync(path.join(ws.state, "temp", "agents"), { recursive: true });
			fs.symlinkSync(path.join(away, "unmounted"), path.join(ws.state, "temp", "agents", "linked"));
			const locked = path.join(ws.state, "temp", "agents", "locked");
			fs.mkdirSync(locked);
			const kept = [
				child(index, ws, "linked-child", agentDir(ws, "linked")),
				child(index, ws, "outside-child", path.join(away, "volume", "session")),
				child(index, ws, "locked-child", agentDir(ws, "locked")),
			];
			try {
				fs.chmodSync(locked, 0o000);
				await sweepSessions(index, undefined, { force: true });
			} finally {
				fs.chmodSync(locked, 0o700);
			}
			expect(kept.map((folder) => fs.existsSync(folder))).toEqual([true, true, true]);
		});

		it.each([
			[
				"the agents folder is empty, as an unmounted volume leaves it",
				(ws: ReturnType<typeof workspace>) => {
					fs.mkdirSync(path.join(ws.state, "temp", "agents"), { recursive: true });
					return agentDir(ws, "gone");
				},
			],
			["the agents folder is gone", (ws: ReturnType<typeof workspace>) => agentDir(ws, "gone")],
			[
				"its own folder is there but empty",
				(ws: ReturnType<typeof workspace>) => {
					fs.mkdirSync(path.join(ws.state, "temp", "agents", "mount"), { recursive: true });
					return agentDir(ws, "mount");
				},
			],
			[
				"it is a main session whose folder is gone",
				(ws: ReturnType<typeof workspace>) => {
					fs.mkdirSync(agentDir(ws, "other"), { recursive: true });
					return path.join(ws.state, "moved-sessions");
				},
			],
			[
				"its recorded path climbs through a parent",
				(ws: ReturnType<typeof workspace>) => {
					fs.mkdirSync(agentDir(ws, "other"), { recursive: true });
					return `${path.join(ws.state, "temp", "agents", "link")}/../gone/session`;
				},
			],
		])("keeps it when %s", async (_name, dirOf) => {
			const index = new SessionIndex(sharedAgentDb());
			const ws = workspace();
			const dir = dirOf(ws);
			const output = child(index, ws, "kept-child", dir);
			index.agent.db.prepare("UPDATE sessions SET file = ? WHERE id = ?").run(`${dir}/kept-child.jsonl`, "kept-child");
			await sweepSessions(index, undefined, { force: true });
			expect(fs.existsSync(output)).toBe(true);
		});

		it("does not let its deleted folder protect sessions recorded without one", async () => {
			const index = new SessionIndex(sharedAgentDb());
			const ws = workspace();
			child(index, ws, "gone-child", agentDir(ws, "gone"));
			fs.mkdirSync(agentDir(ws, "other"), { recursive: true });
			const folder = path.join(ws.state, "session-data", "no-dir");
			fs.mkdirSync(folder, { recursive: true });
			age(folder, 40);
			index.agent.db.prepare("INSERT INTO sessions (id, workspace_id) VALUES (?, ?)").run("no-dir", ws.id);
			await sweepSessions(index, undefined, { force: true });
			expect(fs.existsSync(folder)).toBe(false);
		});
	});

	it("expires .octocode/agent/tmp entries but never other .octocode topics, and follows no symlink", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const tmpDir = path.join(ws.root, ".octocode", "agent", "tmp");
		const topic = path.join(ws.root, ".octocode", "reports");
		fs.mkdirSync(path.join(tmpDir, "old-run"), { recursive: true });
		fs.mkdirSync(path.join(tmpDir, "busy-run"), { recursive: true });
		fs.writeFileSync(path.join(tmpDir, "old-run", "a.txt"), "x");
		fs.writeFileSync(path.join(tmpDir, "busy-run", "a.txt"), "x");
		fs.mkdirSync(topic, { recursive: true });
		fs.writeFileSync(path.join(topic, "r.md"), "x");
		const outside = tmp("octocode-outside-");
		fs.writeFileSync(path.join(outside, "precious.txt"), "x");
		fs.symlinkSync(outside, path.join(tmpDir, "link"));
		age(path.join(tmpDir, "old-run"), 40);
		age(path.join(tmpDir, "link"), 40);
		age(topic, 400);
		// busy-run: an old folder with one fresh file deep inside stays.
		age(path.join(tmpDir, "busy-run"), 40);
		fs.writeFileSync(path.join(tmpDir, "busy-run", "a.txt"), "fresh");

		await sweepSessions(index, undefined, { force: true, listed: none });

		expect(fs.existsSync(path.join(tmpDir, "old-run"))).toBe(false);
		expect(fs.existsSync(path.join(tmpDir, "link"))).toBe(false);
		expect(fs.existsSync(path.join(outside, "precious.txt"))).toBe(true);
		expect(fs.existsSync(path.join(tmpDir, "busy-run"))).toBe(true);
		expect(fs.existsSync(path.join(topic, "r.md"))).toBe(true);
	});

	it("skips a workspace whose root no longer exists, and keeps everything with retention 0", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const file = transcript(path.join(ws.state, "sessions"), "ancient", 500);
		fs.mkdirSync(path.join(ws.root, ".octocode", "agent", "tmp", "old"), { recursive: true });
		age(path.join(ws.root, ".octocode", "agent", "tmp", "old"), 500);
		process.env.OCTOCODE_CLEANUP_DAYS = "0";
		process.env.OCTOCODE_SESSION_RETENTION_DAYS = "0";
		await sweepSessions(index, undefined, { force: true, listed: none });
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(path.join(ws.root, ".octocode", "agent", "tmp", "old"))).toBe(true);

		delete process.env.OCTOCODE_CLEANUP_DAYS;
		delete process.env.OCTOCODE_SESSION_RETENTION_DAYS;
		const gone = workspace();
		fs.rmSync(gone.root, { recursive: true, force: true });
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.skipped.some((skip) => skip.path === gone.root)).toBe(true);
	});

	it("planSweep lists candidates with reason and size and deletes nothing; applySweep then removes them", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const file = transcript(path.join(ws.state, "sessions"), "expired", 150);
		const scratch = path.join(ws.root, ".octocode", "agent", "tmp", "run");
		fs.mkdirSync(scratch, { recursive: true });
		fs.writeFileSync(path.join(scratch, "big.bin"), Buffer.alloc(2048));
		age(scratch, 45);

		const plan = await planSweep(index, undefined, { listed: none });
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(scratch)).toBe(true);
		const byKind = Object.fromEntries(plan.candidates.map((candidate) => [candidate.kind, candidate]));
		expect(byKind.transcript).toMatchObject({ path: file, session: "expired" });
		expect(byKind.transcript?.reason).toContain("sessionDays 90");
		expect(byKind.scratch).toMatchObject({ path: scratch, bytes: 2048 });

		const result = await applySweep(index, plan);
		expect(result.failed).toEqual([]);
		expect(fs.existsSync(file)).toBe(false);
		expect(fs.existsSync(scratch)).toBe(false);
	});

	it("reports one summary line, and failures, instead of swallowing them", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const scratch = path.join(ws.root, ".octocode", "agent", "tmp", "run");
		fs.mkdirSync(scratch, { recursive: true });
		fs.writeFileSync(path.join(scratch, "a"), "x");
		age(scratch, 45);
		const lines: string[] = [];
		await sweepSessions(index, undefined, { force: true, listed: none, report: (line) => lines.push(line) });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^Octocode cleanup removed 1 items/);

		// A failing listing removes nothing and says why.
		fs.mkdirSync(scratch, { recursive: true });
		age(scratch, 45);
		const failed: string[] = [];
		await sweepSessions(index, undefined, {
			force: true,
			listed: async () => {
				throw new Error("unreadable");
			},
			report: (line) => failed.push(line),
		});
		expect(fs.existsSync(scratch)).toBe(true);
		expect(failed[0]).toContain("session listing failed (unreadable)");
	});

	it("claims the pass once globally, not per workspace", async () => {
		const index = new SessionIndex(sharedAgentDb());
		workspace();
		workspace();
		const first = path.join(home, "agent", "sessions", "g1");
		fs.mkdirSync(first, { recursive: true });
		age(first, 40);
		await sweepSessions(index, undefined, { listed: none });
		expect(fs.existsSync(first)).toBe(false);
		fs.mkdirSync(first, { recursive: true });
		age(first, 40);
		await sweepSessions(index, undefined, { listed: none });
		expect(fs.existsSync(first)).toBe(true);
	});

	it("caps .octocode/agent/tmp at 256 MiB by evicting oldest idle entries while keeping active logs", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const tmpDir = path.join(ws.root, ".octocode", "agent", "tmp");
		fs.mkdirSync(tmpDir, { recursive: true });

		const makeEntry = (name: string, mib: number, hoursOld: number) => {
			const dir = path.join(tmpDir, name);
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "run.log");
			fs.writeFileSync(file, "");
			fs.truncateSync(file, mib * 1024 * 1024);
			const at = new Date(Date.now() - hoursOld * 3_600_000);
			fs.lutimesSync(file, at, at);
			fs.lutimesSync(dir, at, at);
			return dir;
		};

		// Active build log (10 minutes old, 120 MiB): counts toward cap, never evicted mid-run.
		const activeLog = makeEntry("active-build", 120, 10 / 60);
		// Two idle entries younger than 30 days (5h and 2h old, 100 MiB each): total = 320 MiB > 256 MiB.
		const olderIdle = makeEntry("idle-older", 100, 5);
		const newerIdle = makeEntry("idle-newer", 100, 2);

		const plan = await planSweep(index, undefined, { listed: none });
		const capCandidates = plan.candidates.filter((candidate) => candidate.kind === "scratch");
		expect(capCandidates).toHaveLength(1);
		expect(capCandidates[0]).toMatchObject({
			path: olderIdle,
			reason: "scratch exceeds 256 MiB cap",
			bytes: 100 * 1024 * 1024,
		});

		const result = await applySweep(index, plan);
		expect(result.failed).toEqual([]);
		expect(fs.existsSync(olderIdle)).toBe(false);
		expect(fs.existsSync(newerIdle)).toBe(true);
		expect(fs.existsSync(activeLog)).toBe(true);
	});
});

describe("applySweep after the plan", () => {
	function planned() {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const file = transcript(path.join(ws.state, "sessions"), "resumed", 150);
		const folder = path.join(ws.state, "session-data", "resumed");
		fs.mkdirSync(path.join(folder, "checkpoints"), { recursive: true });
		age(folder, 150);
		sharedAgentDb().db.prepare("INSERT INTO sessions (id, workspace_id) VALUES (?, ?)").run("resumed", ws.id);
		return { index, ws, file, folder };
	}

	it.each(["workspace", "file", "directory"] as const)(
		"keeps a session whose %s changed after planning",
		async (field) => {
			const { index, file, folder } = planned();
			const plan = await planSweep(index, undefined, { listed: none });
			expect(plan.forgets.map((row) => row.id)).toContain("resumed");
			const other = workspace();
			if (field === "workspace")
				index.agent.db.prepare("UPDATE sessions SET workspace_id=? WHERE id='resumed'").run(other.id);
			if (field === "file")
				index.agent.db
					.prepare("UPDATE sessions SET file=? WHERE id='resumed'")
					.run(path.join(other.state, "new.jsonl"));
			if (field === "directory") {
				index.start("resumed", other.state);
				index.end("resumed");
			}
			const result = await applySweep(index, plan);
			expect(result.forgotten).toEqual([]);
			expect(index.get("resumed")).toBeDefined();
			expect(fs.existsSync(file)).toBe(true);
			expect(fs.existsSync(folder)).toBe(true);
		},
	);
	it("preserves a later session changed during the first transcript removal", async () => {
		const { index, ws } = planned();
		transcript(path.join(ws.state, "sessions"), "second", 150);
		const second = path.join(ws.state, "session-data", "second");
		fs.mkdirSync(second, { recursive: true });
		index.agent.db.prepare("INSERT INTO sessions(id,workspace_id) VALUES(?,?)").run("second", ws.id);
		const plan = await planSweep(index, undefined, { listed: none });
		const [first, later] = plan.candidates.filter((item) => item.kind === "transcript");
		const folder = plan.candidates.find((item) => item.kind === "session-folder" && item.session === later.session)!;
		const remove = fs.promises.rm.bind(fs.promises);
		const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
			await remove(target, options);
			if (target === first.path) fs.appendFileSync(later.path, "new turn");
		});
		try {
			const result = await applySweep(index, plan);
			expect(result.forgotten).toEqual([first.session]);
			expect(fs.readFileSync(later.path, "utf8")).toContain("new turn");
			expect(fs.existsSync(folder.path)).toBe(true);
			expect(index.get(later.session!)).toBeDefined();
		} finally {
			spy.mockRestore();
		}
	});
	it.each([".bak", ".paid-summary.json", ".checkpoint-abc.md"])(
		"keeps a session with a replaced %s after planning",
		async (suffix) => {
			const { index, file, folder } = planned();
			const sidecar = file + suffix;
			fs.writeFileSync(sidecar, "old");
			const plan = await planSweep(index, undefined, { listed: none });
			expect(plan.forgets.map((row) => row.id)).toContain("resumed");
			fs.renameSync(sidecar, sidecar + ".previous");
			fs.writeFileSync(sidecar, "new");
			const result = await applySweep(index, plan);
			expect(result.forgotten).toEqual([]);
			expect(fs.readFileSync(sidecar, "utf8")).toBe("new");
			expect(fs.existsSync(folder)).toBe(true);
			expect(fs.existsSync(file)).toBe(true);
		},
	);
	it("keeps a backup replaced during transcript unlink without a new PID", async () => {
		const { index, file } = planned();
		const backup = file + ".bak";
		fs.writeFileSync(backup, "old");
		const plan = await planSweep(index, undefined, { listed: none });
		const remove = fs.promises.rm.bind(fs.promises);
		const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
			await remove(target, options);
			if (target === file) fs.writeFileSync(backup, "new");
		});
		try {
			const result = await applySweep(index, plan);
			expect(fs.readFileSync(backup, "utf8")).toBe("new");
			expect(result.forgotten).toEqual([]);
			expect(index.get("resumed")).toBeDefined();
		} finally {
			spy.mockRestore();
		}
	});
	it("preserves a backdated output replacement and removes untouched sidecars", async () => {
		const { index, file } = planned();
		const backup = file + ".bak";
		fs.writeFileSync(backup, "old backup");
		const dir = path.join(home, "agent", "sessions", "listed", "output");
		fs.mkdirSync(dir, { recursive: true });
		const output = path.join(dir, "saved.txt");
		fs.writeFileSync(output, "old");
		age(dir, 60);
		const plan = await planSweep(index, undefined, { listed: async () => new Set(["listed"]) });
		expect(plan.candidates.some((item) => item.path === output)).toBe(true);
		fs.renameSync(output, output + ".previous");
		fs.writeFileSync(output, "new");
		age(output, 90);
		const result = await applySweep(index, plan);
		expect(result.failed).toEqual([]);
		expect(fs.existsSync(backup)).toBe(false);
		expect(fs.readFileSync(output, "utf8")).toBe("new");
	});
	it("keeps output written while another output file is being removed", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const dir = path.join(home, "agent", "sessions", "listed", "output");
		fs.mkdirSync(dir, { recursive: true });
		for (const name of ["first", "second"]) fs.writeFileSync(path.join(dir, name), "old");
		age(dir, 60);
		const plan = await planSweep(index, undefined, { listed: async () => new Set(["listed"]) });
		const [first, second] = plan.candidates.filter((row) => row.kind === "output");
		const remove = fs.promises.rm.bind(fs.promises);
		const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
			await remove(target, options);
			if (target === first.path) fs.writeFileSync(second.path, "new");
		});
		try {
			const result = await applySweep(index, plan);
			expect(result.removed.map((item) => item.path)).toEqual([first.path]);
			expect(fs.readFileSync(second.path, "utf8")).toBe("new");
		} finally {
			spy.mockRestore();
		}
	});
	it("keeps a new binding written while a transcript is being unlinked", async () => {
		const { index, file } = planned();
		const plan = await planSweep(index, undefined, { listed: none });
		const remove = fs.promises.rm.bind(fs.promises);
		const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
			await remove(target, options);
			if (target === file) {
				index.start("resumed");
				fs.writeFileSync(file + ".bak", "new backup");
			}
		});
		try {
			const result = await applySweep(index, plan);
			expect(fs.existsSync(file)).toBe(false);
			expect(result.forgotten).not.toContain("resumed");
			expect(fs.readFileSync(file + ".bak", "utf8")).toBe("new backup");
			expect(index.get("resumed")?.pid).toBe(process.pid);
		} finally {
			spy.mockRestore();
		}
	});
	it("keeps an unindexed folder claimed by a session after planning", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const folder = path.join(home, "agent", "sessions", "acquired");
		fs.mkdirSync(folder, { recursive: true });
		age(folder, 100);
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.some((item) => item.path === folder)).toBe(true);
		index.start("acquired");
		await applySweep(index, plan);
		expect(fs.existsSync(folder)).toBe(true);
	});
	it("does not delete a global folder absent from the workspace plan", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const file = transcript(path.join(ws.state, "sessions"), "local", 150);
		const global = path.join(home, "agent", "sessions", "local");
		fs.mkdirSync(global, { recursive: true });
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.some((candidate) => candidate.path === global)).toBe(false);
		await applySweep(index, plan);
		expect(fs.existsSync(file)).toBe(false);
		expect(fs.existsSync(global)).toBe(true);
	});
	it("keeps sessions with different IDs that map to the same data folder", async () => {
		const { index, ws } = planned();
		const file = transcript(path.join(ws.state, "sessions"), "a_b", 150);
		const folder = path.join(ws.state, "session-data", "a_b");
		fs.mkdirSync(folder, { recursive: true });
		index.start("a/b");
		await sweepSessions(index, "a/b", { force: true, listed: none });
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(folder)).toBe(true);
	});
	it("refuses a session directory replaced with a link after planning", async () => {
		const { index, file, folder } = planned();
		const plan = await planSweep(index, undefined, { listed: none });
		const root = path.dirname(folder);
		fs.renameSync(root, root + ".saved");
		fs.symlinkSync(root + ".saved", root, "dir");
		const result = await applySweep(index, plan);
		expect(result.forgotten).toEqual([]);
		expect(fs.existsSync(folder)).toBe(true);
		expect(fs.existsSync(file)).toBe(true);
	});
	it("keeps a replacement transcript even with a backdated timestamp", async () => {
		const { index, file, folder } = planned();
		const plan = await planSweep(index, undefined, { listed: none });
		fs.renameSync(file, file + ".previous");
		fs.writeFileSync(file, "replacement");
		age(file, 200);
		const result = await applySweep(index, plan);
		expect(result.forgotten).toEqual([]);
		expect(fs.existsSync(folder)).toBe(true);
		expect(fs.readFileSync(file, "utf8")).toBe("replacement");
	});
	it("keeps every path and row of a session whose transcript was written after the plan", async () => {
		const { index, file, folder } = planned();
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.some((candidate) => candidate.session === "resumed")).toBe(true);
		const later = new Date(Date.now() + 1000);
		fs.utimesSync(file, later, later);
		const result = await applySweep(index, plan);
		expect(result.skipped).toEqual([{ path: "session resumed", reason: "transcript written after the plan" }]);
		expect(result.failed).toEqual([]);
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(folder)).toBe(true);
		expect(index.get("resumed")).toBeDefined();
		expect(summarizeSweep(result)).toContain("1 changed since the plan and were kept");
	});

	it("keeps a planned session that became running or current after the plan", async () => {
		const { index, file, folder } = planned();
		const plan = await planSweep(index, undefined, { listed: none });
		sharedAgentDb().db.prepare("UPDATE sessions SET pid = ? WHERE id = ?").run(process.pid, "resumed");
		const running = await applySweep(index, plan);
		expect(running.skipped).toEqual([{ path: "session resumed", reason: "is running" }]);
		sharedAgentDb().db.prepare("UPDATE sessions SET pid = NULL WHERE id = ?").run("resumed");
		const current = await applySweep(index, plan, { current: "resumed" });
		expect(current.skipped).toEqual([{ path: "session resumed", reason: "became the current session" }]);
		expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(folder)).toBe(true);
		expect(index.get("resumed")).toBeDefined();
	});

	it("keeps a .octocode/agent/tmp entry written after the plan, and removes its idle neighbour", async () => {
		const index = new SessionIndex(sharedAgentDb());
		const ws = workspace();
		const tmpDir = path.join(ws.root, ".octocode", "agent", "tmp");
		for (const name of ["idle", "revived"]) {
			fs.mkdirSync(path.join(tmpDir, name), { recursive: true });
			fs.writeFileSync(path.join(tmpDir, name, "a.txt"), "x");
			age(path.join(tmpDir, name), 45);
		}
		const plan = await planSweep(index, undefined, { listed: none });
		expect(plan.candidates.filter((candidate) => candidate.kind === "scratch")).toHaveLength(2);
		fs.writeFileSync(path.join(tmpDir, "revived", "a.txt"), "written after the plan");
		const result = await applySweep(index, plan);
		expect(result.skipped).toEqual([{ path: path.join(tmpDir, "revived"), reason: "written after the plan" }]);
		expect(fs.existsSync(path.join(tmpDir, "revived"))).toBe(true);
		expect(fs.existsSync(path.join(tmpDir, "idle"))).toBe(false);
	});
});
