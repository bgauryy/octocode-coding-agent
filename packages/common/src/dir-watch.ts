import { bindToCurrentContext, inRootContext } from "./async-context.ts";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { DirWatchCommand, DirWatchReport, DirWatchRequest } from "./dir-watch-serve.ts";

/** A change under a watched directory: what happened, and the entry's name relative to it (null when the platform does not say). */
export type DirListener = (kind: fs.WatchEventType, name: string | null) => void;

export interface DirWatchOptions {
	/** Watch every depth below the directory (macOS and Windows; a recursive watch there is one FSEvents stream over the tree). */
	recursive?: boolean;
	/** Called once when the native watcher fails; the shared watcher is gone and the caller re-arms or polls. */
	onError?: () => void;
}

/** How long a watcher stays open after its last listener left, so a subscriber that comes right back finds it armed. */
export const DIR_WATCH_LINGER_MS = 30_000;
/** Most idle watchers kept: the oldest is closed when one more would pass this, so the pool stays bounded. */
const MAX_LINGERING = 16;

interface Entry {
	id: number;
	key: string;
	/** Each listener with its own error callback. */
	listeners: Map<DirListener, { notify: DirListener; onError?: () => void }>;
	closeTimer: ReturnType<typeof setTimeout> | undefined;
}

const entries = new Map<string, Entry>();
const byId = new Map<number, Entry>();
let nextId = 1;
/** What the pool needs of the thread that owns the native watchers. */
interface Thread {
	post(request: DirWatchRequest): void;
}
let worker: Thread | undefined;
let customThread: ((deliver: (report: DirWatchReport) => void, gone: () => void) => Thread) | undefined;
let nextToken = 1;
const settling = new Map<number, () => void>();

/**
 * Where the watchers' thread file is: beside this one, as TypeScript from source and as JavaScript in the build (the Node
 * bundle ships it as its own small file, as it does the database writer's).
 */
function workerUrl(): URL {
	return new URL(import.meta.url.endsWith(".ts") ? "./dir-watch-worker.ts" : "./dir-watch-worker.js", import.meta.url);
}

/** Runs the watchers through `start` instead of a worker thread, or through a worker again with undefined. For tests that drive or mock the native watcher; drops the current watchers. */
export function useDirWatchThread(start: typeof customThread): void {
	closeDirWatchers();
	worker = undefined;
	customThread = start;
}

function tell(listeners: Iterable<(() => void) | undefined>): void {
	for (const onError of listeners) {
		try {
			onError?.();
		} catch {
			// The failure is reported once; a throwing callback must not stop the others.
		}
	}
}

/** Drops an entry whose watcher is gone on the worker's side and tells each of its listeners once. */
function lose(entry: Entry): void {
	if (entry.closeTimer) clearTimeout(entry.closeTimer);
	entry.closeTimer = undefined;
	if (entries.get(entry.key) === entry) entries.delete(entry.key);
	byId.delete(entry.id);
	const failed = [...entry.listeners.values()].map((listener) => listener.onError);
	entry.listeners.clear();
	tell(failed);
}

function deliver(report: DirWatchReport): void {
	if (report.type === "settled") {
		settling.get(report.token)?.();
		settling.delete(report.token);
		return;
	}
	const entry = byId.get(report.id);
	if (!entry) return;
	if (report.type === "error") return lose(entry);
	for (const { notify } of Array.from(entry.listeners.values())) {
		try {
			notify(report.kind, report.name);
		} catch {
			// One listener's failure is not another's: the watcher keeps delivering.
		}
	}
}

/** The watchers' thread, started on first use and never kept alive for the process's sake. A thread that dies loses every watcher. */
function thread(): Thread {
	if (worker) return worker;
	let started: Thread | undefined;
	const gone = () => {
		if (worker !== started) return;
		worker = undefined;
		for (const entry of Array.from(byId.values())) lose(entry);
		for (const resolve of settling.values()) resolve();
		settling.clear();
	};
	if (customThread) started = customThread(deliver, gone);
	else {
		const child = inRootContext(() => new Worker(workerUrl(), { stdout: true, stderr: true }));
		child.on("message", deliver);
		child.on("error", gone);
		child.on("exit", gone);
		// After the listeners: adding a `message` listener refs the worker's port again, which kept the process alive.
		child.unref();
		started = { post: (request) => child.postMessage(request) };
	}
	worker = started;
	return started;
}

