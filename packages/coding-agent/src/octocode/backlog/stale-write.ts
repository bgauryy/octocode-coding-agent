import type { Backlog } from "./context.ts";
import { BacklogError, type Item } from "./item.ts";
import { inspectStaleItem, movedSummary, staleConflict, staleSince } from "./stale-audit.ts";

/** The write a stale `version` came with; each moves some fields a late caller's write must not overwrite. */
export type StaleKind = "note" | "claim" | "done" | "close" | "edit";

/** Fields whose change since the caller's version makes a claim, done or close a different decision. */
const CLAIM_MOVED = ["state", "assignee", "goal", "why", "closed"];
const FINISH_MOVED = ["state", "assignee", "goal", "why", "plan", "closed"];
/** What an edit writing `steps` must not find moved. */
const STEPS_MOVED = ["goal", "plan", "state", "closed"];
/** An edit writing these changes links or structure, which carry no version of their own. */
const STRUCTURAL = ["parentId", "dependsOn", "links", "from"];
/** Item fields an edit writes, as the audit row names its columns. */
const EDIT_COLUMNS: Record<string, string> = {
	title: "title",
	goal: "goal",
	why: "why",
	type: "type",
	paths: "paths",
	evidence: "evidence",
	plan: "plan",
	priority: "priority",
	tags: "tags",
	size: "size",
	state: "state",
};

export interface StaleWrite {
	/** The version to write at: the item's current one. */
	version: number;
	/** The line a reply adds once the write is applied. */
	warning: (updated: Item) => string;
}

const hasAny = (fields: readonly string[], moved: readonly string[]) => fields.some((field) => moved.includes(field));

/**
 * A write naming an older `version` than the item has: undefined when the version is current (or cannot be older: the
 * store refuses it), a version to write at and a warning when nothing the write depends on moved since, and the
 * refusal listing what changed otherwise.
 */
export function resolveStaleWrite(
	backlog: Backlog,
	current: Item,
	version: number | undefined,
	kind: StaleKind | undefined,
	writes: readonly string[] = [],
): StaleWrite | undefined {
	if (version === undefined || !Number.isInteger(version) || version < 1 || version >= current.version || !kind)
		return undefined;
	const inspection = inspectStaleItem(backlog, current, version);
	const refuse = () => new BacklogError(staleConflict(backlog, current, version), current);
	const moved = movedSummary(inspection);
	const head = () => `Warning: ${current.ref} moved v${version} → v${current.version}`;
	if (kind === "note") {
		// Read before the write: the note it appends is not one of the changes the caller missed.
		const since = staleSince(backlog, current, version);
		return {
			version: current.version,
			warning: (updated) => `${head()} before your note; appended as v${updated.version}.${since}`,
		};
	}
	if (!inspection.withinWindow) throw refuse();
	const { changedFields } = inspection;
	if (kind === "claim" && hasAny(changedFields, CLAIM_MOVED)) throw refuse();
	if ((kind === "done" || kind === "close") && hasAny(changedFields, FINISH_MOVED)) throw refuse();
	if (kind === "edit") {
		const columns = writes.flatMap((key) => EDIT_COLUMNS[key] ?? []);
		if (
			current.state === "done" ||
			hasAny(changedFields, columns) ||
			hasAny(writes, STRUCTURAL) ||
			(writes.includes("steps") && hasAny(changedFields, STEPS_MOVED))
		)
			throw refuse();
		return {
			version: current.version,
			warning: (updated) => `${head()} (${moved}); applied non-conflicting edit (now v${updated.version}).`,
		};
	}
	return {
		version: current.version,
		warning: (updated) => `${head()} (${moved}); applied ${kind} as v${updated.version}.`,
	};
}
