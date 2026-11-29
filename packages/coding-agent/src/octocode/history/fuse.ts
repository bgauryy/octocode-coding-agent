/**
 * Reciprocal rank fusion of the ranked lists the recall stores return (archive passages, transcript entries,
 * compaction summaries, backlog items, memories): a store's raw scores are not comparable, so each candidate scores
 * the sum of `1 / (RRF_K + rank)` over the lists that hold it. Pure and deterministic: the same lists give the same
 * order, so a later page continues the earlier ones.
 */

/** Why a hit matched: every query word, only some, a word completed as a prefix, a typo corrected, or a nearby meaning. */
export type Why = "all words" | "some words" | "prefix" | "corrected" | "similar meaning";

export type Store = "archive" | "transcript" | "summary" | "backlog" | "memory";

/** One ranked hit of one store. */
export interface Candidate {
	store: Store;
	/** Identity across stores: the same entry or item has the same key wherever it was found. */
	key: string;
	/** What `archive get`, `backlog get` or `memory get` resolves; absent for a passage with no entry anchor. */
	id?: string;
	/** The heading after its number and score: where it is from and why it matched. */
	title: string;
	/** The shown lines. */
	lines: string[];
	/** Matched only some of the query's words: its rank counts for less. */
	partial?: boolean;
	/** The short label the heading shows for how it matched. */
	why?: Why;
	/** When it was written or last changed (ms). */
	time?: number;
	/** The matched text, for collapsing near-duplicates. */
	text: string;
}

export interface Fused {
	candidate: Candidate;
	/** The reciprocal-rank score (higher is better). */
	score: number;
	/** Every store that found it. */
	stores: Store[];
	/** Near-duplicates collapsed into this hit. */
	similar: number;
	/** `freshness` of the hit: the first tiebreak. */
	fresh: number;
}

/** The rank constant of the fusion: larger flattens the weight of the top ranks. */
export const RRF_K = 60;
const DAY_MS = 86_400_000;
/** Days after which a store's hit has lost half of its recency bonus; a memory is a standing fact and never ages. */
const HALF_LIFE_DAYS: Record<Store, number | undefined> = {
	transcript: 30,
	summary: 90,
	archive: 120,
	backlog: 180,
	memory: undefined,
};
/**
 * Ranks a hit may climb within its own store for being fresh (freshness 1 climbs this many; an undated hit stays put).
 * Recency reorders each store's list before fusion, because one store's clock is not another's: a fresh hit passes a
 * stale one a rank above it, never one far ahead, and the balance between stores is unchanged.
 */
export const RECENCY_RANKS = 1.5;

/** `list` reordered by its rank less the recency climb of each dated hit (stable for equal positions). */
function byRecency(list: readonly Candidate[], now: number): Candidate[] {
	return list
		.map((candidate, rank) => ({
			candidate,
			at: rank - (candidate.time === undefined ? 0 : RECENCY_RANKS * freshness(candidate.store, candidate.time, now)),
			rank,
		}))
		.sort((a, b) => a.at - b.at || a.rank - b.rank)
		.map(({ candidate }) => candidate);
}
/** Scores closer than this are a tie, decided by recency. */
const TIE = 1e-9;
/** The share of a rank's gain a partial match keeps. */
const PARTIAL_WEIGHT = 0.6;
/** Words of a hit's text compared for near-duplicates, and the words per shingle. */
const SHINGLE_WORDS = 3;
const COMPARED_WORDS = 300;
/** Share of word shingles two hits must have in common (Jaccard) to be near-duplicates. */
const NEAR_DUPLICATE = 0.8;

/** How fresh a hit of `store` written at `time` is, 0 to 1 (2 decimals): halves every half-life; 0 undated, 1 for a memory. */
export function freshness(store: Store, time: number | undefined, now: number): number {
	const half = HALF_LIFE_DAYS[store];
	if (half === undefined) return 1;
	if (time === undefined || !Number.isFinite(time)) return 0;
	return Math.round(0.5 ** (Math.max(0, now - time) / DAY_MS / half) * 100) / 100;
}

/** The set of word shingles of `text`, normalized (a text under `SHINGLE_WORDS` words is one shingle). */
function shingles(text: string): Set<string> {
	const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, COMPARED_WORDS);
	const out = new Set<string>();
	if (words.length < SHINGLE_WORDS) {
		if (words.length > 0) out.add(words.join(" "));
		return out;
	}
	for (let at = 0; at + SHINGLE_WORDS <= words.length; at++) out.add(words.slice(at, at + SHINGLE_WORDS).join(" "));
	return out;
}

/** Whether two shingle sets overlap by `NEAR_DUPLICATE` (Jaccard); sets of very different sizes cannot. */
function nearDuplicate(a: Set<string>, b: Set<string>): boolean {
	if (a.size === 0 || b.size === 0) return false;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	if (small.size / large.size < NEAR_DUPLICATE) return false;
	let shared = 0;
	for (const shingle of small) if (large.has(shingle)) shared++;
	return shared / (a.size + b.size - shared) >= NEAR_DUPLICATE;
}

/**
 * The fused ranking of `lists` (each best first): hits with one key merge (their contributions add), hits whose text shares
 * 80% of its word triples collapse into the better one (bounded to the first 300 words of each). Within each store a fresh hit climbs up to `RECENCY_RANKS` ranks (per-store
 * half-lives) before fusion; equal scores go by store, then the fresher hit.
 */
export function fuse(lists: readonly (readonly Candidate[])[], now: number): Fused[] {
	const byKey = new Map<string, Fused>();
	for (const list of lists)
		byRecency(list, now).forEach((candidate, rank) => {
			const gain = (candidate.partial ? PARTIAL_WEIGHT : 1) / (RRF_K + rank + 1);
			const held = byKey.get(candidate.key);
			if (!held) {
				byKey.set(candidate.key, {
					candidate,
					score: gain,
					stores: [candidate.store],
					similar: 0,
					fresh: freshness(candidate.store, candidate.time, now),
				});
				return;
			}
			held.score += gain;
			if (!held.stores.includes(candidate.store)) held.stores.push(candidate.store);
			// The first list to hold a key keeps its wording, but an anchored hit beats an unanchored one.
			if (held.candidate.id === undefined && candidate.id !== undefined) {
				held.candidate = candidate;
				held.fresh = freshness(candidate.store, candidate.time, now);
			}
		});
	const ordered = [...byKey.values()].sort(compare);
	const kept: Array<{ hit: Fused; shingles: Set<string> }> = [];
	for (const hit of ordered) {
		const own = shingles(hit.candidate.text);
		const first = kept.find((entry) => nearDuplicate(entry.shingles, own));
		if (first) first.hit.similar += 1 + hit.similar;
		else kept.push({ hit, shingles: own });
	}
	return kept.map((entry) => entry.hit);
}

const PRECEDENCE: Store[] = ["transcript", "archive", "summary", "backlog", "memory"];

/** Score; then the store whose hits are the most precise (an entry holding every word, a passage, a summary); then the fresher (a store's clock is not another's, so freshness compares within one store); then the key, so the order is total. */
function compare(a: Fused, b: Fused): number {
	if (Math.abs(a.score - b.score) > TIE) return b.score - a.score;
	const store = PRECEDENCE.indexOf(a.candidate.store) - PRECEDENCE.indexOf(b.candidate.store);
	if (store !== 0) return store;
	if (a.fresh !== b.fresh) return b.fresh - a.fresh;
	return a.candidate.key < b.candidate.key ? -1 : a.candidate.key > b.candidate.key ? 1 : 0;
}
