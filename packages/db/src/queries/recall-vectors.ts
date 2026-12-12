import type { DatabaseSync } from "node:sqlite";
import { keptStatement } from "../statements.ts";

/**
 * Semantic-recall vectors in the transcript mirror (`AgentDb.mirror.db`): one L2-normalized Float32 BLOB per recalled
 * record (an archive passage, transcript entry, compaction summary, memory or backlog item), with the `payload` a hit is
 * shown from. Every row carries its `workspace_id`, and a memory its `scope`; a search names one workspace and scores
 * only that workspace's rows, so one workspace's text never reaches another's results. The scan is exact cosine in JS
 * (a dot product of normalized vectors): at history scale it needs no index. `model` keeps vectors of different
 * models apart, so a model change never mixes spaces.
 */

const TABLE = `
CREATE TABLE IF NOT EXISTS recall_vectors (
  workspace_id TEXT NOT NULL, store TEXT NOT NULL, key TEXT NOT NULL, model TEXT NOT NULL,
  scope TEXT, session_id TEXT, hash TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(workspace_id, store, key, model)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS recall_vectors_session ON recall_vectors(session_id);`;

export interface VectorRow {
	workspace: string;
	store: string;
	key: string;
	model: string;
	/** Digest of the embedded text and model: an unchanged record keeps its vector. */
	hash: string;
	vector: Float32Array;
	/** What a hit is shown from (the caller's JSON). */
	payload: string;
	/** A memory's scope. */
	scope?: string;
	/** The session a transcript entry or archive passage belongs to. */
	session?: string;
}

export interface VectorQuery {
	workspace: string;
	model: string;
	/** An L2-normalized query vector of the model's dimension. */
	query: Float32Array;
	limit: number;
	stores?: readonly string[];
	/** Archive and transcript rows must be in one of these sessions; other stores are unaffected. */
	sessions?: ReadonlySet<string>;
	/** Only an explicit session focus restricts summaries. Unfocused search includes summaries with no archive. */
	summarySessions?: ReadonlySet<string>;
	/** Hits scoring below this cosine are dropped (default 0). */
	minScore?: number;
}

export interface VectorHit {
	store: string;
	key: string;
	scope: string | undefined;
	session: string | undefined;
	payload: string;
	score: number;
}

/** Stores whose hits are limited to a set of sessions (`VectorQuery.sessions`); a summary or a note is not. */
const SESSION_BOUND = new Set(["archive", "transcript"]);

const tableMade = new WeakSet<DatabaseSync>();

/** Makes the table once per connection (a write path calls this inside its transaction). */
export function ensure(db: DatabaseSync): void {
	if (tableMade.has(db)) return;
	db.exec(TABLE);
	tableMade.add(db);
}

const hasTable = (db: DatabaseSync): boolean =>
	Boolean(keptStatement(db, "SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name='recall_vectors'").get());

const blob = (vector: Float32Array): Uint8Array => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);

