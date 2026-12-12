import type { ChangeNoticePorts, HeldPath, OwnTargets } from "./types.ts";
import { FileState, type Signature, pathIsDir, trackFolder } from "./file-state.ts";

import path from "node:path";
import type {
	ChangeEvent,
	ChangeNotice,
	ChangeNoticePlan,
	ChangeRelation,
} from "@octocodeai/octocode-contracts/change-notice";
import { directImports } from "./imports.ts";
import { renderPlan, selfExplained } from "./render.ts";
import { type DirEvent, type NativeDirWatch, openDirWatch } from "./watch-pool.ts";

/** At most one notice per file in this window. */
const DEBOUNCE_MS = 60_000;
/** Related changes named per line; the rest are counted. */
const MAX_RELATED = 5;
/** Directories one session watches; past that the rest are not watched. */
const MAX_ROOTS = 32;
/** Changes buffered between flushes; past that the oldest go. */
const MAX_BUFFERED = 1000;
/** An edit-log row this close before the change on disk names its writer (the row lands after the tool ends). */
const WRITER_SLACK_MS = 10_000;
/** A change this soon after one of the session's writing tools ended is its own when nobody else recorded it. */
const OWN_TAIL_MS = 2_000;
/** Completed writes kept between flushes. Live writes retain ownership until they finish. */
const MAX_OWN_WINDOWS = 256;
/** Agent edits elsewhere read per flush for an import of a held file. */
const MAX_IMPORTER_READS = 20;

const slash = (file: string) => file.split(path.sep).join("/");

interface OwnWindow {
	start: number;
	end: number;
	targets: OwnTargets;
}

/** One session's change notices: watches what it holds through the shared pool, buffers changes, flushes per turn. */
export class ChangeNotices {
	private readonly ports: ChangeNoticePorts;
	private readonly now: () => number;
	/** The session's one native watcher (filtering and settling run in Rust) and the folders it watches, with their depth. */
	private watcher: NativeDirWatch | undefined;
	private heldPaths = new Set<string>();
	private watchedRoot: string | undefined;
	private watchGeneration = 0;
	private watched = new Map<string, boolean>();
	private files = new Map<string, HeldPath>();
	private dirs = new Map<string, HeldPath>();
	private imports = new Map<string, string>();
	private parents = new Map<string, string>();
	private buffer: ChangeEvent[] = [];
	private deferred: ChangeEvent[] = [];
	private lastNotified: Record<string, number> = {};
	private state = new FileState();
	/** When the session's own writes ran and what each targets; an open one ends at Infinity. */
	private ownWindows: OwnWindow[] = [];
	private lastFlush: number;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running = false;

	constructor(ports: ChangeNoticePorts) {
		this.ports = ports;
		this.now = ports.now ?? Date.now;
		this.lastFlush = this.now();
	}

	/** Rereads what the session holds and watches it: held files' folders, held folders at every depth, imports' folders. */
	refresh(): void {
		const root = this.ports.workspace();
		if (this.watchedRoot && this.watchedRoot !== root) this.stop();
		this.watchedRoot = root;
		const held = root ? this.ports.held() : [];
		this.files = new Map();
		this.dirs = new Map();
		this.imports = new Map();
		this.parents = new Map();
		this.state.begin();
		const wanted = new Map<string, boolean>();
		for (const entry of held) {
			const absolute = path.resolve(root!, entry.path);
			const isDir = entry.path.endsWith("/") || pathIsDir(absolute);
			const shown = { ...entry, path: entry.path.replace(/\/+$/, "") || "." };
			if (isDir) {
				this.dirs.set(absolute, shown);
				wanted.set(absolute, true);
				continue;
			}
			this.files.set(absolute, shown);
			this.state.track(absolute);
			if (!this.parents.has(path.dirname(absolute)) && this.ports.related())
				trackFolder(path.dirname(absolute), (file) => this.state.track(file));
			this.parents.set(path.dirname(absolute), shown.path);
			if (!wanted.has(path.dirname(absolute))) wanted.set(path.dirname(absolute), false);
			if (!this.ports.related()) continue;
			for (const target of directImports(absolute)) {
				if (!this.imports.has(target)) this.imports.set(target, shown.path);
				this.state.track(target);
				if (!wanted.has(path.dirname(target))) wanted.set(path.dirname(target), false);
			}
		}
		this.state.prune((file) => this.ports.related() && this.parents.has(path.dirname(file)));
		this.heldPaths = new Set([...this.files.values(), ...this.dirs.values()].map((entry) => entry.path));
		if (!root || wanted.size === 0) return this.stop();
		this.buffer = this.buffer.filter((event) => this.heldPaths.has(event.heldPath));
		this.deferred = this.deferred.filter((event) => this.heldPaths.has(event.heldPath));
		if (!this.deferred.length) this.arm(undefined);
		const keep = [...wanted].slice(0, MAX_ROOTS);
		if (!this.watcher) {
			const generation = ++this.watchGeneration;
			this.watcher = (this.ports.watcher ?? openDirWatch)(root, (events) => {
				// A native callback queued before stop can arrive in a different session.
				if (this.watchGeneration === generation) for (const event of events) this.saw(event);
			});
		}
		for (const [dir, recursive] of this.watched)
			if (!keep.some(([want, deep]) => want === dir && deep === recursive)) {
				this.watcher.unwatch(dir);
				this.watched.delete(dir);
			}
		// A held file is never noise: the native filter is told which ones.
		this.watcher.setHeld([...this.files.keys()]);
		for (const [dir, recursive] of keep) {
			if (this.watched.has(dir)) continue;
			try {
				this.watcher.watch(dir, recursive);
				this.watched.set(dir, recursive);
			} catch {
				// A folder that does not exist (yet) has nothing to watch; the next refresh tries again.
			}
		}
	}

