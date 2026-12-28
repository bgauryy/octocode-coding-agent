/**
 * The file behind `usage-counts.ts` (`tool-usage.json`): its types, how it is read (anything
 * malformed read as no data) and written (days and sizes outside the retention window left out), and the one locked,
 * merging update every writer goes through. The format and the rules are described in `usage-counts.ts`.
 */

import { isRecord } from "@octocodeai/octocode-contracts/guards";
import fs from "node:fs";
import { atomicWriteFileSync, ChangedOnDiskError } from "./atomic-file.ts";
import { withFileLockSync } from "./file-write-lock.ts";

/** Days of counts kept; the rate is taken over all of them. */
export const USAGE_RETENTION_DAYS = 7;

/** Days of skill counts kept: a skill is judged unused over a longer window than a tool. */
export const SKILL_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Tries of one update while writers outside the lock keep changing the file. */
const MERGE_ATTEMPTS = 3;
/** Tries to take the lock, 20ms apart: a burst of children starting at once waits up to about half a second. */
const LOCK_ATTEMPTS = 25;

/** `main`, every `subagent`, or the subagents of one profile (`subagent:reviewer`): a profile's sessions count in both. */
export type UsageGroup = "main" | "subagent" | `subagent:${string}`;
/** Declaring sessions a profile group needs before its counts replace the `subagent` counts of a tool. */
export const PROFILE_MIN_DECLARED = 20;
const PROFILE_GROUP = /^subagent:[a-z0-9][a-z0-9._-]{0,39}$/;
export const isUsageGroup = (key: string): key is UsageGroup =>
	key === "main" || key === "subagent" || PROFILE_GROUP.test(key);
/** The groups a session of `group` counts in: its own, and `subagent` when it is a profile's. */
export const countedGroups = (group: UsageGroup): UsageGroup[] =>
	group.startsWith("subagent:") ? [group, "subagent"] : [group];
/** `calledUndeclared`: an on-demand tool called before it was declared; it also counts as `loaded` and `used`. */
export type UsageKind = "declared" | "called" | "loaded" | "calledUndeclared" | "refused" | "used";
export type UsageCounts = Record<UsageKind, number>;
export type UsageByTool = Record<string, UsageCounts>;

export interface Snapshot {
	at: number;
	/** The install that computed it; absent in files written before versions were kept (any version reads it). */
	version?: string;
	/** The byte budget it was computed under; absent when the caller set none. */
	budget?: number;
	/** The tiers' thresholds it was computed under (`usage-counts.ts`); absent: any caller's hold. */
	rates?: { demoteMaxRate: number; fullMinRate: number };
	/** The promoted tools (declared thin at least). */
	tools: string[];
	/** The promoted tools declared in full. */
	full?: string[];
	/** The tools listed by name and description only; kept across days as the hysteresis state. */
	demoted?: string[];
}
/** The bytes promoting a tool adds, as last measured on `day`. */
export interface ToolSize {
	bytes: number;
	day: string;
}
/** Sessions that listed a skill and sessions that loaded it, on one day. */
export interface SkillCounts {
	listed: number;
	loaded: number;
}
export interface UsageFile {
	/** Skill counts by day, then canonical `SKILL.md` path; kept `SKILL_RETENTION_DAYS`, apart from the tool counts. */
	skills: Record<string, Record<string, SkillCounts>>;
	days: Record<string, Partial<Record<UsageGroup, UsageByTool>>>;
	sizes: Partial<Record<UsageGroup, Record<string, ToolSize>>>;
	snapshots: Partial<Record<UsageGroup, Snapshot>>;
}

/** Bumps a recorder keeps while it cannot write; the oldest go first past this. */
export const MAX_PENDING = 512;
export const KINDS: readonly UsageKind[] = ["declared", "called", "loaded", "calledUndeclared", "refused", "used"];
export const dayKey = (at: number): string => new Date(at).toISOString().slice(0, 10);
export const oldestSkillDay = (now: number): string => dayKey(now - (SKILL_RETENTION_DAYS - 1) * DAY_MS);
export const oldestDay = (now: number): string => dayKey(now - (USAGE_RETENTION_DAYS - 1) * DAY_MS);
export const emptyCounts = (): UsageCounts => ({
	declared: 0,
	called: 0,
	loaded: 0,
	calledUndeclared: 0,
	refused: 0,
	used: 0,
});
const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

