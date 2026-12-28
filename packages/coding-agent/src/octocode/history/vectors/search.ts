import { isBusy, recallVectors } from "../../../../../db/src/api.ts";
import { sharedAgentDb } from "../../../storage/database.ts";
import type { Candidate, Store } from "../fuse.ts";
import { abortable, activeEmbedder, embedderFailed, embedderWorked } from "./embedder.ts";
import { vectorSettings } from "./settings.ts";
import "./worker-embedder.ts";

/** Hits the vector list holds: as many as each word store contributes. */
const PER_LIST = 50;
/**
 * Cosines below this are unrelated text (an arctic-embed-s pair of unrelated sentences scores about 0.1 to 0.25), so a
 * query with no near record adds nothing instead of its nearest unrelated ones.
 */
const MIN_SIMILARITY = 0.3;

const STORES = new Set<Store>(["archive", "transcript", "summary", "memory", "backlog"]);
/** Corruption in one cached row must not disable semantic search for the process. */
function decode(hit: recallVectors.VectorHit): Candidate[] {
	let value: unknown;
	try {
		value = JSON.parse(hit.payload);
	} catch (error) {
		if (error instanceof SyntaxError) return [];
		throw error;
	}
	if (!value || typeof value !== "object") return [];
	const row = value as Partial<Candidate>;
	if (
		!row.store ||
		!STORES.has(row.store) ||
		row.store !== hit.store ||
		row.key !== hit.key ||
		typeof row.title !== "string" ||
		typeof row.text !== "string" ||
		!Array.isArray(row.lines) ||
		!row.lines.every((line) => typeof line === "string") ||
		(row.id !== undefined && typeof row.id !== "string") ||
		(row.time !== undefined && !Number.isFinite(row.time))
	)
		return [];
	return [
		{
			store: row.store,
			key: row.key,
			title: row.title,
			text: row.text,
			lines: row.lines,
			why: "similar meaning",
			...(row.id !== undefined ? { id: row.id } : {}),
			...(row.time !== undefined ? { time: row.time } : {}),
		},
	];
}

/** A query waits this long for the model (a cold model is still loading): then recall is by words alone. */
const QUERY_WAIT_MS = 2_500;

export interface VectorQueryOptions {
	/** Limits session-bound hits to these sessions. */
	sessionIds?: ReadonlySet<string>;
	summarySessionIds?: ReadonlySet<string>;
	records?: boolean;
	/** Only these stores. */
	stores?: readonly Store[];
	signal?: AbortSignal;
}

/**
 * The records of `workspace` nearest in meaning to `keywords`, best first, shaped as the word stores' hits so the fusion
 * merges them by key. Only the query text is embedded (by the worker, never the passages); the scan reads the
 * workspace's own vectors. Empty, silently, when semantic recall is off, nothing is embedded yet, or the model is not
 * ready within `QUERY_WAIT_MS`.
 */
export async function vectorHits(
	workspace: string,
	keywords: string,
	options: VectorQueryOptions = {},
): Promise<Candidate[]> {
	options.signal?.throwIfAborted();
	const embedder = activeEmbedder(vectorSettings());
	if (!embedder || keywords.trim() === "") return [];
	const scope = {
		workspace,
		model: embedder.model,
		...(options.stores
			? { stores: options.stores }
			: options.records === false
				? { stores: ["summary", "archive", "transcript"] }
				: {}),
	};
	try {
		if (!recallVectors.hasVectors(sharedAgentDb().mirror.db, scope)) return [];
	} catch (error) {
		if (isBusy(error)) return [];
		throw error;
	}
	const deadline = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
	const timer = setTimeout(() => deadline.abort(), QUERY_WAIT_MS);
	let query: Float32Array;
	try {
		[query] = await abortable(embedder.embed([keywords], "query", signal), signal);
		signal.throwIfAborted();
		if (!query?.length || !query.every(Number.isFinite))
			throw new Error("Embedding model returned an invalid query vector.");
		embedderWorked();
	} catch (error) {
		options.signal?.throwIfAborted();
		if (!deadline.signal.aborted) embedderFailed(error);
		return [];
	} finally {
		clearTimeout(timer);
	}
	try {
		return recallVectors
			.search(sharedAgentDb().mirror.db, {
				...scope,
				query,
				limit: PER_LIST,
				minScore: MIN_SIMILARITY,
				...(options.sessionIds ? { sessions: options.sessionIds } : {}),
				...(options.summarySessionIds ? { summarySessions: options.summarySessionIds } : {}),
			})
			.flatMap(decode);
	} catch (error) {
		if (isBusy(error)) return [];
		throw error;
	}
}