	/**
	 * One of the session's writes started. A writer-less change to one of its paths while it runs is its own; one while its
	 * `PathChanged` hook runs too (the loop guard); one while a command with unknown targets runs is told, marked with
	 * that command, since it may be the command's or someone else's. Returns the call that ends it.
	 */
	writeStarted(targets: OwnTargets): () => void {
		const window: OwnWindow = { start: this.now(), end: Infinity, targets };
		this.ownWindows.push(window);

		return () => {
			if (window.end !== Infinity) return;
			window.end = this.now();
			if (this.ownWindows.length > MAX_OWN_WINDOWS) {
				const completed = this.ownWindows.filter((w) => w.end !== Infinity);
				if (completed.length > MAX_OWN_WINDOWS) this.ownWindows.splice(this.ownWindows.indexOf(completed[0]), 1);
			}
		};
	}

	/**
	 * The session's writes running at `at`, for the Rust rule to match against the path. A stat's mtime is exact; a
	 * watcher's delivery time lags the write, so it gets `OWN_TAIL_MS` past each window.
	 */
	private ownAt(
		root: string,
		at: number,
		exact: boolean,
	): Pick<ChangeEvent, "ownInFlight" | "ownTargets" | "ownUnconfined" | "ownCommand" | "ownHook"> {
		const tail = exact ? 0 : OWN_TAIL_MS;
		const running = this.ownWindows.filter((window) => at >= window.start && at <= window.end + tail);
		if (running.length === 0) return { ownInFlight: false };
		const targets = new Set<string>();
		let command: string | undefined;
		let hook = false;
		for (const { targets: own } of running) {
			if (own === "hook") hook = true;
			else if ("command" in own) command ??= own.command;
			else
				for (const target of own) {
					const relative = slash(path.relative(root, target.replace(/\/+$/, "")));
					if (relative && !relative.startsWith("..")) targets.add(target.endsWith("/") ? `${relative}/` : relative);
				}
		}
		return {
			ownInFlight: true,
			...(targets.size > 0 ? { ownTargets: [...targets] } : {}),
			...(command !== undefined ? { ownUnconfined: true, ownCommand: command } : {}),
			...(hook ? { ownHook: true } : {}),
		};
	}

	/** The agent's run started or settled: a deferred notice due while it is idle is flushed by its timer. */
	setRunning(running: boolean): void {
		this.running = running;
	}

	private relation(file: string): { relation: ChangeRelation; held: HeldPath } | undefined {
		const own = this.files.get(file);
		if (own) return { relation: "held", held: own };
		for (const [dir, entry] of this.dirs)
			if (file.startsWith(`${dir}${path.sep}`)) return { relation: "held", held: entry };
		const imported = this.imports.get(file);
		if (imported) return { relation: "import", held: { path: imported } };
		const beside = this.ports.related() ? this.parents.get(path.dirname(file)) : undefined;
		return beside ? { relation: "parent", held: { path: beside } } : undefined;
	}

	private saw(event: DirEvent, scanned?: Signature): void {
		const root = this.ports.workspace();
		const found = root ? this.relation(event.file) : undefined;
		if (!root || !found) return;
		const wasMissing = this.state.observe(event, scanned, MAX_BUFFERED);
		const at = Math.max(0, Math.trunc(event.at));
		this.buffer.push({
			path: slash(path.relative(root, event.file)),
			kind: !event.exists ? "removed" : wasMissing ? "created" : "changed",
			atMs: at,
			relation: found.relation,
			heldPath: found.held.path,
			...(found.held.item ? { item: found.held.item } : {}),
			...this.ownAt(root, event.at, scanned !== undefined),
		});
		if (this.buffer.length > MAX_BUFFERED) this.buffer.splice(0, this.buffer.length - MAX_BUFFERED);
	}

	/** Changes by other agents to files outside the watched folders that import a held file. */
	private importers(root: string, self: string, edits: ReturnType<ChangeNoticePorts["edits"]>): ChangeEvent[] {
		if (!this.ports.related() || this.files.size === 0) return [];
		const seen = new Set(this.buffer.map((event) => event.path));
		const found: ChangeEvent[] = [];
		for (const edit of edits.filter((row) => row.agent !== self && !seen.has(row.path)).slice(0, MAX_IMPORTER_READS)) {
			const absolute = path.resolve(root, edit.path);
			if (this.relation(absolute)) continue;
			const target = directImports(absolute).find((file) => this.files.has(file));
			if (!target) continue;
			found.push({
				path: edit.path,
				kind: "changed",
				atMs: edit.at,
				relation: "import",
				heldPath: this.files.get(target)!.path,
				writer: edit.agent,
				ownInFlight: false,
			});
		}
		return found;
	}

