import { isCandidate } from "./file/candidate-tags.ts";
import { MemoryError } from "./errors.ts";
import { jaccard, memoryLabel, normalizeTitle, terms } from "./query.ts";
import type { Memory, MemoryInput } from "./record.ts";

/** Token overlap (title + keywords + body) at which a new memory counts as a duplicate of an existing one. */
const DUPLICATE_JACCARD = 0.6;
/** Full-text matches checked per query when looking for a duplicate. */
export const DUPLICATE_CANDIDATES = 25;
/** Most keywords a save fills in, and the shortest word one may be. */
const MAX_KEYWORDS = 6;
const MIN_KEYWORD_LENGTH = 3;
/** Whether the user saved the note with an empty keywords field: an explicit choice, unlike an agent's empty value. */
export const clearedByUser = (input: Pick<MemoryInput, "keywords"> & { author: string }): boolean =>
	input.author === "user" && input.keywords !== undefined;
/** The words a duplicate is judged on: every word but stopwords, so `phase 1` and `phase 2` stay apart. */
const identityTerms = (text: string): string[] => terms(text, Number.POSITIVE_INFINITY, 1);

/** The first of `memories` that repeats a note with this `title` or `text`. A queued lesson candidate is no saved note: a save never yields to one. */
export function duplicateIn(memories: readonly Memory[], title: string, text: string): Memory | undefined {
	const normalized = normalizeTitle(title);
	const words = identityTerms(text);
	return memories.find(
		(memory) =>
			!isCandidate(memory) &&
			((normalized !== "" && normalizeTitle(memory.title) === normalized) ||
				jaccard(words, identityTerms(`${memory.title} ${memory.keywords} ${memory.body}`)) >= DUPLICATE_JACCARD),
	);
}

/** The refusal of a save that repeats `memory` (`where`: in another scope); `advice` says what to do, given its label. */
export function repeats(memory: Memory, advice: (label: string) => string, where = ""): MemoryError {
	const label = memoryLabel(memory.id);
	return new MemoryError(`Similar memory ${label} exists${where}: "${memory.title}". ${advice(label)}`);
}

/** The `MAX_KEYWORDS` words of the note that fewest notes contain (`frequencyOf` counts them); ties keep the text's order, title first. */
export function pickKeywords(
	title: string,
	body: string,
	frequencyOf: (words: string[]) => ReadonlyMap<string, number>,
): string {
	const candidates = terms(`${title} ${body}`, Number.POSITIVE_INFINITY, MIN_KEYWORD_LENGTH).filter(
		(word) => !/^\d+$/.test(word),
	);
	const frequency = frequencyOf(candidates);
	return candidates
		.map((word, order) => ({ word, order, count: frequency.get(word) ?? 0 }))
		.sort((a, b) => a.count - b.count || a.order - b.order)
		.slice(0, MAX_KEYWORDS)
		.map((entry) => entry.word)
		.join(" ");
}