/** Stores `rows`, replacing a key's earlier vector. */
export function put(db: DatabaseSync, rows: readonly VectorRow[]): void {
	if (rows.length === 0) return;
	ensure(db);
	const statement = keptStatement(
		db,
		`INSERT OR REPLACE INTO recall_vectors(workspace_id, store, key, model, scope, session_id, hash, dim, vector, payload)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	for (const row of rows)
		statement.run(
			row.workspace,
			row.store,
			row.key,
			row.model,
			row.scope ?? null,
			row.session ?? null,
			row.hash,
			row.vector.length,
			blob(row.vector),
			row.payload,
		);
}

/** The hash of every stored key of one workspace's store and model. */
export function known(db: DatabaseSync, workspace: string, store: string, model: string): Map<string, string> {
	if (!hasTable(db)) return new Map();
	const rows = keptStatement(
		db,
		"SELECT key, hash FROM recall_vectors WHERE workspace_id = ? AND store = ? AND model = ?",
	).all(workspace, store, model) as Array<{ key: string; hash: string }>;
	return new Map(rows.map((row) => [row.key, row.hash]));
}

/** Deletes the named `keys` of one workspace's store and model with one prepared statement. */
export function deleteKeys(
	db: DatabaseSync,
	workspace: string,
	store: string,
	model: string,
	keys: readonly string[],
): void {
	if (keys.length === 0 || !hasTable(db)) return;
	const remove = keptStatement(
		db,
		"DELETE FROM recall_vectors WHERE workspace_id = ? AND store = ? AND key = ? AND model = ?",
	);
	for (const key of keys) remove.run(workspace, store, key, model);
}

/** Deletes the keys of one workspace's store and model that are not in `keep`. */
export function prune(
	db: DatabaseSync,
	workspace: string,
	store: string,
	model: string,
	keep: ReadonlySet<string>,
): void {
	const stale: string[] = [];
	for (const key of known(db, workspace, store, model).keys()) if (!keep.has(key)) stale.push(key);
	deleteKeys(db, workspace, store, model, stale);
}

type VectorScope = Pick<VectorQuery, "workspace" | "model" | "stores">;

function scanScope(query: VectorScope) {
	const stores = query.stores ? ` AND store IN (${query.stores.map(() => "?").join(",")})` : "";
	return {
		where: `workspace_id = ? AND model = ?${stores}`,
		params: [query.workspace, query.model, ...(query.stores ?? [])],
	};
}

/** Stop on the first eligible store before requesting a query embedding. */
export function hasVectors(db: DatabaseSync, query: VectorScope): boolean {
	if (!hasTable(db)) return false;
	const { where, params } = scanScope(query);
	return Boolean(db.prepare(`SELECT 1 FROM recall_vectors WHERE ${where} LIMIT 1`).get(...params));
}

/** Vectors a workspace holds for `model`. */
export function count(db: DatabaseSync, workspace: string, model: string): number {
	if (!hasTable(db)) return 0;
	const row = keptStatement(db, "SELECT COUNT(*) AS n FROM recall_vectors WHERE workspace_id = ? AND model = ?").get(
		workspace,
		model,
	) as { n: number };
	return row.n;
}

const IDS = "SELECT value FROM json_each(?)";

/** Drops the vectors of the sessions `ids` (transcript entries, passages and summaries of erased sessions). */
export function eraseSessions(db: DatabaseSync, ids: readonly string[]): void {
	if (hasTable(db) && ids.length > 0) {
		ensure(db);
		keptStatement(db, `DELETE FROM recall_vectors WHERE session_id IN (${IDS})`).run(JSON.stringify([...new Set(ids)]));
	}
}

/** Drops the transcript-entry vectors of `ids` whose transcript is no longer stored (retention expired it). */
export function eraseExpiredTranscripts(db: DatabaseSync, ids: readonly string[]): void {
	if (hasTable(db) && ids.length > 0) {
		ensure(db);
		keptStatement(
			db,
			`DELETE FROM recall_vectors WHERE store = 'transcript' AND session_id IN (${IDS})
			 AND session_id NOT IN (SELECT session_id FROM session_transcripts)`,
		).run(JSON.stringify([...new Set(ids)]));
	}
}

/**
 * Drops the vectors of `workspace` that a workspace purge (`purge.workspace`) takes the source of, and keeps the rest:
 * the purge deletes the workspace's own memories and backlog items and the data of every session but `kept`, and leaves
 * global and project memories (`memories WHERE workspace_id`), so their vectors stay.
 */
export function purgeWorkspace(db: DatabaseSync, workspace: string, kept: readonly string[]): void {
	if (hasTable(db))
		db.prepare(
			`DELETE FROM recall_vectors WHERE workspace_id = ? AND COALESCE(session_id, '') NOT IN (${IDS})
			 AND NOT (store = 'memory' AND scope IN ('global', 'project'))`,
		).run(workspace, JSON.stringify([...new Set(kept)]));
}

/** Drops every vector except those of the sessions in `kept` (a purge of everything). */
export function keepOnly(db: DatabaseSync, kept: readonly string[]): void {
	if (hasTable(db))
		db.prepare(`DELETE FROM recall_vectors WHERE COALESCE(session_id, '') NOT IN (${IDS})`).run(
			JSON.stringify([...new Set(kept)]),
		);
}

/** The best `limit` rows of `query.workspace` by cosine, best first (ties by key). Scans vectors without `payload` and loads `payload` only for the winning `limit` rows. */
export function search(db: DatabaseSync, query: VectorQuery): VectorHit[] {
	if (!hasTable(db) || !Number.isSafeInteger(query.limit) || query.limit <= 0) return [];
	const { where, params } = scanScope(query);
	const rows = db
		.prepare(`SELECT store, key, scope, session_id, dim, vector FROM recall_vectors WHERE ${where}`)
		.iterate(...params) as Iterable<{
		store: string;
		key: string;
		scope: string | null;
		session_id: string | null;
		dim: number;
		vector: Uint8Array;
	}>;
	const min = query.minScore ?? 0;
	const q = query.query;
	const qLen = q.length;
	const winners: Array<Omit<VectorHit, "payload">> = [];
	for (const row of rows) {
		if (row.dim !== qLen || row.vector.byteLength !== qLen * 4) continue;
		if (query.sessions && SESSION_BOUND.has(row.store) && !query.sessions.has(row.session_id ?? "")) continue;
		if (row.store === "summary" && query.summarySessions && !query.summarySessions.has(row.session_id ?? "")) continue;
		const vector =
			(row.vector.byteOffset & 3) === 0
				? new Float32Array(row.vector.buffer, row.vector.byteOffset, qLen)
				: new Float32Array(
						row.vector.buffer.slice(row.vector.byteOffset, row.vector.byteOffset + row.vector.byteLength),
					);
		let score = 0;
		for (let at = 0; at < qLen; at++) score += vector[at] * q[at];
		if (!Number.isFinite(score) || score < min) continue;
		// Keep only the requested leaders, sorted by cosine then stable identity. Most rows miss the cut.
		const last = winners.at(-1);
		if (winners.length >= query.limit && last && score < last.score) continue;
		let lo = 0,
			hi = winners.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			const candidate = winners[mid];
			if (
				candidate.score > score ||
				(candidate.score === score &&
					(candidate.key < row.key || (candidate.key === row.key && candidate.store < row.store)))
			)
				lo = mid + 1;
			else hi = mid;
		}
		if (lo >= query.limit) continue;
		winners.splice(lo, 0, {
			store: row.store,
			key: row.key,
			scope: row.scope ?? undefined,
			session: row.session_id ?? undefined,
			score,
		});
		if (winners.length > query.limit) winners.pop();
	}
	if (winners.length === 0) return [];
	const getPayload = keptStatement(
		db,
		"SELECT payload FROM recall_vectors WHERE workspace_id = ? AND store = ? AND key = ? AND model = ?",
	);
	const hits: VectorHit[] = [];
	for (const winner of winners) {
		const row = getPayload.get(query.workspace, winner.store, winner.key, query.model) as
			| { payload: string }
			| undefined;
		if (row) hits.push({ ...winner, payload: row.payload });
	}
	return hits;
}
