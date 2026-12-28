/**
 * How many sessions listed and loaded each skill, per day and canonical `SKILL.md` path, in the `skills` map of the
 * usage file (`usage-counts.ts` describes the file, its lock and its failure rules).
 */

import fs from "node:fs";
import { processLifetime } from "./process-lifetime.ts";
import { dayKey, load, MAX_PENDING, oldestSkillDay, type SkillCounts, update } from "./usage-file.ts";

/** A skill counts as unused only once this many sessions listed it and none loaded it. */
export const SKILL_MIN_LISTED = 20;
/** Session keys a skill recorder remembers; past it the oldest are forgotten (a repeat then counts again). */
const MAX_SKILL_KEYS = 4096;

/** The path counts are keyed by: the real path of a `SKILL.md`, else the path as given. */
export function canonicalSkillPath(file: string): string {
	try {
		return fs.realpathSync(file);
	} catch {
		return file;
	}
}

/**
 * Sessions that listed or loaded each skill over the retained days (`SKILL_RETENTION_DAYS`), by canonical `SKILL.md`
 * path. Empty when there is no data; a file from an older version or a malformed one has none.
 */
export function skillUsage(file: string, now: number = Date.now()): Map<string, SkillCounts> {
	const oldest = oldestSkillDay(now);
	const total = new Map<string, SkillCounts>();
	for (const [day, files] of Object.entries(load(file).skills)) {
		if (day < oldest) continue;
		for (const [name, counts] of Object.entries(files)) {
			const sum = total.get(name) ?? { listed: 0, loaded: 0 };
			sum.listed += counts.listed;
			sum.loaded += counts.loaded;
			total.set(name, sum);
		}
	}
	return total;
}

/**
 * Counts the sessions that list or load each skill, in the usage file's own `skills` map. A session counts a skill once
 * per kind, whichever site loads it; each update merges into the file under its lock. Never throws.
 */
export class SkillUseRecorder {
	readonly #file: () => string;
	#seen = new Set<string>();
	#releaseRetry: (() => void) | undefined;
	#pending: Array<{ day: string; kind: "listed" | "loaded"; path: string }> = [];

	constructor(file: () => string) {
		this.#file = file;
	}

	record(kind: "listed" | "loaded", sessionId: string, files: Iterable<string>, now: number = Date.now()): void {
		for (const file of files) {
			const key = `${sessionId}\0${kind}\0${canonicalSkillPath(file)}`;
			if (this.#seen.has(key)) continue;
			if (this.#seen.size >= MAX_SKILL_KEYS) this.#seen.delete(this.#seen.values().next().value as string);
			this.#seen.add(key);
			this.#pending.push({ day: dayKey(now), kind, path: key.split("\0")[2] });
		}
		this.#flush(now);
	}

	#flush(now: number): void {
		if (this.#pending.length === 0) return;
		const bumps = this.#pending;
		try {
			update(this.#file(), now, (usage) => {
				for (const { day, kind, path } of bumps) {
					const files = usage.skills[day] ?? {};
					usage.skills[day] = files;
					const counts = files[path] ?? { listed: 0, loaded: 0 };
					files[path] = counts;
					counts[kind] += 1;
				}
			});
			this.#pending = [];
			this.#releaseRetry?.();
			this.#releaseRetry = undefined;
		} catch {
			// A hint: the bumps wait for the next record (or the process's exit), the oldest dropped past the cap.
			if (bumps.length > MAX_PENDING) this.#pending = bumps.slice(-MAX_PENDING);
			this.#releaseRetry ??= processLifetime.acquire("skill usage retry", { atExit: () => this.#flush(Date.now()) });
		}
	}
}
