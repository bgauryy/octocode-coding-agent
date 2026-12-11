import type { WarningEntry, WarningInput, WarningsSnapshot } from "@octocodeai/octocode-contracts";
import { isBackgroundSession } from "../../storage/runtime-paths.ts";

/** The most entries kept; past it the oldest resolved entry, else the least recently seen, is dropped. */
export const WARNING_LIMIT = 200;

/**
 * What needs the user's attention: one entry per cause, deduplicated by `id`. Reporters call `report` (a cause
 * is present) and `resolve` (it went away); the terminal summary, `/warnings` and the web page read `list`.
 *
 * Access: the process holds one registry (`getWarningRegistry`), created on first use, so a reporter at startup
 * needs no session or application port; each `ApplicationService` follows it (`ApplicationService.warnings`) and
 * announces changes to its views. The registry keeps nothing on disk: sources report again on every start or reload.
 */
export class WarningRegistry {
	private readonly entries = new Map<string, WarningEntry>();
	private readonly listeners = new Set<() => void>();
	private version = 0;
	private batchDepth = 0;
	private batchDirty = false;

	/** Adds the entry, or, when its `id` is known, updates its text and counts the repeat. Clears `resolved`. */
	report(input: WarningInput, now = Date.now()): WarningEntry {
		const previous = this.entries.get(input.id);
		const { resolved: _resolved, ...kept } = previous ?? { firstSeen: now, count: 0 };
		const entry: WarningEntry = {
			...kept,
			id: input.id,
			source: input.source,
			severity: input.severity,
			title: input.title,
			detail: [...input.detail],
			...(input.fix ? { fix: { ...input.fix } } : {}),
			firstSeen: previous?.firstSeen ?? now,
			lastSeen: now,
			count: (previous?.count ?? 0) + 1,
		};
		this.entries.delete(input.id);
		this.entries.set(input.id, entry);
		this.trim();
		this.changed();
		return { ...entry };
	}

	/** Marks the entry's cause gone; it stays listed (hidden by default). False when the id is unknown or already resolved. */
	resolve(id: string, now = Date.now()): boolean {
		const entry = this.entries.get(id);
		if (!entry || entry.resolved) return false;
		this.entries.set(id, { ...entry, resolved: true, lastSeen: now });
		this.changed();
		return true;
	}

	/** Drops entries (all by default, or those `keep` returns false for); false when none were removed. */
	clear(keep?: (entry: WarningEntry) => boolean): boolean {
		if (this.entries.size === 0) return false;
		if (!keep) {
			this.entries.clear();
			this.changed();
			return true;
		}
		let removed = false;
		for (const [id, entry] of this.entries) {
			if (!keep(entry)) {
				this.entries.delete(id);
				removed = true;
			}
		}
		if (removed) this.changed();
		return removed;
	}

	/** Defers listener notifications until `fn` finishes, firing once if anything changed. */
	batch<T>(fn: () => T): T {
		this.batchDepth++;
		try {
			return fn();
		} finally {
			this.batchDepth--;
			if (this.batchDepth === 0 && this.batchDirty) {
				this.batchDirty = false;
				this.notifyListeners();
			}
		}
	}

	/** Every entry, oldest report first, resolved ones included; copies. */
	list(): WarningEntry[] {
		return [...this.entries.values()].map((entry) => structuredClone(entry));
	}

	snapshot(): WarningsSnapshot {
		return { warnings: this.list(), revision: this.version };
	}

	/** Grows with each change. */
	get revision(): number {
		return this.version;
	}

	/** Calls `listener` after each change; returns the function that stops it. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private trim(): void {
		while (this.entries.size > WARNING_LIMIT) {
			const victim = [...this.entries.values()].find((entry) => entry.resolved) ?? this.entries.values().next().value;
			if (!victim) return;
			this.entries.delete(victim.id);
		}
	}

	private changed(): void {
		this.version++;
		if (this.batchDepth > 0) {
			this.batchDirty = true;
			return;
		}
		this.notifyListeners();
	}

	private notifyListeners(): void {
		for (const listener of Array.from(this.listeners)) {
			try {
				listener();
			} catch {
				// A failing listener must not stop the reporter or the other listeners.
			}
		}
	}
}

let shared: WarningRegistry | undefined;
let backgroundShared: WarningRegistry | undefined;

/** The process's registry; background subagents write to an isolated sink so they never pollute the foreground session. */
export function getWarningRegistry(): WarningRegistry {
	if (isBackgroundSession()) return (backgroundShared ??= new WarningRegistry());
	return (shared ??= new WarningRegistry());
}

/** Drops the shared registry (tests). */
export function resetWarningRegistry(): void {
	shared = undefined;
	backgroundShared = undefined;
}
