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

/** `Recalled 2 memories for B7: `, or `Recalled for B7: ` for one. */
const leadOf = (count: number, item: string): string =>
	`${PREFIX}${count === 1 ? "" : `${count} memories `}for ${item}: `;

/** `Recalled N memories for B7: M1, M2, +K more (/memory last shows them)`, as many ids as fit `width`. */
function idsNotice(ids: number[], width: number, item: string): string {
	const lead = leadOf(ids.length, item);
	for (let shown = ids.length; shown >= 1; shown--) {
		const more = ids.length - shown;
		const text = `${lead}${ids.slice(0, shown).map(memoryLabel).join(", ")}${more > 0 ? `, +${more} more` : ""}${POINTER}`;
		if (visibleWidth(text) <= width) return text;
	}
	return `${PREFIX}${ids.length} memories for ${item}${POINTER}`;
}

/**
 * The notice for the memories recalled for `item`: `Recalled for B7: M3 (workspace) · Title` for one, `Recalled 2 memories
 * for B7: M3 (global) · A; M4 (workspace) · B` for several, each title redacted and cut so the whole line fits `width` terminal columns (a wide character counts two). When the titles
 * would be cut below `MIN_TITLE` columns, or they are unknown, only the ids are named.
 */
export function recallNotice(
	item: string,
	ids: number[],
	recalled: RecalledMemory[] | undefined,
	width = DEFAULT_WIDTH,
): string {
	if (!recalled) return idsNotice(ids, width, item);
	const lead = leadOf(recalled.length, item);
	const labels = recalled.map((m) => `${memoryLabel(m.id)} (${m.scope}) · `);
	const clean = recalled.map((m) => redactSecrets(firstLine(m.title)).trim());
	const room = width - visibleWidth(lead) - (recalled.length - 1) * 2 - labels.reduce((n, l) => n + visibleWidth(l), 0);
	const each = Math.floor(room / recalled.length);
	if (each < MIN_TITLE) return idsNotice(ids, width, item);
	// Titles shorter than their share leave room for the longer ones.
	const spare = clean.reduce((n, t) => n + Math.max(each - visibleWidth(t), 0), 0);
	const longer = clean.filter((t) => visibleWidth(t) > each).length;
	const cap = each + (longer > 0 ? Math.floor(spare / longer) : 0);
	return lead + labels.map((label, i) => label + truncateToWidth(clean[i] ?? "", cap)).join("; ");
}
