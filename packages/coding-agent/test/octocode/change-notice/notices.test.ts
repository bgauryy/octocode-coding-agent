import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDirWatchers, dirWatchersArmed, useDirWatchThread } from "@octocodeai/octocode-common/dir-watch";
import type { DirWatchReport } from "@octocodeai/octocode-common/dir-watch-serve";
import type { ChangeNotice } from "@octocodeai/octocode-contracts/change-notice";
import { ChangeNotices } from "../../../src/octocode/team/change-notice/notices.ts";
import type { ChangeNoticePorts, HeldPath } from "../../../src/octocode/team/change-notice/types.ts";
import { changeNoticePlan } from "../../../src/octocode/team/change-notice/plan.ts";
import { watchPool } from "../../../src/octocode/team/change-notice/watch-pool.ts";

/**
 * The suite drives the logic with events it emits itself: a write is made for real and the event the native watcher
 * would report is delivered at once, so what is checked (which change is told, when, to whom) does not depend on how fast
 * the operating system's file-event daemon is. One test at the end uses the real worker thread and only checks that an
 * event arrives.
 */
const NATIVE_MS = 20_000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("change notices for held paths", () => {
	let root: string;
	let stops: ChangeNotices[];
	const watches = new Map<number, { directory: string; recursive: boolean }>();
	let report: (report: DirWatchReport) => void = () => undefined;
	/** Delivers what the native watcher reports for a change of `file` to every watch that covers it. */
	function emit(file: string): void {
		for (const [id, { directory, recursive }] of watches) {
			const name = path.relative(directory, file);
			if (name.startsWith("..") || path.isAbsolute(name)) continue;
			if (!recursive && name.includes(path.sep)) continue;
			report({ type: "event", id, kind: "change", name });
		}
	}
	/** A write the watchers see. */
	function append(relative: string, text: string): void {
		const file = path.join(root, relative);
		fs.appendFileSync(file, text);
		emit(file);
	}
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "change-notice-")));
		fs.mkdirSync(path.join(root, "src"));
		fs.writeFileSync(path.join(root, "src/a.ts"), 'import { b } from "./b.ts";\n');
		fs.writeFileSync(path.join(root, "src/b.ts"), "export const b = 1;\n");
		fs.writeFileSync(path.join(root, "src/c.ts"), "export const c = 1;\n");
		stops = [];
		watches.clear();
		useDirWatchThread((deliver) => {
			report = deliver;
			return {
				post: (request) => {
					if (request.type === "watch")
						watches.set(request.id, { directory: request.directory, recursive: request.recursive });
					else if (request.type === "unwatch") watches.delete(request.id);
					else if (request.type === "closeAll") watches.clear();
					else if (request.type === "settle") deliver({ type: "settled", token: request.token });
				},
			};
		});
	});
	afterEach(() => {
		for (const notices of stops) notices.stop();
		closeDirWatchers();
		useDirWatchThread(undefined);
		fs.rmSync(root, { recursive: true, force: true });
	});

	function session(
		held: HeldPath[],
		edits: Array<{ path: string; agent: string; at: number }> = [],
		extra: Partial<ChangeNoticePorts> = {},
	) {
		const told: string[] = [];
		const quiet: boolean[] = [];
		const hooks: ChangeNotice[] = [];
		const notices = new ChangeNotices({
			workspace: () => root,
			self: () => "me",
			held: () => held,
			edits: () => edits,
			waiting: () => ({ agents: [], paths: [] }),
			plan: (facts) => changeNoticePlan(facts),
			deliver: (text, isQuiet) => void (told.push(text), quiet.push(isQuiet === true)),
			hook: async (notice) => void hooks.push(notice),
			related: () => true,
			...extra,
		});
		stops.push(notices);
		notices.refresh();
		return { notices, told, hooks, quiet };
	}

	it("tells another agent's change to a held file once, naming it, and fires the hook", async () => {
		const edits: Array<{ path: string; agent: string; at: number }> = [];
		const { notices, told, hooks } = session([{ path: "src/a.ts", item: "B12" }], edits);
		append("src/a.ts", "// theirs\n");
		edits.push({ path: "src/a.ts", agent: "swift-orca", at: Date.now() });
		await settle();
		notices.flush();
		await notices.idle();
		expect(told).toEqual(["Changed under you: src/a.ts (B12) by swift-orca. Act only if you edit these paths."]);
		expect(hooks.map((hook) => [hook.path, hook.actor, hook.relation, hook.item])).toEqual([
			["src/a.ts", "agent", "held", "B12"],
		]);
	});

	it("quotes the writer's recorded reason in the notice", async () => {
		const edits: Array<{ path: string; agent: string; at: number; reason?: string }> = [];
		const { notices, told } = session([{ path: "src/a.ts" }], edits);
		append("src/a.ts", "// theirs\n");
		edits.push({ path: "src/a.ts", agent: "swift-orca", at: Date.now(), reason: "fix the retry" });
		await settle();
		notices.flush();
		expect(told).toEqual([
			'Changed under you: src/a.ts by swift-orca ("fix the retry"). Act only if you edit these paths.',
		]);
	});

	it("names a change no agent recorded as the user's or another process's", async () => {
		const { notices, told } = session([{ path: "src/a.ts" }]);
		append("src/a.ts", "// editor\n");
		await settle();
		notices.flush();
		expect(told).toEqual([
			"Changed under you: src/a.ts by the user or another process. Act only if you edit these paths.",
		]);
	});

	it("names an edit by one of the session's own children as its child's", async () => {
		const edits: Array<{ path: string; agent: string; at: number; reason?: string }> = [];
		const { notices, told } = session([{ path: "src/a.ts" }], edits, { children: () => ["swift-orca"] });
		append("src/a.ts", "// child\n");
		edits.push({ path: "src/a.ts", agent: "swift-orca", at: Date.now(), reason: "fix the retry" });
		await settle();
		notices.flush();
		expect(told).toEqual([
			'Changed under you: src/a.ts by your child swift-orca ("fix the retry"). Act only if you edit these paths.',
		]);
	});

	it("does not call an unrecorded change the user's while the session has live children", async () => {
		const { notices, told } = session([{ path: "src/a.ts" }], [], { children: () => ["swift-orca"] });
		append("src/a.ts", "// a child's command\n");
		await settle();
		notices.flush();
		expect(told).toEqual([
			"Changed under you: src/a.ts by your children or another process. Act only if you edit these paths.",
		]);
	});

	it("queues a self-explained or related notice for the next turn and tells an unexplained change now", async () => {
		const edits: Array<{ path: string; agent: string; at: number; reason?: string }> = [];
		const explained = session([{ path: "src/a.ts" }], edits);
		append("src/a.ts", "// theirs\n");
		edits.push({ path: "src/a.ts", agent: "swift-orca", at: Date.now(), reason: "fix the retry" });
		await settle();
		explained.notices.flush();
		const related = session([{ path: "src/c.ts" }]);
		append("src/b.ts", "// beside\n");
		await settle();
		related.notices.flush();
		const unexplained = session([{ path: "src/a.ts" }]);
		append("src/a.ts", "// editor\n");
		await settle();
		unexplained.notices.flush();
		expect([explained.quiet, related.quiet, unexplained.quiet]).toEqual([[true], [true], [false]]);
	});

	it("never tells the session's own write", async () => {
		const { notices, told } = session([{ path: "src/a.ts" }]);
		const ended = notices.writeStarted([path.join(root, "src/a.ts")]);
		append("src/a.ts", "// mine\n");
		await settle();
		ended();
		notices.flush();
		expect(told).toEqual([]);
	});

	it("tells an outside change made while its own write targets another path", async () => {
		const { notices, told } = session([{ path: "src/a.ts" }]);
		const ended = notices.writeStarted([path.join(root, "src/c.ts")]);
		append("src/a.ts", "// user\n");
		await settle();
		ended();
		notices.flush();
		expect(told).toEqual([
			"Changed under you: src/a.ts by the user or another process. Act only if you edit these paths.",
		]);
	});

	it("tells a burst once and defers a change inside the 60 s window", async () => {
		// Time is the clock the rule reads: a change is later than the notice only if the clock moved between them.
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		try {
			const { notices, told } = session([{ path: "src/a.ts" }]);
			for (const line of ["1", "2", "3"]) append("src/a.ts", `${line}\n`);
			await settle();
			notices.flush();
			await notices.idle();
			// Past the tail in which a change still counts as the notice hook's own write.
			vi.advanceTimersByTime(5000);
			append("src/a.ts", "4\n");
			await settle();
			const second = notices.flush();
			expect(told).toHaveLength(1);
			expect(second?.deferred.map((event) => event.path)).toEqual(["src/a.ts"]);
			expect(second?.dueMs).toBeGreaterThan(Date.now() + 50_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives a change beside or imported by a held file one lower-priority line", async () => {
		const { notices, told, hooks } = session([{ path: "src/a.ts" }]);
		append("src/b.ts", "export const more = 2;\n");
		append("src/c.ts", "export const more = 2;\n");
		await settle();
		notices.flush();
		await notices.idle();
		expect(told).toEqual([
			"Related change: src/b.ts (import of src/a.ts) by the user or another process; src/c.ts (beside src/a.ts) by the user or another process. Act only if you edit these paths.",
		]);
		expect(hooks.map((hook) => hook.relation)).toEqual(["import", "parent"]);
	});

	it("stays quiet while the session waits on the path", async () => {
		const { notices, told } = session([{ path: "src/a.ts" }], [], {
			waiting: () => ({ agents: [], paths: ["src/a.ts"] }),
		});
		append("src/a.ts", "// theirs\n");
		await settle();
		notices.flush();
		expect(told).toEqual([]);
	});

	it("does not notice what its own hook writes", async () => {
		let wrote = false;
		const { notices, told } = session([{ path: "src/a.ts" }], [], {
			hook: async () => {
				if (wrote) return;
				wrote = true;
				append("src/a.ts", "// hook\n");
				await settle();
			},
		});
		append("src/a.ts", "// editor\n");
		await settle();
		notices.flush();
		await notices.idle();
		await settle();
		const after = notices.flush();
		expect(told).toHaveLength(1);
		expect(after?.notices ?? []).toEqual([]);
		expect(after?.deferred ?? []).toEqual([]);
	});

	describe("noise under a held folder", () => {
		const write = (relative: string, text = "x\n") => {
			const file = path.join(root, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
			emit(file);
		};

		it("does not tell gitignored build output or editor and atomic-write temp files", async () => {
			fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n*.generated.ts\n");
			fs.mkdirSync(path.join(root, "src/dist"), { recursive: true });
			const { notices, told } = session([{ path: "src/", item: "B1" }]);
			write("src/dist/a.js");
			write("src/x.generated.ts");
			write("src/.!1234!x.ts");
			write("src/.octocode-1-ab.tmp");
			write("src/.octocode-1-ab.lock");
			write("src/.octocode-3f9a.lock.owner");
			write("src/x.ts.swp");
			write("src/notes.md~");
			write("src/jobs.lock.owner.pending-9");
			await settle();
			notices.flush();
			expect(told).toEqual([]);
			write("src/real.ts");
			await settle();
			notices.flush();
			expect(told.join("\n")).toContain("src/real.ts");
		});

		it("does not tell a removed gitignored directory", async () => {
			fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
			fs.mkdirSync(path.join(root, "src/dist"));
			const { notices, told } = session([{ path: "src/" }]);
			fs.rmSync(path.join(root, "src/dist"), { recursive: true });
			emit(path.join(root, "src/dist"));
			await settle();
			notices.flush();
			expect(told).toEqual([]);
		});

		it("tells a burst of 300 files in one folder as one line with the count", async () => {
			const { notices, told } = session([{ path: "src/", item: "B1" }]);
			for (let i = 0; i < 300; i++) write(`src/gen/f${i}.ts`);
			await settle();
			notices.flush();
			expect(told).toHaveLength(1);
			expect(told[0]!.split("\n")).toHaveLength(1);
			expect(told[0]).toContain("src/gen/");
			expect(told[0]).toMatch(/300 files/);
			expect(told[0]!.length).toBeLessThan(400);
		});

		it("names a held file's item and a file outside the item's paths none", async () => {
			const { notices, told } = session([
				{ path: "src/a.ts", item: "B1" },
				{ path: "docs/", item: "B2" },
			]);
			write("src/a.ts", "y\n");
			write("src/c.ts", "y\n");
			await settle();
			notices.flush();
			const text = told.join("\n");
			expect(text).toContain("src/a.ts (B1)");
			expect(text).not.toContain("B2");
			expect(text).not.toMatch(/src\/c\.ts \(B/);
		});
	});

	it("shares one directory watcher between sessions of the process", () => {
		const before = watchPool.size;
		session([{ path: "src/c.ts" }], [], { related: () => false });
		session([{ path: "src/c.ts" }], [], { related: () => false });
		expect(watchPool.size - before).toBe(1);
		for (const notices of stops.splice(0)) notices.stop();
		expect(watchPool.size).toBe(before);
	});

	it("keeps one native watcher per directory however often sessions refresh, stop and start again", () => {
		const opened = new Map<string, number>();
		const driven = report;
		useDirWatchThread((deliver) => {
			report = deliver;
			return {
				post: (request) => {
					if (request.type === "watch") {
						opened.set(request.directory, (opened.get(request.directory) ?? 0) + 1);
						watches.set(request.id, { directory: request.directory, recursive: request.recursive });
					} else if (request.type === "unwatch") watches.delete(request.id);
				},
			};
		});
		for (let round = 0; round < 5; round++) {
			const sessions = Array.from({ length: 6 }, () => session([{ path: "src/a.ts" }]));
			for (const { notices } of sessions) for (let tick = 0; tick < 30; tick++) notices.refresh();
			for (const notices of stops.splice(0)) notices.stop();
		}
		report = driven;
		// 6 sessions x 30 refreshes x 5 rounds, each stopped: every folder was opened once.
		expect(opened.has(path.join(root, "src"))).toBe(true);
		for (const [directory, count] of opened) expect(count, directory).toBe(1);
		expect(watchPool.size).toBe(0);
	});

	it(
		"receives a real change from the operating system (smoke: only that an event arrives)",
		async () => {
			useDirWatchThread(undefined);
			const { notices, told } = session([{ path: "src/a.ts" }]);
			await dirWatchersArmed();
			fs.appendFileSync(path.join(root, "src/a.ts"), "// real\n");
			await vi.waitFor(
				() => {
					notices.flush();
					expect(told).not.toEqual([]);
				},
				{ timeout: NATIVE_MS, interval: 100 },
			);
		},
		NATIVE_MS + 5000,
	);
});
