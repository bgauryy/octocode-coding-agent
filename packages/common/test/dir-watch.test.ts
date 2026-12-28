import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
	activeDirWatchers,
	closeDirWatchers,
	DIR_WATCH_LINGER_MS,
	dirWatchersArmed,
	openDirWatchers,
	watchDirectory,
} from "../src/dir-watch.ts";
import { watchFileChanges } from "../src/watch-file.ts";

/** Native events arrive late when the FSEvents daemon is starved (seconds, here up to tens): a delivery is waited for this long. */
const DELIVERY_MS = 20_000;

let dir: string;
const requests: Array<{ type: string; id?: number }> = [];
let posts: MockInstance<Worker["postMessage"]> | undefined;
/** The worker thread that received the latest request. */
const thread = (): Worker | undefined => posts?.mock.contexts.at(-1) as Worker | undefined;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "dir-watch-"));
	requests.length = 0;
	const post = Worker.prototype.postMessage;
	posts = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, ...args: [unknown]) {
		requests.push(args[0] as { type: string; id?: number });
		return post.apply(this, args as never);
	});
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	closeDirWatchers();
	await dirWatchersArmed();
	fs.rmSync(dir, { recursive: true, force: true });
	// The worker answers after the closes it was sent, which take seconds when the FSEvents daemon is starved.
}, DELIVERY_MS);

const sent = (type: string) => requests.filter((request) => request.type === type).length;
/** Native watcher handles this thread holds, as Node counts them: the watchers live on the worker's thread, not here. */
const nativeHandles = (): number => process.getActiveResourcesInfo().filter((name) => name === "FSEvent").length;

