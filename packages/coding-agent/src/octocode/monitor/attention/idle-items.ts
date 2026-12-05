import { renderPrompt } from "../../../core/prompt-template.ts";
import { MONITOR_DEFAULTS } from "../../../core/settings-schema/monitor.ts";
import type { Settings } from "../../../core/settings-schema.ts";
import type { Attention } from "../ledger.ts";
import { validSpan } from "./span.ts";

/** The custom message that names ongoing items nobody works on. */
export const IDLE_ITEM_TYPE = "octocode-idle-item";

/** `monitor.idleItemGraceMinutes`, else the default, in milliseconds. */
export function idleItemGraceMs(settings: Pick<Settings, "monitor"> | undefined): number {
	const minutes = settings?.monitor?.idleItemGraceMinutes;
	return (validSpan(minutes) ? minutes : MONITOR_DEFAULTS.idleItemGraceMinutes) * 60_000;
}

/** A note that records a blocker ("blocked", "blocker", "blocks"); "unblocked" is not one. */
const BLOCKER = /\bblock(?:ed|er|ers|ing|s)?\b/i;

/**
 * Whether a held, unserved item is due a nudge at `now`: its claim is older than `graceMs` and its latest note names no
 * blocker. A quick item finished within the grace, or one waiting on a recorded blocker, is never named.
 */
export function idleNudgeDue(
	startedAt: number | undefined,
	latestNote: string | undefined,
	now: number,
	graceMs: number,
): boolean {
	if (startedAt !== undefined && now - startedAt < graceMs) return false;
	return latestNote === undefined || !BLOCKER.test(latestNote);
}

/** The nudge for `refs`, one line each. */
export function idleItemsText(refs: readonly string[]): string {
	return refs.map((ref) => renderPrompt("notices/monitor/idle-item.md", { ref }).trim()).join("\n");
}

/** The reading of an idle-items nudge: how many refs, with the refs as its subject (`monitor.alert` keys on them). */
export function idleItemsAttention(refs: readonly string[], at = Date.now()): Attention {
	return { rule: "idle-items", value: refs.length, threshold: 0, subject: refs.join(","), at };
}

/** The wait before an item is named again after its first nudge; each repeat waits twice as long, up to `REPEAT_MAX_MS`. */
const REPEAT_BASE_MS = 30 * 60_000;
const REPEAT_MAX_MS = 8 * 60 * 60_000;

/**
 * Tells each idle item once, then again only after a back-off that doubles with every repeat, however often work stops
 * and starts in between: a coordinator that already decided to keep an item is not asked again each turn. An item that
 * leaves the idle set (served, done, released) is forgotten, so a later idleness is a fresh case.
 */
export class IdleItems {
	private told = new Map<string, { at: number; count: number }>();

	/**
	 * The refs of `idle` to name now: never told, or told long enough ago for the back-off of their count, and not `acted`
	 * on. An acted-on ref is counted in `dropped` and stays untold, so a later wait names it if the run then did nothing
	 * about it. Nothing when no work runs (the memory stays).
	 */
	fresh(
		working: boolean,
		idle: readonly string[],
		acted: (ref: string) => boolean,
		now = Date.now(),
	): { fresh: string[]; dropped: number } {
		if (!working) return { fresh: [], dropped: 0 };
		this.told = new Map([...this.told].filter(([ref]) => idle.includes(ref)));
		const fresh: string[] = [];
		let dropped = 0;
		for (const ref of idle) {
			const before = this.told.get(ref);
			if (before && now - before.at < Math.min(REPEAT_MAX_MS, REPEAT_BASE_MS * 2 ** (before.count - 1))) continue;
			if (acted(ref)) dropped++;
			else {
				this.told.set(ref, { at: now, count: (before?.count ?? 0) + 1 });
				fresh.push(ref);
			}
		}
		return { fresh, dropped };
	}
}
