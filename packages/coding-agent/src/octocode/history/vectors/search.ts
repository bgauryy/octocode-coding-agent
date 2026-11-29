import { recallVectors } from "../../../../../db/src/api.ts";
import { sharedAgentDb } from "../../../storage/database.ts";
import type { Candidate } from "../fuse.ts";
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
class NotReady extends Error {}

/** A query waits this long for the model (a cold model is still loading): then recall is by words alone. */
const QUERY_WAIT_MS = 2_500;

export interface VectorQueryOptions {
	/** Limits session-bound hits to these sessions. */
	sessionIds?: ReadonlySet<string>;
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
	const embedder = activeEmbedder(vectorSettings());
	if (!embedder || keywords.trim() === "") return [];
	const mirror = sharedAgentDb().mirror.db;
	if (recallVectors.count(mirror, workspace, embedder.model) === 0) return [];
	let timer: NodeJS.Timeout | undefined;
	try {
		const [query] = await Promise.race([
			abortable(embedder.embed([keywords], "query", options.signal), options.signal),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new NotReady("The embedding model is not ready.")), QUERY_WAIT_MS);
			}),
		]);
		embedderWorked();
		return recallVectors
			.search(mirror, {
				workspace,
				model: embedder.model,
				query,
				limit: PER_LIST,
				minScore: MIN_SIMILARITY,
				...(options.sessionIds ? { sessions: options.sessionIds } : {}),
			})
			.map((hit) => ({ ...(JSON.parse(hit.payload) as Candidate), why: "similar meaning" as const }));
	} catch (error) {
		options.signal?.throwIfAborted();
		if (!(error instanceof NotReady)) embedderFailed(error);
		return [];
	} finally {
		clearTimeout(timer);
	}
}
