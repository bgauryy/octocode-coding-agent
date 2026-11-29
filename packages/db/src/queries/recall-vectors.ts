import type { DatabaseSync } from "node:sqlite";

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
  PRIMARY KEY(workspace_id, store, key, model)) WITHOUT ROWID;`;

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
	Boolean(db.prepare("SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name='recall_vectors'").get());

const blob = (vector: Float32Array): Uint8Array => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);

/** Stores `rows`, replacing a key's earlier vector. */
export function put(db: DatabaseSync, rows: readonly VectorRow[]): void {
	ensure(db);
	const statement = db.prepare(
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
	const rows = db
		.prepare("SELECT key, hash FROM recall_vectors WHERE workspace_id = ? AND store = ? AND model = ?")
		.all(workspace, store, model) as Array<{ key: string; hash: string }>;
	return new Map(rows.map((row) => [row.key, row.hash]));
}

/** Deletes the keys of one workspace's store and model that are not in `keep`. */
export function prune(
	db: DatabaseSync,
	workspace: string,
	store: string,
	model: string,
	keep: ReadonlySet<string>,
): void {
	for (const key of known(db, workspace, store, model).keys())
		if (!keep.has(key))
			db.prepare("DELETE FROM recall_vectors WHERE workspace_id = ? AND store = ? AND key = ? AND model = ?").run(
				workspace,
				store,
				key,
				model,
			);
}

/** Vectors a workspace holds for `model`. */
export function count(db: DatabaseSync, workspace: string, model: string): number {
	if (!hasTable(db)) return 0;
	const row = db
		.prepare("SELECT COUNT(*) AS n FROM recall_vectors WHERE workspace_id = ? AND model = ?")
		.get(workspace, model) as { n: number };
	return row.n;
}

const IDS = "SELECT value FROM json_each(?)";

/** Drops the vectors of the sessions `ids` (transcript entries, passages and summaries of erased sessions). */
export function eraseSessions(db: DatabaseSync, ids: readonly string[]): void {
	if (hasTable(db) && ids.length > 0)
		db.prepare(`DELETE FROM recall_vectors WHERE session_id IN (${IDS})`).run(JSON.stringify([...new Set(ids)]));
}

/** Drops the transcript-entry vectors of `ids` whose transcript is no longer stored (retention expired it). */
export function eraseExpiredTranscripts(db: DatabaseSync, ids: readonly string[]): void {
	if (hasTable(db) && ids.length > 0)
		db.prepare(
			`DELETE FROM recall_vectors WHERE store = 'transcript' AND session_id IN (${IDS})
			 AND session_id NOT IN (SELECT session_id FROM session_transcripts)`,
		).run(JSON.stringify([...new Set(ids)]));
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

/** The best `limit` rows of `query.workspace` by cosine, best first (ties by key). */
export function search(db: DatabaseSync, query: VectorQuery): VectorHit[] {
	if (!hasTable(db)) return [];
	const stores = query.stores ? ` AND store IN (${query.stores.map(() => "?").join(",")})` : "";
	const rows = db
		.prepare(
			`SELECT store, key, scope, session_id, payload, dim, vector FROM recall_vectors
			 WHERE workspace_id = ? AND model = ?${stores}`,
		)
		.all(query.workspace, query.model, ...(query.stores ?? [])) as Array<{
		store: string;
		key: string;
		scope: string | null;
		session_id: string | null;
		payload: string;
		dim: number;
		vector: Uint8Array;
	}>;
	const min = query.minScore ?? 0;
	const hits: VectorHit[] = [];
	for (const row of rows) {
		if (row.dim !== query.query.length) continue;
		if (query.sessions && SESSION_BOUND.has(row.store) && !query.sessions.has(row.session_id ?? "")) continue;
		const vector = new Float32Array(
			row.vector.buffer.slice(row.vector.byteOffset, row.vector.byteOffset + row.vector.byteLength),
		);
		let score = 0;
		for (let at = 0; at < vector.length; at++) score += vector[at] * query.query[at];
		if (score >= min)
			hits.push({
				store: row.store,
				key: row.key,
				scope: row.scope ?? undefined,
				session: row.session_id ?? undefined,
				payload: row.payload,
				score,
			});
	}
	return hits.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1)).slice(0, query.limit);
}
