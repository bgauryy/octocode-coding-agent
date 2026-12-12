/**
 * Text rules for memory search, pure so they are easy to test: the words of a prompt become a safe FTS5 query (every
 * term quoted, so `"`, `*`, `:`, `^`, `NEAR`, `AND`, `OR`, `NOT` and column filters are plain text), and the same terms
 * drive the LIKE fallback and near-duplicate checks.
 */

/** Words too common to tell memories apart. */
const STOPWORDS = new Set(
	(
		"a an and are as at be been but by can could did do does doing done for from had has have how i if in into is it its " +
		"just let me my no not of on or our please should so some than that the their them then there these they this those " +
		"to too up us use used using was we were what when where which who why will with would you your yes also any all " +
		"about after again before being below between both each few more most other over same such only own very"
	).split(" "),
);

/** Most terms one query carries: a long prompt keeps its first distinct words. */
export const MAX_QUERY_TERMS = 32;

/**
 * Lower-case letter/number words of `text` (NFKC, so full-width `ＳＱＬ` is `sql`), stopwords and words shorter than
 * `minLength` dropped before the limit, first occurrence order, unique.
 */
export function terms(text: string, max = Number.POSITIVE_INFINITY, minLength = 2): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of text
		.normalize("NFKC")
		.toLowerCase()
		.matchAll(/[\p{L}\p{N}_]+/gu)) {
		// Snake case splits too (`busy_timeout` → busy, timeout) so it matches the unicode61 tokenizer's view of `_`.
		for (const word of match[0].split("_")) {
			if (word.length < minLength || STOPWORDS.has(word) || seen.has(word)) continue;
			seen.add(word);
			out.push(word);
			if (out.length >= max) return out;
		}
	}
	return out;
}

/**
 * An FTS5 MATCH expression that ORs the quoted terms of `text`, or undefined when nothing searchable is left. Terms hold
 * only letters and digits, so quoting leaves no operator, prefix, column filter or quote for the parser to act on.
 */
export function ftsQuery(text: string): string | undefined {
	const words = terms(text, MAX_QUERY_TERMS);
	return words.length > 0 ? words.map((word) => `"${word}"`).join(" OR ") : undefined;
}

/**
 * A rough English stem, the same for a word's common inflections (`release`, `releases`, `released`, `releasing` →
 * `relea`), so matches made outside FTS5 roughly agree with its porter tokenizer. Only ever compared with another stem.
 */
export function stem(word: string): string {
	// "es" is already covered by "e" followed by "s". Trying both decompositions in a
	// repeated regex made a non-suffix like "eses...x" take exponential time.
	let end = word.length;
	while (end > 0) {
		if (word.endsWith("ing", end)) end -= 3;
		else if (word.endsWith("ed", end)) end -= 2;
		else if (word[end - 1] === "s" || word[end - 1] === "e") end--;
		else break;
	}
	return end >= 3 && end < word.length ? word.slice(0, end) : word;
}

/** A title compared for duplicates: case, punctuation and spacing ignored (every word kept, so `Step 1` ≠ `Step 2`). */
export function normalizeTitle(title: string): string {
	return (
		title
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	).join(" ");
}

/** |A ∩ B| / |A ∪ B| of two term lists (0 when both are empty). */
export function jaccard(a: readonly string[], b: readonly string[]): number {
	const left = new Set(a);
	const right = new Set(b);
	const union = new Set([...left, ...right]).size;
	if (union === 0) return 0;
	let shared = 0;
	for (const word of left) if (right.has(word)) shared++;
	return shared / union;
}

/** The text of a memory that relevance is judged on. */
interface MemoryText {
	title: string;
	keywords: string;
	body: string;
}

/** Distinct content terms a note must share with the prompt, unless the prompt is short and one is in its title or keywords. */
const MIN_MATCHED_TERMS = 2;
/** A prompt with at most this many content terms accepts one match in a note's title or keywords. */
const SHORT_PROMPT_TERMS = 2;
/** A word in at most this many notes is rare: one title match of it recalls a note, whatever the prompt's length (coverage still applies). */
const RARE_NOTES = 2;
/** Content terms a prompt needs before any searched note is recalled. */
export const MIN_CONTENT_TERMS = 2;
/** From this many content terms on, a note must match this share of them. */
const COVERAGE_FROM_TERMS = 3;
const MIN_COVERAGE = 1 / 3;
/** A word is common in the notes when more than this many contain it, or more than `COMMON_SHARE` of them (at least `COMMON_FLOOR`). */
const COMMON_NOTES = 20;
const COMMON_SHARE = 0.05;
const COMMON_FLOOR = 5;

/** Words of a prompt that carry no subject: a bare `continue` names nothing to recall. */
const CHATTER = new Set("continue proceed resume okay thanks thank next sure".split(" "));

/**
 * The prompt `words` that tell notes apart: not chatter, and not common. `frequency` is how many of the `total` searched
 * notes contain each word (a word it does not list is rare).
 */
export function contentWords(
	words: readonly string[],
	frequency: ReadonlyMap<string, number>,
	total: number,
): string[] {
	const limit = Math.min(COMMON_NOTES, Math.max(COMMON_FLOOR, total * COMMON_SHARE));
	const common = new Set(words.filter((word) => (frequency.get(word) ?? 0) > limit).map(stem));
	return words.filter((word) => !CHATTER.has(word) && !common.has(stem(word)));
}

/** The stems of the `words` that at most `RARE_NOTES` notes contain. */
export function rareStems(words: readonly string[], frequency: ReadonlyMap<string, number>): Set<string> {
	return new Set(words.filter((word) => (frequency.get(word) ?? 0) <= RARE_NOTES).map(stem));
}

/**
 * Whether a memory clears the relevance floor for the content stems `words` of a prompt: it shares at least
 * `MIN_MATCHED_TERMS` distinct ones, or one in its title or keywords when the prompt has at most `SHORT_PROMPT_TERMS` or the
 * word is `rare`;
 * and, for a longer prompt, covers a third of them. One chance body word (`write` in a note about write-ahead logs), or
 * one title word that is common in the notes, is not enough.
 */
export function clearsFloor(
	memory: MemoryText,
	words: ReadonlySet<string>,
	rare: ReadonlySet<string> = new Set(),
): boolean {
	const head = new Set(terms(`${memory.title} ${memory.keywords}`).map(stem));
	const body = new Set(terms(memory.body).map(stem));
	let matched = 0;
	let inHead = 0;
	let rareInHead = 0;
	for (const word of words) {
		if (head.has(word)) {
			matched++;
			inHead++;
			if (rare.has(word)) rareInHead++;
		} else if (body.has(word)) matched++;
	}
	if (words.size >= COVERAGE_FROM_TERMS && matched / words.size < MIN_COVERAGE) return false;
	return matched >= MIN_MATCHED_TERMS || (inHead >= 1 && (words.size <= SHORT_PROMPT_TERMS || rareInHead >= 1));
}

/** `M7`, `m7` or `7` → 7; anything else → undefined. */
export function parseMemoryId(raw: string | undefined): number | undefined {
	const match = /^\s*m?(\d{1,15})\s*$/i.exec(raw ?? "");
	const id = match ? Number(match[1]) : Number.NaN;
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export const memoryLabel = (id: number): string => `M${id}`;
