import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeNotice, ChangeNoticePlan } from "@octocodeai/octocode-contracts/change-notice";
import { ChangeNotices } from "../../../src/octocode/team/change-notice/notices.ts";
import { renderPlan } from "../../../src/octocode/team/change-notice/render.ts";
import type { ChangeNoticePorts, HeldPath } from "../../../src/octocode/team/change-notice/types.ts";
import { changeNoticePlan } from "../../../src/octocode/team/change-notice/plan.ts";
import {
	type DirEvent,
	type NativeDirWatch,
	openDirWatch,
} from "../../../src/octocode/team/change-notice/watch-pool.ts";

/**
 * The suite drives the logic with events it emits itself: a write is made for real and the event the native watcher
 * would report once Rust filtered and settled it is delivered at once, so what is checked (which change is told, when, to
 * whom) does not depend on the operating system's file-event daemon. Filtering (ignore rules, temp files) is Rust's
 * and tested there. One test at the end uses the real addon and only checks that an event arrives.
 */
const NATIVE_MS = 20_000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("change notices for held paths", () => {
	let root: string;
	let stops: ChangeNotices[];
	interface FakeWatch {
		dirs: Map<string, boolean>;
		held: string[];
		stopped: boolean;
		onEvents: (events: DirEvent[]) => void;
	}
	const fakes: FakeWatch[] = [];
	const opened = new Map<string, number>();
	const fakeWatcher = (_root: string, onEvents: (events: DirEvent[]) => void): NativeDirWatch => {
		const fake: FakeWatch = { dirs: new Map(), held: [], stopped: false, onEvents };
		fakes.push(fake);
		return {
			watch: (dir, recursive) => {
				if (!fs.existsSync(dir)) throw new Error("ENOENT");
				opened.set(dir, (opened.get(dir) ?? 0) + 1);
				fake.dirs.set(dir, recursive);
			},
			unwatch: (dir) => void fake.dirs.delete(dir),
			setHeld: (files) => void (fake.held = files),
			stop: () => void (fake.stopped = true),
		};
	};
	/** Delivers what the native watcher reports for a change of `file` to every watch that covers it. */
	function emit(file: string): void {
		for (const fake of fakes) {
			for (const [directory, recursive] of fake.dirs) {
				const name = path.relative(directory, file);
				if (name.startsWith("..") || path.isAbsolute(name)) continue;
				if (!recursive && name.includes(path.sep)) continue;
				fake.onEvents([{ file, exists: fs.existsSync(file), at: Date.now() }]);
				break;
			}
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
		fakes.length = 0;
		opened.clear();
	});
	afterEach(() => {
		for (const notices of stops) notices.stop();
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
			watcher: fakeWatcher,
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

	it("keeps live ownership when a hundred writes are running and newer writes finish first", () => {
		const { notices, told } = session([{ path: "src/a.ts" }]);
		const first = notices.writeStarted([path.join(root, "src/a.ts")]);
		const others = Array.from({ length: 99 }, () => notices.writeStarted([path.join(root, "src/b.ts")]));
		for (const finish of others) finish();
		append("src/a.ts", "mine");
		first();
		notices.flush();
		expect(told).toEqual([]);
	});

	it("reports an outside change when a buffered own edit was followed by a silent write", () => {
		const file = path.join(root, "src/a.ts");
		let clock = Date.now();
		const { notices, told } = session([{ path: "src/a.ts" }], [], { now: () => clock });
		const finish = notices.writeStarted([file]);
		fs.appendFileSync(file, "mine");
		fakes[0].onEvents([{ file, exists: true, at: clock }]);
		finish();
		clock += 5000;
		fs.appendFileSync(file, "theirs");
		fs.utimesSync(file, clock / 1000, clock / 1000);
		notices.flush();
		expect(told).toHaveLength(1);
		expect(notices.flush()).toBeUndefined();
	});

	it("classifies a reserved file created during a watcher outage on the first scan", () => {
		const { notices } = session([{ path: "src/new.ts" }]);
		fs.writeFileSync(path.join(root, "src/new.ts"), "created");
		notices.refresh();
		expect(notices.flush()?.notices).toMatchObject([{ path: "src/new.ts", kind: "created" }]);
	});

	it("reports a silent sibling deletion once and retires its scan entry", () => {
		const { notices } = session([{ path: "src/a.ts" }]);
		const file = path.join(root, "src/c.ts");
		fs.unlinkSync(file);
		notices.refresh();
		expect(notices.flush()?.related).toMatchObject([{ path: "src/c.ts", kind: "removed" }]);
		notices.refresh();
		const stat = vi.spyOn(fs, "statSync");
		try {
			notices.flush();
			expect(stat.mock.calls.some(([name]) => name === file)).toBe(false);
		} finally {
			stat.mockRestore();
		}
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

		it("tells a burst of 300 files in one folder as one line with the count", async () => {
			const { notices, told } = session([{ path: "src/", item: "B1" }]);
			for (let i = 0; i < 300; i++) write(`src/gen/f${i}.ts`);
			await settle();
			notices.flush();
			expect(told).toHaveLength(1);
			expect(told[0].split("\n")).toHaveLength(1);
			expect(told[0]).toContain("src/gen/");
			expect(told[0]).toMatch(/300 files/);
			expect(told[0].length).toBeLessThan(400);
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

	it("drops buffered events and queued hooks after a release", async () => {
		const held = [{ path: "src/a.ts" }];
		const { notices, told, hooks } = session(held);
		append("src/a.ts", "x");
		held.pop();
		notices.refresh();
		notices.flush();
		expect(told).toEqual([]);
		held.push({ path: "src/a.ts" });
		notices.refresh();
		append("src/a.ts", "y");
		notices.flush();
		expect(told).toHaveLength(1);
		held.pop();
		notices.refresh();
		await notices.idle();
		expect(hooks).toEqual([]);
	});

	it("does not run a queued hook or keep an old write window after session shutdown", async () => {
		const { notices, hooks, told } = session([{ path: "src/a.ts" }]);
		append("src/a.ts", "first");
		notices.flush();
		notices.stop();
		notices.refresh();
		append("src/a.ts", "second");
		notices.flush();
		await notices.idle();
		expect(told).toHaveLength(2);
		expect(hooks).toHaveLength(1);
	});

	it("keeps only changes to paths still held after a partial release", () => {
		const held = [{ path: "src/a.ts" }, { path: "src/c.ts" }];
		const { notices, told } = session(held, [], { related: () => false });
		append("src/a.ts", "a");
		append("src/c.ts", "c");
		held.pop();
		notices.refresh();
		notices.flush();
		expect(told.join(" ")).toContain("src/a.ts");
		expect(told.join(" ")).not.toContain("src/c.ts");
	});

	it("releases an idle watcher and ignores queued events after the same file is reacquired", () => {
		const held: HeldPath[] = [];
		const { notices, told } = session(held);
		expect(fakes).toHaveLength(0);
		held.push({ path: "src/a.ts" });
		notices.refresh();
		held.pop();
		notices.refresh();
		expect(fakes[0].stopped).toBe(true);
		held.push({ path: "src/a.ts" });
		notices.refresh();
		const event = { file: path.join(root, "src/a.ts"), at: Date.now(), exists: true };
		fakes[0].onEvents([event]);
		expect(notices.flush()).toBeUndefined();
		fakes[1].onEvents([event]);
		notices.flush();
		expect(told).toHaveLength(1);
	});

	it("reopens the native filter and discards buffered changes when the workspace changes", () => {
		let workspace = root;
		const { notices, told } = session([{ path: "src/a.ts" }], [], { workspace: () => workspace });
		append("src/a.ts", "// old workspace\n");
		workspace = path.join(root, "next");
		fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
		notices.refresh();
		expect(fakes[0].stopped).toBe(true);
		expect(fakes[1].held).toEqual([path.join(workspace, "src/a.ts")]);
		expect(notices.flush()).toBeUndefined();
		expect(told).toEqual([]);
	});

	it("watches each folder once however often the session refreshes, and stops with it", () => {
		const { notices } = session([{ path: "src/a.ts" }]);
		for (let tick = 0; tick < 30; tick++) notices.refresh();
		expect(opened.get(path.join(root, "src"))).toBe(1);
		expect(fakes).toHaveLength(1);
		expect(fakes[0].held).toEqual([path.join(root, "src/a.ts")]);
		notices.stop();
		expect(fakes[0].stopped).toBe(true);
	});

	it(
		"receives a real change from the operating system (smoke: only that an event arrives)",
		async () => {
			const { notices, told } = session([{ path: "src/a.ts" }], [], { watcher: openDirWatch });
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

	describe("burst coalescing in renderPlan", () => {
		const planOf = (notices: ChangeNotice[]): ChangeNoticePlan => ({
			notices,
			related: [],
			moreRelated: 0,
			deferred: [],
			lastNotified: {},
		});

		it("deduplicates duplicate paths in one plan, keeping the latest event", () => {
			const text = renderPlan(
				planOf([
					{
						path: "src/a.ts",
						kind: "created",
						actor: "outside",
						agents: [],
						relation: "held",
						heldPath: "src/a.ts",
						atMs: 100,
					},
					{
						path: "src/a.ts",
						kind: "changed",
						actor: "outside",
						agents: [],
						relation: "held",
						heldPath: "src/a.ts",
						atMs: 200,
					},
				]),
			);
			expect(text).toBe(
				"Changed under you: src/a.ts by the user or another process. Act only if you edit these paths.",
			);
		});

		it("collapses individually held files in the same folder during a formatter burst", () => {
			const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"];
			const text = renderPlan(
				planOf(
					files.map((file, i) => ({
						path: file,
						kind: "changed" as const,
						actor: "outside" as const,
						agents: [],
						relation: "held" as const,
						heldPath: file,
						atMs: 100 + i,
						during: "yarn oxfmt",
					})),
				),
			);
			expect(text).toBe(
				"Changed under you: src/ (5 files changed) by the user or another process, while your `yarn oxfmt` ran (did it write this? if not, someone else did). Act only if you edit these paths.",
			);
		});

		it("coalesces a multi-folder formatter burst into one clause with a single command attribution", () => {
			const files = ["a/1.ts", "b/2.ts", "c/3.ts", "d/4.ts", "e/5.ts"];
			const text = renderPlan(
				planOf(
					files.map((file, i) => ({
						path: file,
						kind: "changed" as const,
						actor: "outside" as const,
						agents: [],
						relation: "held" as const,
						heldPath: file,
						atMs: 100 + i,
						during: "yarn oxfmt",
					})),
				),
			);
			expect(text).toBe(
				"Changed under you: a/1.ts, b/2.ts, c/3.ts (+2 more) by the user or another process, while your `yarn oxfmt` ran (did it write this? if not, someone else did). Act only if you edit these paths.",
			);
		});

		it("coalesces multi-folder codegen bursts into one summary sharing the command tag", () => {
			const mk = (dir: string, count: number) =>
				Array.from({ length: count }, (_, i) => ({
					path: `${dir}/f${i}.ts`,
					kind: "changed" as const,
					actor: "outside" as const,
					agents: [],
					relation: "held" as const,
					heldPath: dir,
					atMs: 100 + i,
					during: "generate:workspace",
				}));
			const text = renderPlan(planOf([...mk("src/gen", 5), ...mk("pkg/gen", 4)]));
			expect(text).toBe(
				"Changed under you: src/gen/ (5 files changed), pkg/gen/ (4 files changed) by the user or another process, while your `generate:workspace` ran (did it write this? if not, someone else did). Act only if you edit these paths.",
			);
		});
	});
});
