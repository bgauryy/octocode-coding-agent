import { type AgentDb, memories, memorySources, type ScopeFilter } from "../../../../db/src/api.ts";
import { DAY_MS } from "../shared/util.ts";
import { anchorMatchesQueryPaths, extractQueryPathTokens } from "./anchors.ts";
import { ftsQuery, MAX_QUERY_TERMS, stem, terms } from "./query.ts";
import { type Memory, type MemoryHit, toMemory } from "./record.ts";
import { readableSources } from "./sources.ts";

/** Ranked memory search for the store: BM25 through FTS5 when the database has it, an IDF-weighted scan otherwise. */

/** A project hit ranks this much above an equally good global one. */
const PROJECT_BOOST = 1.15;
/** Score multiplier for a memory anchored to a file path or basename named in the query. */
const ANCHOR_BOOST = 1.35;
/** Rows the LIKE fallback scores in memory (newest first); far more than a person keeps. */
const LIKE_SCAN_LIMIT = 2000;
/** A memory nobody used for this long ranks lower in a search; nothing expires, and a pinned one stays where it is. */
const UNUSED_DAYS = 90;
const UNUSED_DISCOUNT = 0.75;
const unusedForLong = (memory: Memory, now: number): boolean =>
	!memory.pinned && now - (memory.lastUsed ?? memory.updatedAt) > UNUSED_DAYS * DAY_MS;

/** An agent-written note handed to the model this often without ever being read ranks lower: recalled, never cited. */
const IGNORED_RECALLS = 3;
const IGNORED_DISCOUNT = 0.7;
const recalledNeverRead = (memory: Memory): boolean =>
	!memory.pinned && memory.author !== "user" && memory.useCount >= IGNORED_RECALLS && memory.readCount === 0;

function attachSources(agentDb: AgentDb, hits: MemoryHit[]): MemoryHit[] {
	if (hits.length === 0) return hits;
	const byId = memorySources.finalAnchorsByMemoryIds(agentDb.db, hits);
	return hits.map((hit) => ({
		...hit,
		sources: readableSources(byId.get(hit.id) ?? []),
	}));
}

/**
 * Best matches for the words of `query`, best first. With FTS5: BM25 over title, keywords and body (weighted 5/3/1).
 * Without it: the same column weights times each term's inverse document frequency. Project hits get a small boost either way,
 * and memories anchored to a queried file path receive `ANCHOR_BOOST`.
 */
export function searchMemories(
	agentDb: AgentDb,
	context: memories.MemoryContext,
	query: string,
	options: { scope: ScopeFilter; limit: number; exclude: ReadonlySet<number>; now: number; anchorQuery?: string },
): MemoryHit[] {
	const match = ftsQuery(query);
	const pathTokens = extractQueryPathTokens(options.anchorQuery ?? query);
	if (!match && pathTokens.length === 0) return [];
	const { scope, limit, exclude, now } = options;
	const textHits: MemoryHit[] = match
		? agentDb.fts
			? memories
					.searchFts(agentDb.db, context, match, scope, exclude, limit * 3)
					// bm25() is lower-is-better and negative for matches; negate so every score reads higher-is-better.
					.map((row) => ({ ...toMemory(row), score: -Number(row.bm25_score) }))
			: searchLike(agentDb, context, [...new Set(terms(query, MAX_QUERY_TERMS).map(stem))], scope)
		: [];
	const byId = new Map<number, MemoryHit>();
	for (const hit of textHits) {
		if (!exclude.has(hit.id)) byId.set(hit.id, hit);
	}
	const anchorIds = new Set<number>();
	if (pathTokens.length > 0) {
		for (const row of memorySources.memoriesByAnchorMatch(agentDb.db, context, scope, pathTokens, exclude, limit * 3)) {
			const memory = toMemory(row);
			if (exclude.has(memory.id)) continue;
			anchorIds.add(memory.id);
			if (!byId.has(memory.id)) byId.set(memory.id, { ...memory, score: 0 });
		}
	}
	const candidates = [...byId.values()];
	const withSources = pathTokens.length > 0 ? attachSources(agentDb, candidates) : candidates;
	let bestUnanchored = 0;
	if (pathTokens.length > 0) {
		for (const hit of withSources) {
			if (anchorIds.has(hit.id)) continue;
			if (anchorMatchesQueryPaths(hit.sources ?? [], pathTokens)) anchorIds.add(hit.id);
			else if (hit.score > bestUnanchored) bestUnanchored = hit.score;
		}
	}
	const anchorFloor = Math.max(bestUnanchored, 1);
	const ranked = withSources
		.map((hit) => {
			let score = hit.score;
			const anchorMatched = anchorIds.has(hit.id);
			if (anchorMatched) {
				score = Math.max(score, anchorFloor) * ANCHOR_BOOST + (score > 0 ? score * 0.01 : 0);
			}
			if (hit.scope !== "global") score *= PROJECT_BOOST;
			if (unusedForLong(hit, now)) score *= UNUSED_DISCOUNT;
			if (recalledNeverRead(hit)) score *= IGNORED_DISCOUNT;
			return { ...hit, score, ...(anchorMatched ? { anchorMatched: true } : {}) };
		})
		.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
		.slice(0, limit);
	return pathTokens.length > 0 ? ranked : attachSources(agentDb, ranked);
}

