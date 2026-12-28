/**
 * How many sessions declared, called, loaded or were refused on each tool, per day and role group, in one small JSON
 * file beside `tool-use.json` (`tool-usage.json`, kept 7 days):
 *
 * `{ "days": { "<YYYY-MM-DD UTC>": { "<group>": { "<tool>": { declared, called, loaded, refused, used } } } },
 *    "sizes": { "<group>": { "<tool>": { "bytes": <bytes>, "day": "<YYYY-MM-DD UTC>" } } },
 *    "snapshots": { "<group>": { "at": <ms>, "version": "<install>", "budget": <bytes>, "tools": ["<tool>"] } } }`
 *
 * `group` is `main` (a main or coordinator session), `subagent`, or `subagent:<profile>` (a child started with that
 * role; it counts in both groups, and the profile's counts answer for a tool once its sessions declared it 20 times,
 * else the `subagent` counts do). `declared` (the tool was declared, or listed by name
 * to load on demand), `called`, `loaded` (the full description read through the `mcp` tool) and `used` (called or
 * loaded) count a session once; `refused` counts each call a deferred tool's schema rejected, so a tool whose callers
 * need more than one try stands out. A tool is `<server>/<tool>` or `native/<tool>`, as in `tool-use.json`.
 *
 * `sizes` holds, per tool, the bytes promoting it adds to a request's tool list (the thin declaration of a tool the
 * configuration leaves on demand) and the last day they were measured; a tool without an entry adds nothing. The promotion snapshot (`usageSnapshot`) is
 * the tools the counts promote, in order of use while their sizes fit the caller's byte budget, computed once per UTC
 * day and install version, so the tool list that leads every request stays the same across a day's sessions.
 *
 * `skills` holds, apart from the tool counts, how many sessions listed and loaded each skill per day and canonical
 * `SKILL.md` path (`{ "<day>": { "<path>": { listed, loaded } } }`), kept 30 days (`usage-skills.ts`).
 *
 * Processes share the file: an update takes the file's lock, re-reads it, merges its own bumps and replaces it only
 * while it still holds what was read (a writer that skips the lock is caught by that check, and the merge runs again).
 * An update that cannot take the lock keeps its bumps for the next one. Like `tool-use.json` the file is a hint, never a
 * source of truth: an unreadable or malformed file reads as "no data", a crash mid-write may leave a file that reads as
 * no data (writes skip the fsync), and nothing here throws.
 */

import { processLifetime } from "./process-lifetime.ts";
import { AGENT_ROLE_ENV, envFlag, SUBAGENT_ENV } from "./env.ts";
import {
	countedGroups,
	dayKey,
	declaredDays,
	isUsageGroup,
	MAX_PENDING,
	PROFILE_MIN_DECLARED,
	emptyCounts,
	load,
	oldestDay,
	type Snapshot,
	type ToolSize,
	totals,
	update,
	type UsageByTool,
	type UsageCounts,
	type UsageFile,
	type UsageGroup,
	type UsageKind,
} from "./usage-file.ts";

export {
	USAGE_RETENTION_DAYS,
	type UsageByTool,
	type UsageCounts,
	type UsageGroup,
	type UsageKind,
} from "./usage-file.ts";

export const USAGE_FILE_NAME = "tool-usage.json";
/** A tool is promoted at this share of declaring sessions that called or loaded it... */
export const PROMOTE_MIN_RATE = 0.1;
/** ...once this many sessions of its role group declared it. Below it the tool has no verdict and keeps its default. */
export const PROMOTE_MIN_DECLARED = PROFILE_MIN_DECLARED;
/** A tool is also promoted when refusals exceed this many per session that used it. */
const PROMOTE_MAX_REFUSALS_PER_USE = 1;

/**
 * The role group of the process the environment describes: `main`, a subagent child of a profile
 * (`subagent:<profile>`), or a subagent whose role is not a plain profile name (`subagent`).
 */
export function usageGroupOf(env: NodeJS.ProcessEnv = process.env): UsageGroup {
	if (!envFlag(env, SUBAGENT_ENV)) return "main";
	const profile = `subagent:${env[AGENT_ROLE_ENV]?.toLowerCase() ?? ""}`;
	return isUsageGroup(profile) ? profile : "subagent";
}

/** The counts of each tool in `group` over the retained days ending at `now`. Empty when there is no data. */
export function usageCounts(file: string, group: UsageGroup, now: number = Date.now()): UsageByTool {
	return totals(load(file), group, now);
}

