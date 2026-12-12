import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { truncateToWidth, visibleWidth } from "@octocodeai/octocode-tui";
import { firstLine } from "../shared/util.ts";
import { memoryLabel } from "./query.ts";

/** Width used when the output is not a terminal. */
const DEFAULT_WIDTH = 100;
const PREFIX = "Recalled ";
const POINTER = " (/memory last shows them)";
/** Fewer columns than this leave a title unreadable: the notice names ids only instead. */
const MIN_TITLE = 12;

export interface RecalledMemory {
	id: number;
	scope: string;
	title: string;
}

/** The recalled memories an injection recorded (`ids`, `titles`, `scopes` side by side); undefined when it recorded none of them or they do not line up. */
export function recalledMemories(details: {
	ids: number[];
	titles?: unknown;
	scopes?: unknown;
}): RecalledMemory[] | undefined {
	const { ids, titles, scopes } = details;
	const strings = (value: unknown): value is string[] =>
		Array.isArray(value) && value.length === ids.length && value.every((v) => typeof v === "string");
	if (!strings(titles) || !strings(scopes)) return undefined;
	return ids.map((id, i) => ({ id, title: titles[i], scope: scopes[i] }));
}

type GoalSource = boolean | "step";
const goalReason = (source: GoalSource) =>
	source === "step" ? " for the current step" : " for the active item's goal";

/** `Recalled `, then the count (several) and the goal reason when the notes were searched by the active item's goal, then `: `. */
function leadOf(count: number, fromGoal: GoalSource): string {
	if (fromGoal) return `${PREFIX}${count} ${count === 1 ? "memory" : "memories"}${goalReason(fromGoal)}: `;
	return count === 1 ? PREFIX : `${PREFIX}${count} memories: `;
}

/** `Recalled N memories: M1, M2, +K more (/memory last shows them)`, as many ids as fit `width`. */
function idsNotice(ids: number[], width: number, fromGoal: GoalSource): string {
	const lead = leadOf(ids.length, fromGoal);
	for (let shown = ids.length; shown >= 1; shown--) {
		const more = ids.length - shown;
		const text = `${lead}${ids.slice(0, shown).map(memoryLabel).join(", ")}${more > 0 ? `, +${more} more` : ""}${POINTER}`;
		if (visibleWidth(text) <= width) return text;
	}
	return `${PREFIX}${ids.length} memories${fromGoal ? goalReason(fromGoal) : ""}${POINTER}`;
}

/**
 * The notice for recalled memories: `Recalled M3 (workspace) · Title` for one, `Recalled 2 memories: M3 (global) · A; M4
 * (workspace) · B` for several, each title redacted and cut so the whole line fits `width` terminal columns (a wide character counts two). When the titles
 * would be cut below `MIN_TITLE` columns, or they are unknown, only the ids are named. With `fromGoal` the notice says the
 * notes were found by the active item's goal, not by the prompt (`Recalled 2 memories for the active item's goal: …`).
 */
export function recallNotice(
	ids: number[],
	recalled: RecalledMemory[] | undefined,
	width = DEFAULT_WIDTH,
	fromGoal: GoalSource = false,
): string {
	if (!recalled) return idsNotice(ids, width, fromGoal);
	const lead = leadOf(recalled.length, fromGoal);
	const labels = recalled.map((m) => `${memoryLabel(m.id)} (${m.scope}) · `);
	const clean = recalled.map((m) => redactSecrets(firstLine(m.title)).trim());
	const room = width - visibleWidth(lead) - (recalled.length - 1) * 2 - labels.reduce((n, l) => n + visibleWidth(l), 0);
	const each = Math.floor(room / recalled.length);
	if (each < MIN_TITLE) return idsNotice(ids, width, fromGoal);
	// Titles shorter than their share leave room for the longer ones.
	const spare = clean.reduce((n, t) => n + Math.max(each - visibleWidth(t), 0), 0);
	const longer = clean.filter((t) => visibleWidth(t) > each).length;
	const cap = each + (longer > 0 ? Math.floor(spare / longer) : 0);
	return lead + labels.map((label, i) => label + truncateToWidth(clean[i] ?? "", cap)).join("; ");
}