/**
 * For each of `words` (lower-case letters and digits), how many notes `scope` sees contain it. One statement with FTS5; a
 * scan of the newest `LIKE_SCAN_LIMIT` notes without it.
 */
export function documentFrequencies(
	agentDb: AgentDb,
	context: memories.MemoryContext,
	words: readonly string[],
	scope: ScopeFilter,
): Map<string, number> {
	if (words.length === 0) return new Map();
	if (agentDb.fts) {
		const counts = memories.documentFrequencies(agentDb.db, context, words, scope);
		return new Map(words.map((word, i) => [word, counts[i] ?? 0]));
	}
	const wanted = words.map(stem);
	const counts = new Map(wanted.map((word) => [word, 0]));
	for (const row of memories.newest(agentDb.db, context, scope, LIKE_SCAN_LIMIT)) {
		const memory = toMemory(row);
		const seen = new Set<string>();
		for (const term of terms(`${memory.title} ${memory.keywords} ${memory.body}`)) {
			const key = stem(term);
			const count = counts.get(key);
			if (count === undefined || seen.has(key)) continue;
			seen.add(key);
			counts.set(key, count + 1);
			if (seen.size === counts.size) break;
		}
	}
	return new Map(words.map((word, i) => [word, counts.get(wanted[i])!]));
}

/** One page of ranked matches from the full-text index for the `memory` tool; undefined when the database has none. */
export function searchMemoryPage(
	agentDb: AgentDb,
	context: memories.MemoryContext,
	query: string,
	page: { scope: ScopeFilter; offset: number; limit: number },
): MemoryHit[] | undefined {
	if (!agentDb.fts) return undefined;
	const match = ftsQuery(query);
	const pathTokens = extractQueryPathTokens(query);
	if (!match && pathTokens.length === 0) return [];
	if (pathTokens.length === 0) {
		const rows = memories
			.searchFts(agentDb.db, context, match!, page.scope, new Set(), page.limit, page.offset, {
				recalls: IGNORED_RECALLS,
				factor: IGNORED_DISCOUNT,
			})
			.map((row) => ({ ...toMemory(row), score: -Number(row.bm25_score) }));
		return attachSources(agentDb, rows);
	}
	const windowLimit = page.offset + page.limit;
	const ranked = searchMemories(agentDb, context, query, {
		scope: page.scope,
		limit: windowLimit,
		exclude: new Set(),
		now: Date.now(),
	});
	return ranked.slice(page.offset, page.offset + page.limit);
}

/** BM25-like without FTS5: per-column weights (5/3/1) times each term's inverse document frequency; `words` are stems. */
function searchLike(
	agentDb: AgentDb,
	context: memories.MemoryContext,
	words: string[],
	scope: ScopeFilter,
): MemoryHit[] {
	const docs = memories.newest(agentDb.db, context, scope, LIKE_SCAN_LIMIT);
	const index = new Map(words.map((word, i) => [word, i]));
	const frequencies = new Uint32Array(words.length);
	// Keep only the query's column weights. A document contributes once per column,
	// including when several words share a stem.
	const weights = new Uint8Array(docs.length * words.length);
	function addColumn(text: string, offset: number, weight: number) {
		const seen = new Set<number>();
		for (const term of terms(text)) {
			const i = index.get(stem(term));
			if (i === undefined || seen.has(i)) continue;
			seen.add(i);
			if (weights[offset + i] === 0) frequencies[i]++;
			weights[offset + i] += weight;
			if (seen.size === words.length) break;
		}
	}
	const notes = docs.map((row, d) => {
		const note = toMemory(row);
		const offset = d * words.length;
		addColumn(note.title, offset, 5);
		addColumn(note.keywords, offset, 3);
		addColumn(note.body, offset, 1);
		return note;
	});
	const idf = words.map((_, i) => Math.log(1 + (docs.length - frequencies[i] + 0.5) / (frequencies[i] + 0.5)));
	const hits: MemoryHit[] = [];
	for (const [d, note] of notes.entries()) {
		const offset = d * words.length;
		let score = 0;
		for (let i = 0; i < words.length; i++) score += idf[i] * weights[offset + i];
		if (score > 0) hits.push({ ...note, score });
	}
	return hits;
}