/** The last retained day (`YYYY-MM-DD`, UTC) each tool of `group` was used by a session. A tool never used is absent. */
export function usageLastUsed(file: string, group: UsageGroup, now: number = Date.now()): Map<string, string> {
	const oldest = oldestDay(now);
	const last = new Map<string, string>();
	for (const [day, groups] of Object.entries(load(file).days)) {
		if (day < oldest) continue;
		for (const [name, counts] of Object.entries(groups[group] ?? {}))
			if (counts.used > 0 && day > (last.get(name) ?? "")) last.set(name, day);
	}
	return last;
}

/**
 * Whether counts promote a tool: enough declaring sessions at a high enough rate, or many refusals per using session.
 * A tool fewer than `PROMOTE_MIN_DECLARED` sessions declared is not promoted by rate: it keeps its default exposure.
 */
function isPromoted(counts: UsageCounts): boolean {
	if (counts.used > 0 && counts.refused / counts.used > PROMOTE_MAX_REFUSALS_PER_USE) return true;
	return counts.declared >= PROMOTE_MIN_DECLARED && counts.used / counts.declared >= PROMOTE_MIN_RATE;
}

const rateOf = (counts: UsageCounts): number => (counts.declared > 0 ? counts.used / counts.declared : 1);

/** A tool is demoted (listed by name and description only) below this share of declaring sessions... */
export const DEMOTE_MAX_RATE = 0.02;
/** ...and declared in full from this share (with few refusals). */
export const FULL_MIN_RATE = 0.25;
/** A demoted tool needs this many retained days of data before it is demoted the first time. */
export const DEMOTE_MIN_DAYS = 3;
/** A tool is declared in full only while refusals stay at or below this many per session that used it. */
const FULL_MAX_REFUSALS_PER_USE = 0.5;

export interface TierThresholds {
	demoteMaxRate: number;
	fullMinRate: number;
}
export const DEFAULT_TIER_THRESHOLDS: TierThresholds = { demoteMaxRate: DEMOTE_MAX_RATE, fullMinRate: FULL_MIN_RATE };

/**
 * Whether counts demote a tool: at least `PROMOTE_MIN_DECLARED` declaring sessions over `DEMOTE_MIN_DAYS` days, a rate
 * below `demoteMaxRate` and no refusals. A tool already demoted stays so until its rate reaches `PROMOTE_MIN_RATE` (or
 * a call is refused), so a rate between the two never flips it.
 */
export function isDemoted(counts: UsageCounts, days: number, wasDemoted: boolean, rates: TierThresholds): boolean {
	if (
		counts.declared < PROMOTE_MIN_DECLARED ||
		days < DEMOTE_MIN_DAYS ||
		counts.refused > 0 ||
		isPromoted(counts) ||
		rates.demoteMaxRate <= 0
	)
		return false;
	if (wasDemoted) return true;
	return rateOf(counts) < rates.demoteMaxRate;
}

/** Whether counts declare a tool in full: a high enough rate over enough sessions, and few refusals per use. */
export function isFull(counts: UsageCounts, rates: TierThresholds): boolean {
	return (
		counts.declared >= PROMOTE_MIN_DECLARED &&
		counts.used > 0 &&
		rateOf(counts) >= rates.fullMinRate &&
		counts.refused / counts.used <= FULL_MAX_REFUSALS_PER_USE
	);
}

