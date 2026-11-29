import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";

/**
 * Query words that find nothing, repaired from an index's own vocabulary (an `fts5vocab` table of distinct terms, never
 * the entries): a word that is only a prefix of indexed terms is searched as the most frequent term it starts, and a word with no match at
 * all is replaced by the closest indexed term within a small edit distance. `fixWords` says what it did for each word,
 * so a caller can tell the reader. The vocabulary is read across every workspace of the file; what a search then returns
 * is still filtered by the caller's own workspace, so no entry crosses.
 */

/** What an index knows of a word. */
export interface Vocabulary {
	/** Whether some indexed term is the word (as the index would match it, stemming included). */
	exact(word: string): boolean;
	/** Indexed terms the word is a proper prefix of, most frequent first. */
	prefixed(word: string): string[];
	/** Indexed terms close to the word by typo, nearest then most frequent first. */
	near(word: string): string[];
}

export interface WordFix {
	word: string;
	kind: "prefix" | "corrected";
	/** The indexed terms searched instead of the word. */
	to: string[];
}

export interface QueryFix {
	/** The query to search: unchanged words kept, a corrected word replaced by its nearest terms. */
	text: string;
	fixes: WordFix[];
}

/** The shortest word a typo is corrected for: shorter ones are too close to too many terms. */
const MIN_TYPO_LENGTH = 5;
const MIN_PREFIX_LENGTH = 3;
const SUGGESTIONS = 1;
/** Most letters a stem may be shorter than the misspelt word it is compared with. */
const MAX_STEM_CUT = 6;
const PREFIX_TERMS = 3;

/** Damerau-Levenshtein (adjacent swap counts one) distance of `a` and `b`, or `max + 1` once it exceeds `max`. */
export function editDistance(a: string, b: string, max: number): number {
	if (Math.abs(a.length - b.length) > max) return max + 1;
	let previous = Array.from({ length: b.length + 1 }, (_, at) => at);
	let before: number[] = [];
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			let best = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, before[j - 2] + 1);
			row.push(best);
		}
		if (Math.min(...row) > max) return max + 1;
		before = previous;
		previous = row;
	}
	return previous[b.length];
}

/** How far a typo may be from a term: one edit for a short word, two from six letters. */
export const typoBudget = (word: string): number => (word.length >= 6 ? 2 : 1);

/**
 * Indexed terms are often stems (`authent` for `authentication`), so a misspelt word is compared with a term and with
 * its own prefix of the term's length: a typo in the ending of the word does not count against a stem.
 */
export function typoDistance(word: string, term: string): number {
	const budget = typoBudget(word);
	const whole = editDistance(word, term, budget);
	// A stored stem is shorter than the word it stands for, but never a few letters: `lock` is not `lockfle`.
	const stem =
		term.length >= MIN_TYPO_LENGTH && term.length < word.length && word.length - term.length <= MAX_STEM_CUT
			? Math.min(...[-1, 0, 1].map((cut) => editDistance(word.slice(0, term.length + cut), term, budget)))
			: budget + 1;
	// A match by stem costs one more edit than a match of the whole term, so a whole term wins a tie.
	return Math.min(whole, stem + 1);
}

/** `terms` nearest to `word` first; of equal distance the longer term (nearer the whole word), then the earlier. */
function closest(word: string, terms: readonly string[]): string[] {
	return terms
		.map((term, at) => ({ term, at, distance: typoDistance(word, term) }))
		.sort((a, b) => a.distance - b.distance || b.term.length - a.term.length || a.at - b.at)
		.map((entry) => entry.term);
}

/** The words of `text` a vocabulary may repair: plain lowercase-able letter words, not stop words. */
const WORDS = /^\p{L}+$/u;

/**
 * `text` with each unknown word repaired from `vocabulary`: a word it knows stays; one it knows only as a prefix is
 * searched as the commonest term it starts; otherwise the nearest terms replace it. A word nothing is near stays too.
 */