function send(request: DirWatchRequest): void {
	thread().post(request);
}

/** Ends an entry: the worker closes its watcher on its own thread. */
function close(entry: Entry): void {
	if (entry.closeTimer) clearTimeout(entry.closeTimer);
	entry.closeTimer = undefined;
	if (entries.get(entry.key) === entry) entries.delete(entry.key);
	byId.delete(entry.id);
	send({ type: "unwatch", id: entry.id } satisfies DirWatchCommand);
}

function evictOldestIdle(): void {
	const idle = [...entries.values()].filter((entry) => entry.listeners.size === 0);
	for (const entry of idle.slice(0, Math.max(0, idle.length - MAX_LINGERING))) close(entry);
}

function open(key: string, directory: string, recursive: boolean): Entry {
	const entry: Entry = { id: nextId++, key, listeners: new Map(), closeTimer: undefined };
	entries.set(key, entry);
	byId.set(entry.id, entry);
	try {
		send({ type: "watch", id: entry.id, directory, recursive } satisfies DirWatchCommand);
	} catch (error) {
		entries.delete(key);
		byId.delete(entry.id);
		throw error;
	}
	return entry;
}

/**
 * Calls `listener` for each change under `directory`, through one native watcher per directory and depth shared by every
 * subscriber in the process: a pooled agent adds a listener, not a watcher. The watchers live on a thread of their own
 * (`dir-watch-worker.ts`): opening and closing one blocks its thread on macOS while the FSEvents daemon answers, which
 * must never be the thread of a session. A watcher whose last listener left stays open for `DIR_WATCH_LINGER_MS`, so a
 * subscriber that comes right back finds it armed. Events begin once the thread has opened the watcher (`dirWatchersArmed`
 * resolves then); a watcher that cannot be opened or fails later reports through `onError`. A watcher never keeps the
 * process alive. Throws when `directory` does not exist. Returns the stop function.
 */
export function watchDirectory(directory: string, listener: DirListener, options: DirWatchOptions = {}): () => void {
	const recursive = options.recursive === true;
	const key = `${recursive ? "r" : "d"}:${path.resolve(directory)}`;
	const existing = entries.get(key);
	if (!existing) fs.statSync(directory);
	const entry = existing ?? open(key, directory, recursive);
	// A thread that answers at once (a test's) can report the failure before there is a listener to tell: refuse the watch.
	if (!byId.has(entry.id)) throw new Error(`Cannot watch ${directory}`);
	if (entry.closeTimer) clearTimeout(entry.closeTimer);
	entry.closeTimer = undefined;
	entry.listeners.set(listener, {
		notify: bindToCurrentContext(listener),
		onError: options.onError && bindToCurrentContext(options.onError),
	});
	return () => {
		if (!entry.listeners.delete(listener) || entry.listeners.size > 0) return;
		if (entries.get(key) !== entry) return;
		entry.closeTimer = inRootContext(() => setTimeout(close, DIR_WATCH_LINGER_MS, entry));
		entry.closeTimer.unref?.();
		evictOldestIdle();
	};
}

/** Resolves once the watchers' thread has carried out every subscribe and unsubscribe sent so far: events of what was written after this follow. */
export function dirWatchersArmed(): Promise<void> {
	if (!worker) return Promise.resolve();
	const token = nextToken++;
	return new Promise((resolve) => {
		settling.set(token, resolve);
		worker?.post({ type: "settle", token } satisfies DirWatchRequest);
	});
}

/** Watchers open now, idle ones included: what the pool holds of the operating system's. */
export function openDirWatchers(): number {
	return entries.size;
}

/** Watchers with at least one listener: the ones in use, not the idle ones the pool keeps open for a while. */
export function activeDirWatchers(): number {
	let active = 0;
	for (const entry of entries.values()) if (entry.listeners.size > 0) active++;
	return active;
}

/** Drops every listener and has the worker close every watcher, without waiting for it: process shutdown and tests. */
export function closeDirWatchers(): void {
	for (const entry of Array.from(entries.values())) {
		entry.listeners.clear();
		if (entry.closeTimer) clearTimeout(entry.closeTimer);
	}
	entries.clear();
	byId.clear();
	worker?.post({ type: "closeAll" } satisfies DirWatchCommand);
}