/** What the counts of a role group decide for the tools of a session start: see `usageTiers`. */
export interface UsageTiers {
	/** Tools declared thin from the start, or in full when also in `full`; most used first within the budget. */
	promoted: Set<string>;
	/** The promoted tools declared in full. */
	full: Set<string>;
	/** Tools listed by name and description only; the caller leaves out the ones it never demotes (core, pinned). */
	demoted: Set<string>;
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The tiers the counts of `group` decide: promoted (>= 10%, or many refusals), the promoted ones in full, and the
 * demoted. The promoted tools are the most used first, kept while the sizes they add fit `budget`; a tool that does not
 * fit is skipped and smaller ones after it may still fit. Sorted by name. No budget keeps every one.
 */
function decide(
	usage: UsageFile,
	group: UsageGroup,
	now: number,
	rates: TierThresholds,
	budget?: number,
): { tools: string[]; full: string[]; demoted: string[] } {
	const counts = totals(usage, group, now);
	const days = declaredDays(usage, group, now);
	const before = new Set(usage.snapshots[group]?.demoted);
	const ranked = Object.entries(counts)
		.filter(([, each]) => isPromoted(each))
		.sort(([a, x], [b, y]) => rateOf(y) - rateOf(x) || byName(a, b));
	const sizes = usage.sizes[group] ?? {};
	let spent = 0;
	const kept: string[] = [];
	for (const [name] of ranked) {
		const cost = sizes[name]?.bytes ?? 0;
		if (budget !== undefined && spent + cost > budget) continue;
		spent += cost;
		kept.push(name);
	}
	const demoted = Object.entries(counts)
		.filter(([name, each]) => isDemoted(each, days.get(name) ?? 0, before.has(name), rates))
		.map(([name]) => name);
	return {
		tools: kept.sort(),
		full: kept.filter((name) => isFull(counts[name], rates)).sort(),
		demoted: demoted.sort(),
	};
}

/** The tools the counts of `group` promote, with no budget. Nothing when there is no data. */
export function promotedTools(file: string, group: UsageGroup, now: number = Date.now()): Set<string> {
	return new Set(decide(load(file), group, now, DEFAULT_TIER_THRESHOLDS).tools);
}

export interface UsageSnapshotOptions {
	/** The install asking (its version): a snapshot another install computed is computed again. */
	version?: string;
	/** Bytes the promoted tools' sizes may add up to; a snapshot computed under another budget is computed again. */
	budget?: number;
	/** The demotion rate (default `DEMOTE_MAX_RATE`); a snapshot computed under another is computed again. */
	demoteMaxRate?: number;
	/** The rate from which a tool is declared in full (default `FULL_MIN_RATE`); likewise. */
	fullMinRate?: number;
}

const ratesOf = (options: UsageSnapshotOptions): TierThresholds => ({
	demoteMaxRate: options.demoteMaxRate ?? DEMOTE_MAX_RATE,
	fullMinRate: options.fullMinRate ?? FULL_MIN_RATE,
});

/** Whether `saved` holds for `now`: computed the same UTC day, by the same install, under the same budget and rates. */
const holds = (saved: Snapshot, now: number, options: UsageSnapshotOptions): boolean => {
	const rates = ratesOf(options);
	return (
		now >= saved.at &&
		dayKey(saved.at) === dayKey(now) &&
		(options.version === undefined || saved.version === undefined || saved.version === options.version) &&
		(options.budget === undefined || saved.budget === undefined || saved.budget === options.budget) &&
		(saved.rates === undefined ||
			(saved.rates.demoteMaxRate === rates.demoteMaxRate && saved.rates.fullMinRate === rates.fullMinRate))
	);
};

const tiersOfSnapshot = (saved: Snapshot): UsageTiers => ({
	promoted: new Set(saved.tools),
	full: new Set(saved.full),
	demoted: new Set(saved.demoted),
});

/**
 * The tiers for `group`: the saved snapshot while it holds (same UTC day, install, budget and thresholds), else what the
 * counts decide now. A caller that names its `version` (a session deciding its tools) saves a new snapshot for the
 * day's later sessions; one that names none (a settings view) only reads. Sessions read it at their start and at a
 * compaction, and keep it between: counts that change in the day never change a running session's tool list.
 */
export function usageTiers(
	file: string,
	group: UsageGroup,
	now: number = Date.now(),
	options: UsageSnapshotOptions = {},
): UsageTiers {
	const usage = load(file);
	const saved = usage.snapshots[group];
	if (saved && holds(saved, now, options)) return tiersOfSnapshot(saved);
	const { version, budget } = options;
	const rates = ratesOf(options);
	let decided = decide(usage, group, now, rates, budget);
	if (version === undefined) return tiersOfDecision(decided);
	try {
		update(file, now, (latest) => {
			// Another session saved one since: take it, so every session of the day declares the same tools.
			const since = latest.snapshots[group];
			if (since && holds(since, now, options)) {
				decided = { tools: since.tools, full: since.full ?? [], demoted: since.demoted ?? [] };
				return false;
			}
			decided = decide(latest, group, now, rates, budget);
			latest.snapshots[group] = {
				at: now,
				version,
				...(budget === undefined ? {} : { budget }),
				rates,
				...decided,
			};
		});
	} catch {
		// A hint: the next session computes it again.
	}
	return tiersOfDecision(decided);
}

const tiersOfDecision = (decided: { tools: string[]; full: string[]; demoted: string[] }): UsageTiers => ({
	promoted: new Set(decided.tools),
	full: new Set(decided.full),
	demoted: new Set(decided.demoted),
});

/** The promoted tools of `usageTiers`: what declares thin from a session's start. */
export function usageSnapshot(
	file: string,
	group: UsageGroup,
	now: number = Date.now(),
	options: UsageSnapshotOptions = {},
): Set<string> {
	return usageTiers(file, group, now, options).promoted;
}

interface PendingBump {
	day: string;
	group: UsageGroup;
	name: string;
	kinds: UsageKind[];
}

/**
 * Counts one session's declarations, calls, loads and refusals. A session counts each tool once per kind (refusals
 * excepted); `reset` starts a new session. Each update merges into the file as it is (see the module note).
 */
export class UsageRecorder {
	readonly #file: () => string;
	readonly #group: () => UsageGroup;
	#seen = new Set<string>();
	#pending: PendingBump[] = [];
	#pendingSizes = new Map<string, { group: UsageGroup; name: string; size: ToolSize }>();
	/** The sizes this recorder wrote (`<bytes> <day>`), so an unchanged one is not written again the same day. */
	#writtenSizes = new Map<string, string>();
	/** Unregister the last try at exit as soon as a normal flush succeeds. */
	#releaseRetry?: () => void;