function parseTools(tools: Record<string, unknown>): UsageByTool {
	const byTool: UsageByTool = {};
	for (const [key, counts] of Object.entries(tools)) {
		if (!isRecord(counts)) continue;
		const each = byTool[key] ?? emptyCounts();
		byTool[key] = each;
		for (const kind of KINDS) each[kind] += count(counts[kind]);
	}
	return byTool;
}

function parseSnapshot(snap: unknown): Snapshot | undefined {
	if (!isRecord(snap) || typeof snap.at !== "number" || !Array.isArray(snap.tools)) return undefined;
	const names = (list: unknown): string[] =>
		Array.isArray(list) ? [...new Set(list.filter((tool): tool is string => typeof tool === "string"))].sort() : [];
	const tools = names(snap.tools);
	const rates = isRecord(snap.rates) ? snap.rates : undefined;
	return {
		at: snap.at,
		...(typeof snap.version === "string" ? { version: snap.version } : {}),
		...(typeof snap.budget === "number" ? { budget: snap.budget } : {}),
		...(typeof rates?.demoteMaxRate === "number" && typeof rates.fullMinRate === "number"
			? { rates: { demoteMaxRate: rates.demoteMaxRate, fullMinRate: rates.fullMinRate } }
			: {}),
		tools,
		...(Array.isArray(snap.full) ? { full: names(snap.full) } : {}),
		...(Array.isArray(snap.demoted) ? { demoted: names(snap.demoted) } : {}),
	};
}

/** The file's content as counts; anything malformed reads as no data. */
function parse(text: string | undefined): UsageFile {
	const usage: UsageFile = { days: {}, sizes: {}, snapshots: {}, skills: {} };
	let value: unknown;
	try {
		value = text === undefined ? undefined : JSON.parse(text);
	} catch {
		return usage;
	}
	if (!isRecord(value)) return usage;
	if (isRecord(value.skills))
		for (const [day, files] of Object.entries(value.skills)) {
			if (!isRecord(files)) continue;
			const kept: Record<string, SkillCounts> = {};
			for (const [file, counts] of Object.entries(files))
				if (isRecord(counts)) kept[file] = { listed: count(counts.listed), loaded: count(counts.loaded) };
			usage.skills[day] = kept;
		}
	if (isRecord(value.days))
		for (const [day, groups] of Object.entries(value.days)) {
			if (!isRecord(groups)) continue;
			const kept: Partial<Record<UsageGroup, UsageByTool>> = {};
			for (const [group, tools] of Object.entries(groups))
				if (isUsageGroup(group) && isRecord(tools)) kept[group] = parseTools(tools);
			usage.days[day] = kept;
		}
	const groupKeys = (field: unknown): UsageGroup[] => (isRecord(field) ? Object.keys(field).filter(isUsageGroup) : []);
	const groupsOf = [...new Set([...groupKeys(value.sizes), ...groupKeys(value.snapshots)])];
	for (const group of groupsOf) {
		const sizes = isRecord(value.sizes) ? value.sizes[group] : undefined;
		if (isRecord(sizes)) {
			const kept: Record<string, ToolSize> = {};
			for (const [key, size] of Object.entries(sizes)) {
				if (!isRecord(size) || typeof size.day !== "string") continue;
				if (!kept[key] || size.day > kept[key].day) kept[key] = { bytes: count(size.bytes), day: size.day };
			}
			usage.sizes[group] = kept;
		}
		const snap = parseSnapshot(isRecord(value.snapshots) ? value.snapshots[group] : undefined);
		if (snap) usage.snapshots[group] = snap;
	}
	return usage;
}

/** The file's text, or undefined when it is missing. Any other failure throws: a merge must not start from nothing. */
function readText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** The counts as a reader takes them: a file it cannot read is no data, like a malformed one, since counts are a hint. */
export function load(file: string): UsageFile {
	let text: string | undefined;
	try {
		text = readText(file);
	} catch {
		// Unreadable (permissions, a folder in its place): no promotion this session; an update throws instead.
	}
	return parse(text);
}