export function fixWords(text: string, vocabulary: Vocabulary): QueryFix {
	const fixes: WordFix[] = [];
	const words = text.split(/\s+/).filter(Boolean);
	const out = words.map((raw) => {
		const word = raw.toLowerCase();
		if (!WORDS.test(word) || word.length < MIN_PREFIX_LENGTH || vocabulary.exact(word)) return raw;
		const prefixed = vocabulary.prefixed(word).slice(0, PREFIX_TERMS);
		if (prefixed.length > 0) {
			fixes.push({ word: raw, kind: "prefix", to: prefixed.slice(0, SUGGESTIONS) });
			return prefixed.slice(0, SUGGESTIONS).join(" ");
		}
		if (word.length < MIN_TYPO_LENGTH) return raw;
		const near = closest(word, vocabulary.near(word)).slice(0, SUGGESTIONS);
		if (near.length === 0) return raw;
		fixes.push({ word: raw, kind: "corrected", to: near });
		return near.join(" ");
	});
	return { text: out.join(" "), fixes };
}

/** Handles whose vocabulary tables exist, by FTS table. */
const made = new WeakMap<DatabaseSync, Set<string>>();

/** The name of the one-row-per-term vocabulary of FTS5 table `fts` on `db`, made in the connection's temp schema. */
function vocabTable(db: DatabaseSync, fts: string): string {
	const name = `temp.${fts}_vocab_row`;
	const have = made.get(db) ?? new Set<string>();
	made.set(db, have);
	if (!have.has(fts)) {
		db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5vocab(main, ${fts}, 'row')`);
		have.add(fts);
	}
	return name;
}

/** The terms of `fts` that start with `prefix`, with their document counts. */
function termsStartingWith(db: DatabaseSync, fts: string, prefix: string, limit: number): Array<[string, number]> {
	const rows = allRows<{ term: string; doc: number }>(
		db.prepare(
			`SELECT term, doc FROM ${vocabTable(db, fts)} WHERE term >= ? AND term < ? ORDER BY doc DESC, term LIMIT ?`,
		),
		prefix,
		`${prefix}\u{10ffff}`,
		limit,
	);
	return rows.map((row) => [row.term, num(row.doc)]);
}

/** The terms starting with a word's first letter, nearest to `word` first (the vocabulary range is read, no entry). */
function nearestTerms(db: DatabaseSync, fts: string, word: string, limit: number): string[] {
	const scored = termsStartingWith(db, fts, word[0], 200_000).flatMap(([term, docs]) => {
		const distance = typoDistance(word, term);
		return distance <= typoBudget(word) ? [{ term, docs, distance }] : [];
	});
	return scored
		.sort(
			(a, b) =>
				a.distance - b.distance || b.term.length - a.term.length || b.docs - a.docs || (a.term < b.term ? -1 : 1),
		)
		.slice(0, limit)
		.map((entry) => entry.term);
}

/**
 * The vocabulary of FTS5 table `fts` on `db`: a word is known when the index matches it (so the table's stemmer
 * applies); prefixed and near terms come from the table's distinct terms. Knows nothing without the table.
 */
export function ftsVocabulary(db: DatabaseSync, fts: string): Vocabulary {
	const present = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(fts));
	const matches = (word: string): boolean =>
		db.prepare(`SELECT 1 FROM ${fts} WHERE ${fts} MATCH ? LIMIT 1`).get(`"${word.replace(/"/g, "")}"`) !== undefined;
	return {
		exact: (word) => present && matches(word),
		prefixed: (word) => (present ? termsStartingWith(db, fts, word, PREFIX_TERMS).map(([term]) => term) : []),
		near: (word) => (present ? nearestTerms(db, fts, word, SUGGESTIONS) : []),
	};
}

/**
 * The vocabulary of an index file's FTS5 table `fts` whose terms are stored as the caller made them (`stem` maps a word
 * to its stored form). Read on its own read-only handle, opened for the call and closed after; a file that does not
 * exist is an empty vocabulary.
 */
export function withFileVocabulary<T>(
	file: string,
	fts: string,
	stem: (word: string) => string,
	use: (vocabulary: Vocabulary) => T,
): T | undefined {
	if (!fs.existsSync(file)) return undefined;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(fts)) return undefined;
		const table = vocabTable(db, fts);
		const has = (term: string): boolean => db.prepare(`SELECT 1 FROM ${table} WHERE term = ?`).get(term) !== undefined;
		return use({
			exact: (word) => has(word) || has(stem(word)),
			prefixed: (word) =>
				termsStartingWith(db, fts, stem(word), PREFIX_TERMS)
					.map(([term]) => term)
					.filter((term) => term !== stem(word)),
			near: (word) => nearestTerms(db, fts, word, SUGGESTIONS),
		});
	} finally {
		db.close();
	}
}
