import { scaledByWindow } from "../shared/window-scale.ts";

/** What a restore after a compaction may read back (`restore.ts` describes the flow). */

/** At most this many files come back (the few the work centered on; more would refill the context the summary freed)... */
export const RESTORE_MAX_FILES = 5;
/** ...a file up to this many characters (about 3.2k tokens at `CHARS_PER_TOKEN`) comes back whole; a longer one shows its outline (at most `RESTORE_OUTLINE_CHARS`), or, with no declaration to list, whole lines from the last range worked on, with a note... */
export const RESTORE_FILE_CHARS = 8_000;
/** ...an outline takes up to this many characters (the declarations of a file that did not fit whole)... */
export const RESTORE_OUTLINE_CHARS = 2_500;
/** ...and all of them together up to this many (about 3.8k tokens at `CHARS_PER_TOKEN`), but at most `RESTORE_SHARE` of the window left after Octocode's reserve (`windowBudget`)... */
export const RESTORE_TOTAL_CHARS = 12_000;
/** ...the share of that window, so a small model is not refilled to its threshold. */
export const RESTORE_SHARE = 0.1;
/** A larger window buys at most this many times the floors: the restore refills the context the summary freed. */
const RESTORE_MAX_GROWTH = 2;
const grown = (floor: number, contextWindow: number | undefined): number =>
	Math.min(scaledByWindow(floor, contextWindow), floor * RESTORE_MAX_GROWTH);
/** The restore limits above for `contextWindow`: the floors, grown with a larger window (`windowScale`) to twice the floor at most. */
export function restoreLimits(contextWindow?: number) {
	return {
		maxFiles: grown(RESTORE_MAX_FILES, contextWindow),
		fileChars: grown(RESTORE_FILE_CHARS, contextWindow),
		outlineChars: grown(RESTORE_OUTLINE_CHARS, contextWindow),
		totalChars: grown(RESTORE_TOTAL_CHARS, contextWindow),
	};
}
export type RestoreLimits = ReturnType<typeof restoreLimits>;
