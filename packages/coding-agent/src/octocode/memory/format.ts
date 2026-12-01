import { clipText, DAY_MS } from "../shared/util.ts";
import { memoryLabel } from "./query.ts";
import type { Memory } from "./record.ts";
import { sourcesLine } from "./sources.ts";

/** `12d`: whole days since the memory was last updated, the staleness signal on every line the model reads. */
export const memoryAge = (memory: Pick<Memory, "updatedAt">, now = Date.now()): string =>
	`${Math.max(0, Math.floor((now - memory.updatedAt) / DAY_MS))}d`;

/** `project, decision, pinned`: where a memory lives, what it is, whether it is pinned, and with `now` its age (`12d`). */
export const memoryTags = (memory: Memory, now?: number): string =>
	[
		memory.scope,
		memory.kind,
		...(memory.pinned ? ["pinned"] : []),
		...(now === undefined ? [] : [memoryAge(memory, now)]),
	].join(", ");

/** The call that reads memory `id` whole: where every model-facing line with a cut body ends. */
export const memoryGetCall = (id: number): string => `memory op=get id=${memoryLabel(id)}`;

/**
 * `M3 (project, decision, pinned) Title — body`, one line; the body whole unless `bodyChars` clips it (a one-line view for
 * a person). With `now` the tags end with the memory's age.
 */
export function memoryLine(memory: Memory, bodyChars = Number.POSITIVE_INFINITY, now?: number): string {
	const body = memory.body.replace(/\s+/g, " ").trim();
	const clipped = clipText(body, bodyChars);
	return `${memoryLabel(memory.id)} (${memoryTags(memory, now)}) ${memory.title.replace(/\s+/g, " ")}${clipped ? ` — ${clipped}` : ""}`;
}

/** `memoryLine` for the model, with the age: a body clipped to `bodyChars` ends the line with the call that reads it whole. */
export function memoryToolLine(memory: Memory, bodyChars: number, now = Date.now()): string {
	const cut = memory.body.replace(/\s+/g, " ").trim().length > bodyChars;
	return `${memoryLine(memory, bodyChars, now)}${cut ? ` (${memoryGetCall(memory.id)})` : ""}`;
}

/** The full view of one memory, for `get`. */
export function describeMemory(
	memory: Memory,
	now = Date.now(),
	sources: readonly string[] = [],
	cwd?: string,
): string {
	const days = (at: number) => `${Math.max(0, Math.round((now - at) / DAY_MS))}d ago`;
	const sourceBlock = sources.length > 0 ? sourcesLine(sources, cwd) : "";
	return [
		memoryLine(memory, 0),
		...(memory.keywords ? [`keywords: ${memory.keywords}`] : []),
		...(sourceBlock ? [sourceBlock] : []),
		`author: ${memory.author}${memory.sourceSession ? ` · source session ${memory.sourceSession}` : ""} · updated ${days(memory.updatedAt)} · used ${memory.useCount}×${memory.lastUsed ? ` (last ${days(memory.lastUsed)})` : ""}`,
		"",
		memory.body || "(no body)",
	].join("\n");
}