/** The file's text for `usage`, with days and sizes measured outside the retention window left out. */
function serialize(usage: UsageFile, now: number): string {
	const oldest = oldestDay(now);
	const days = Object.fromEntries(Object.entries(usage.days).filter(([day]) => day >= oldest));
	const sizes: UsageFile["sizes"] = {};
	for (const group of Object.keys(usage.sizes) as UsageGroup[]) {
		const kept = Object.entries(usage.sizes[group] ?? {}).filter(([, size]) => size.day >= oldest);
		if (kept.length > 0) sizes[group] = Object.fromEntries(kept);
	}
	const oldestSkill = oldestSkillDay(now);
	const skills = Object.fromEntries(Object.entries(usage.skills).filter(([day]) => day >= oldestSkill));
	const kept = Object.keys(skills).length > 0 ? { skills } : {};
	return `${JSON.stringify({ days, sizes, snapshots: usage.snapshots, ...kept })}\n`;
}

/**
 * Applies `mutate` to the file as it is now and replaces it, holding the file's lock. A replacement is committed only
 * while the file still holds the text the merge read; otherwise the merge runs again on the new text. `mutate` returns
 * false to leave the file as it is. Throws when the lock or the write fails.
 */
export function update(file: string, now: number, mutate: (usage: UsageFile) => boolean | void): void {
	withFileLockSync(
		file,
		(assertHeld) => {
			for (let attempt = 1; ; attempt++) {
				const text = readText(file);
				const usage = parse(text);
				if (mutate(usage) === false) return;
				assertHeld();
				try {
					atomicWriteFileSync(file, serialize(usage, now), {
						durability: "none",
						beforeCommit: () => {
							if (readText(file) !== text) throw new ChangedOnDiskError(file);
						},
					});
					return;
				} catch (error) {
					if (!(error instanceof ChangedOnDiskError) || attempt >= MERGE_ATTEMPTS) throw error;
				}
			}
		},
		{ attempts: LOCK_ATTEMPTS },
	);
}

function groupTotals(usage: UsageFile, group: UsageGroup, now: number): UsageByTool {
	const oldest = oldestDay(now);
	const total: UsageByTool = {};
	for (const [day, groups] of Object.entries(usage.days)) {
		if (day < oldest) continue;
		for (const [name, counts] of Object.entries(groups[group] ?? {})) {
			const sum = total[name] ?? emptyCounts();
			total[name] = sum;
			for (const kind of KINDS) sum[kind] += counts[kind];
		}
	}
	return total;
}

/**
 * The counts of each tool of `group` over the retained days. A profile group answers per tool: its own counts once its
 * sessions declared the tool `PROFILE_MIN_DECLARED` times, else the `subagent` counts.
 */
export function totals(usage: UsageFile, group: UsageGroup, now: number): UsageByTool {
	const own = groupTotals(usage, group, now);
	if (!group.startsWith("subagent:")) return own;
	const all = groupTotals(usage, "subagent", now);
	for (const [name, counts] of Object.entries(own)) if (counts.declared >= PROFILE_MIN_DECLARED) all[name] = counts;
	return all;
}

/** The retained days each tool was declared on, for the group `totals` answers with: its own once it has the sessions. */
export function declaredDays(usage: UsageFile, group: UsageGroup, now: number): Map<string, number> {
	const verdict = totals(usage, group, now);
	const own = groupTotals(usage, group, now);
	const oldest = oldestDay(now);
	const days = new Map<string, number>();
	for (const [day, groups] of Object.entries(usage.days)) {
		if (day < oldest) continue;
		for (const name of Object.keys(verdict)) {
			const source =
				(own[name]?.declared ?? 0) >= PROFILE_MIN_DECLARED || !group.startsWith("subagent:") ? group : "subagent";
			if ((groups[source]?.[name]?.declared ?? 0) > 0) days.set(name, (days.get(name) ?? 0) + 1);
		}
	}
	return days;
}