	constructor(file: () => string, group: () => UsageGroup) {
		this.#file = file;
		this.#group = group;
	}

	/** A new session: counts again whatever the last one counted. */
	reset(): void {
		this.#seen = new Set();
	}

	/** Counts `kind` for each name once per session. `called` and `loaded` also count `used`; `calledUndeclared` counts `loaded` and `used` too. Never throws. */
	record(kind: UsageKind, names: Iterable<string>, now: number = Date.now()): void {
		const group = this.#group();
		for (const name of names) {
			const kinds: UsageKind[] =
				kind === "calledUndeclared"
					? [kind, "loaded", "used"]
					: kind === "called" || kind === "loaded"
						? [kind, "used"]
						: [kind];
			const fresh = kinds.filter((each) => {
				if (each === "refused") return true;
				const key = `${each}\0${name}`;
				if (this.#seen.has(key)) return false;
				this.#seen.add(key);
				return true;
			});
			if (fresh.length > 0)
				for (const each of countedGroups(group))
					this.#pending.push({ day: dayKey(now), group: each, name, kinds: fresh });
		}
		this.#flush(now);
	}

	/** Records the bytes promoting each tool adds (`sizes` in the module note), writing only what changed. Never throws. */
	recordSizes(sizes: Iterable<readonly [string, number]>, now: number = Date.now()): void {
		const group = this.#group();
		const day = dayKey(now);
		for (const [name, bytes] of sizes)
			for (const each of countedGroups(group)) {
				const key = `${each}\0${name}`;
				if (this.#writtenSizes.get(key) !== `${bytes} ${day}`)
					this.#pendingSizes.set(key, { group: each, name, size: { bytes, day } });
			}
		this.#flush(now);
	}

	#flush(now: number): void {
		if (this.#pending.length === 0 && this.#pendingSizes.size === 0) return;
		const bumps = this.#pending;
		const sizes = this.#pendingSizes;
		try {
			update(this.#file(), now, (usage) => {
				for (const { day, group, name, kinds } of bumps) {
					const groups = usage.days[day] ?? {};
					usage.days[day] = groups;
					const byTool = groups[group] ?? {};
					groups[group] = byTool;
					const counts = byTool[name] ?? emptyCounts();
					byTool[name] = counts;
					for (const each of kinds) counts[each] += 1;
				}
				for (const { group, name, size } of sizes.values()) {
					const byTool = usage.sizes[group] ?? {};
					usage.sizes[group] = byTool;
					byTool[name] = size;
				}
			});
			for (const [key, { size }] of sizes) this.#writtenSizes.set(key, `${size.bytes} ${size.day}`);
			this.#pending = [];
			this.#pendingSizes = new Map();
			this.#releaseRetry?.();
			this.#releaseRetry = undefined;
		} catch {
			// A hint: the bumps wait for the next update (or the process's exit), the oldest dropped past the cap.
			if (bumps.length > MAX_PENDING) this.#pending = bumps.slice(-MAX_PENDING);
			this.#releaseRetry ??= processLifetime.acquire("tool usage retry", { atExit: () => this.#flush(Date.now()) });
		}
	}
}