	/**
	 * Puts the buffered changes to the Rust rule and tells the agent what it returns: one line for held paths, one for
	 * related ones, and starts the hooks without waiting for them. Deferred changes come back at their due time. Returns
	 * the plan, or undefined when nothing was buffered.
	 */
	flush(): ChangeNoticePlan | undefined {
		const root = this.ports.workspace();
		const self = this.ports.self() ?? "";
		const now = this.now();
		const since = this.lastFlush;
		this.lastFlush = now;
		if (!root || root !== this.watchedRoot || !this.heldPaths.size) return undefined;
		this.state.scan(this.now, (event, scanned) => this.saw(event, scanned));
		const pending = [...this.deferred, ...this.buffer];
		const oldest = Math.min(since, ...pending.map((event) => event.atMs));
		const edits = this.ports.edits(oldest - WRITER_SLACK_MS);
		const writers = new Map<string, (typeof edits)[number]>();
		for (const edit of edits) if (!writers.has(edit.path)) writers.set(edit.path, edit);
		const events = [
			...pending.map((event) => withWriter(event, writers.get(event.path))),
			...this.importers(
				root,
				self,
				edits.filter((row) => row.at > since),
			),
		];
		this.buffer = [];
		this.deferred = [];
		// Each change's ownership was decided when it was seen: windows before this flush are no longer needed.
		this.ownWindows = this.ownWindows.filter((window) => window.end + OWN_TAIL_MS >= now);
		if (events.length === 0) return undefined;
		const plan = this.ports.plan({
			nowMs: Math.trunc(now),
			self,
			debounceMs: DEBOUNCE_MS,
			maxRelated: MAX_RELATED,
			events,
			lastNotified: this.lastNotified,
			waiting: this.ports.waiting(),
		});
		this.lastNotified = plan.lastNotified;
		this.deferred = plan.deferred;
		this.arm(plan.dueMs);
		const reasons = writerReasons(edits);
		const children = new Set(this.ports.children?.());
		const text = renderPlan(plan, reasons, children);
		if (text) this.ports.deliver(text, selfExplained(plan, reasons, children));
		this.fireHooks([...plan.notices, ...plan.related]);
		return plan;
	}

	/** Settles when the hooks fired so far have ended. */
	idle(): Promise<void> {
		return this.hooks;
	}

	private hooks: Promise<void> = Promise.resolve();

	/** Runs the hooks in the background, in order; what they write meanwhile is the session's own. */
	private fireHooks(entries: ChangeNotice[]): void {
		const hook = this.ports.hook;
		if (!hook || entries.length === 0) return;
		// A hook is user code that answers a notice: a writer-less change while it runs is its own, so a notice never feeds itself.
		const generation = this.watchGeneration;
		this.hooks = this.hooks.then(async () => {
			if (generation !== this.watchGeneration) return;
			const ended = this.writeStarted("hook");
			try {
				for (const entry of entries) {
					if (generation !== this.watchGeneration) break;
					if (this.heldPaths.has(entry.heldPath)) await hook(entry);
				}
			} finally {
				ended();
			}
		});
	}

	private arm(dueMs: number | undefined): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		if (dueMs === undefined) return;
		// A running agent flushes at its next step; an idle one hears the deferred change when it is due.
		this.timer = setTimeout(
			() => {
				this.timer = undefined;
				if (!this.running) this.flush();
			},
			Math.max(0, dueMs - this.now()),
		);
		this.timer.unref?.();
	}

	private closeWatcher(): void {
		this.watchGeneration++;
		this.watcher?.stop();
		this.watcher = undefined;
		this.watched.clear();
	}

	/** Stops watching and drops what was buffered. */
	stop(): void {
		this.closeWatcher();
		this.watchedRoot = undefined;
		this.heldPaths.clear();
		this.ownWindows = [];
		this.files.clear();
		this.dirs.clear();
		this.parents.clear();
		this.imports.clear();
		this.state = new FileState();
		this.lastNotified = {};
		this.lastFlush = this.now();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.buffer = [];
		this.deferred = [];
	}
}

/** The event with the writer the edit log names: its newest row for the path no earlier than the change minus the slack. */
function withWriter(event: ChangeEvent, row?: ReturnType<ChangeNoticePorts["edits"]>[number]): ChangeEvent {
	return !event.writer && row && row.at >= event.atMs - WRITER_SLACK_MS ? { ...event, writer: row.agent } : event;
}

/** What the newest recorded writer of each path said its change was for. */
function writerReasons(edits: ReturnType<ChangeNoticePorts["edits"]>): Map<string, string> {
	const reasons = new Map<string, string>();
	for (const edit of edits) if (edit.reason && !reasons.has(edit.path)) reasons.set(edit.path, edit.reason);
	return reasons;
}
