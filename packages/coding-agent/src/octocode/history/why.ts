import { escapeRegExp } from "@octocodeai/octocode-common/regexp";
import type { Why } from "./fuse.ts";

/** What a repaired query put in place of the user's words, and how. */
export interface RepairLabel {
	why: Extract<Why, "prefix" | "corrected">;
	/** The terms searched instead. */
	to: readonly string[];
	/** The user's own words that were replaced: a hit holds one only as that whole word. */
	words: readonly string[];
}

/**
 * How a hit with `text` matched the user's own `terms` (lowercased, as the stores stem them). A hit holding every one
 * is "all words", and one holding only some of them (without any repaired term) is "some words", also in a repair pass:
 * only a hit that holds a term the repair searched instead is "prefix" or "corrected", since that is how it was found.
 * A replaced word counts as held only when the text has it whole (`harn` is not held by `harness`).
 */
export function whyMatched(text: string, terms: readonly string[], repair?: RepairLabel): Why {
	const lower = text.toLowerCase();
	const replaced = new Set(repair?.words);
	const holds = (term: string): boolean =>
		replaced.has(term)
			? new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?![\\p{L}\\p{N}])`, "u").test(lower)
			: lower.includes(term);
	const held = terms.filter(holds).length;
	if (terms.length > 0 && held === terms.length) return "all words";
	if (repair && (repair.to.some((term) => lower.includes(term)) || held === 0)) return repair.why;
	return "some words";
}