describe("watchDirectory", () => {
	it("delivers shared events and failures in each subscriber's own context", async () => {
		const scope = new AsyncLocalStorage<string>();
		const seen: string[] = [];
		for (const name of ["parent", "worker"]) {
			scope.run(name, () =>
				watchDirectory(dir, () => seen.push("event " + scope.getStore()), {
					onError: () => seen.push("error " + scope.getStore()),
				}),
			);
		}
		const id = requests.find((request) => request.type === "watch")!.id;
		await dirWatchersArmed();
		scope.run("unrelated", () => {
			thread()!.emit("message", { type: "event", id, kind: "change", name: "task" });
			thread()!.emit("message", { type: "error", id });
		});
		expect(seen).toEqual(["event parent", "event worker", "error parent", "error worker"]);
	});

	it("holds no native watcher on this thread however many are open", async () => {
		const before = nativeHandles();
		const stops = Array.from({ length: 12 }, (_, i) => {
			const sub = path.join(dir, `d${i}`);
			fs.mkdirSync(sub);
			return watchDirectory(sub, () => undefined);
		});
		await dirWatchersArmed();
		expect(openDirWatchers()).toBe(12);
		expect(nativeHandles()).toBe(before);
		for (const stop of stops) stop();
	});

	it("shares one native watcher among many subscribers and cycles of subscribing", () => {
		const stops = Array.from({ length: 20 }, () => watchDirectory(dir, () => undefined));
		for (const stop of stops) stop();
		for (let cycle = 0; cycle < 50; cycle++) watchDirectory(dir, () => undefined)();
		expect(sent("watch")).toBe(1);
		expect(sent("unwatch")).toBe(0);
		expect(openDirWatchers()).toBe(1);
	});

	it("keeps a watcher the linger long, closes it once on the worker, and returns the count to zero", () => {
		vi.useFakeTimers();
		watchDirectory(dir, () => undefined)();
		vi.advanceTimersByTime(DIR_WATCH_LINGER_MS - 1);
		expect(openDirWatchers()).toBe(1);
		expect(sent("unwatch")).toBe(0);
		vi.advanceTimersByTime(1);
		expect(openDirWatchers()).toBe(0);
		expect(sent("unwatch")).toBe(1);
	});

	it("does not close a watcher a subscriber came back to", () => {
		vi.useFakeTimers();
		watchDirectory(dir, () => undefined)();
		const stop = watchDirectory(dir, () => undefined);
		vi.advanceTimersByTime(DIR_WATCH_LINGER_MS * 2);
		expect(openDirWatchers()).toBe(1);
		expect(sent("unwatch")).toBe(0);
		stop();
	});

	it("keeps recursive and flat watches of one directory apart, and bounds idle watchers", () => {
		watchDirectory(dir, () => undefined)();
		watchDirectory(dir, () => undefined, { recursive: process.platform !== "linux" })();
		expect(openDirWatchers()).toBe(process.platform === "linux" ? 1 : 2);
		const many = Array.from({ length: 40 }, (_, i) => {
			const sub = path.join(dir, `d${i}`);
			fs.mkdirSync(sub);
			return watchDirectory(sub, () => undefined);
		});
		for (const stop of many) stop();
		expect(openDirWatchers()).toBeLessThanOrEqual(16);
	});

	it(
		"delivers a change to every listener and isolates one that throws",
		async () => {
			const seen: string[] = [];
			const stops = [
				watchDirectory(dir, () => {
					throw new Error("boom");
				}),
				watchDirectory(dir, (_kind, name) => seen.push(`a:${name}`)),
				watchDirectory(dir, (_kind, name) => seen.push(`b:${name}`)),
			];
			await dirWatchersArmed();
			fs.writeFileSync(path.join(dir, "x.txt"), "1");
			await vi.waitFor(() => expect(seen).toEqual(expect.arrayContaining(["a:x.txt", "b:x.txt"])), {
				timeout: DELIVERY_MS,
			});
			for (const stop of stops) stop();
		},
		DELIVERY_MS + 5000,
	);

	it("throws for a directory that does not exist and holds nothing for it", () => {
		expect(() => watchDirectory(path.join(dir, "missing"), () => undefined)).toThrow(/ENOENT/);
		expect(openDirWatchers()).toBe(0);
	});

	it("counts watchers in use apart from idle ones", () => {
		const stop = watchDirectory(dir, () => undefined);
		expect(activeDirWatchers()).toBe(1);
		stop();
		expect(activeDirWatchers()).toBe(0);
		expect(openDirWatchers()).toBe(1);
	});

	it("tells each listener once when the watchers' thread dies, and starts a new one for the next watch", async () => {
		const errors: string[] = [];
		watchDirectory(dir, () => undefined, { onError: () => errors.push("a") });
		watchDirectory(dir, () => undefined, { onError: () => errors.push("b") });
		await dirWatchersArmed();
		const dying = thread();
		await dying?.terminate();
		await vi.waitFor(() => expect(errors).toEqual(["a", "b"]));
		expect(openDirWatchers()).toBe(0);
		const again: string[] = [];
		const stop = watchDirectory(dir, (_kind, name) => again.push(String(name)));
		await dirWatchersArmed();
		expect(thread()).not.toBe(dying);
		expect(openDirWatchers()).toBe(1);
		stop();
	});

	it("keeps this thread's event loop free while 40 watchers are closed", async () => {
		const stops = Array.from({ length: 40 }, (_, i) => {
			const sub = path.join(dir, `d${i}`);
			fs.mkdirSync(sub);
			return watchDirectory(sub, () => undefined);
		});
		await dirWatchersArmed();
		for (const stop of stops) stop();
		let worst = 0;
		let last = performance.now();
		const probe = setInterval(() => {
			const now = performance.now();
			worst = Math.max(worst, now - last - 10);
			last = now;
		}, 10);
		closeDirWatchers();
		await dirWatchersArmed();
		clearInterval(probe);
		expect(openDirWatchers()).toBe(0);
		expect(worst).toBeLessThan(100);
	}, 120_000);

	it("lets a process that watched a directory exit while its watcher lingers", () => {
		const source = new URL("../src/dir-watch.ts", import.meta.url).href;
		const script = path.join(dir, "probe.mjs");
		fs.writeFileSync(
			script,
			`import { watchDirectory } from ${JSON.stringify(source)};\nconst stop = watchDirectory(${JSON.stringify(dir)}, () => {});\nsetTimeout(stop, 200);\n`,
		);
		const run = spawnSync(process.execPath, [script], { timeout: 15_000 });
		expect(run.signal).toBeNull();
		expect(run.status).toBe(0);
	}, 30_000);
});

describe("watchFileChanges over the pool", () => {
	it("watches one directory once however many files and callers", () => {
		const stops = Array.from({ length: 12 }, (_, i) =>
			watchFileChanges(path.join(dir, `f${i % 3}.json`), () => undefined),
		);
		expect(sent("watch")).toBe(1);
		for (const stop of stops) stop();
		for (let i = 0; i < 30; i++) watchFileChanges(path.join(dir, "f0.json"), () => undefined)();
		expect(sent("watch")).toBe(1);
	});
});
