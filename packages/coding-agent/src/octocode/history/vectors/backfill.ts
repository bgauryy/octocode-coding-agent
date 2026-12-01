import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { PARENT_SESSION_ENV, TEAM_WORKSPACE_ENV } from "@octocodeai/octocode-common/env";
import { recallVectors, type TranscriptCommand, writerErrorKind } from "../../../../../db/src/api.ts";
import { sharedAgentDb, sharedTranscriptWriter } from "../../../storage/database.ts";
import { agentDbPath, transcriptDbPath } from "../../../storage/state-paths.ts";
import { registeredWorkspace, workspaceDb } from "../../../storage/workspace-database.ts";
import { sessionsRoot } from "../../shared/home.ts";
import { archiveFolder, sessionLineage } from "../archive.ts";
import { collectVectorsInWorker } from "../index/client.ts";
import type { CollectVectorsInput } from "./collect-worker.ts";
import { type DocSource, docSources, hashOf, MAX_DOCS, type VectorDoc } from "./doc.ts";
import { abortable, activeEmbedder, embedderFailed, embedderWorked, type Embedder } from "./embedder.ts";
import { vectorSettings } from "./settings.ts";
import { noteDownloadFinished, noteDownloadStarted, recordProgress } from "./status.ts";
import "./worker-embedder.ts";

/** Passages one embedding request holds: the model's memory grows with the batch. */
const BATCH = 16;

export interface BackfillResult {
	/** Records embedded by this pass. */
	embedded: number;
	/** Records still without a vector (a budget ended the pass, or the model failed). */
	pending: number;
}

export interface BackfillOptions {
	signal?: AbortSignal;
	/** Embed at most this many records in this pass; the next pass continues. */
	maxDocs?: number;
	/** Stores beyond the history's (memories, backlog items) and how to list them. */
	sources?: readonly DocSource[];
}

function buildOwnFolders(workspaceId: string, env: NodeJS.ProcessEnv = process.env): CollectVectorsInput["ownFolders"] {
	const seen = new Set<string>();
	const folders: CollectVectorsInput["ownFolders"] = [];
	const add = (folder: string, relation: CollectVectorsInput["ownFolders"][number]["relation"]) => {
		const id = path.basename(path.dirname(folder));
		if (!id || seen.has(id)) return;
		seen.add(id);
		const parentRoot = relation === "parent session" ? env[TEAM_WORKSPACE_ENV] : undefined;
		const ownerId = parentRoot && path.isAbsolute(parentRoot) ? registeredWorkspace(parentRoot).id : workspaceId;
		folders.push({ folder, relation, workspaceId: ownerId });
	};
	const byId = (id: string | undefined, relation: CollectVectorsInput["ownFolders"][number]["relation"]) => {
		if (!id) return;
		try {
			add(archiveFolder(id, env), relation);
		} catch {
			// An id that cannot name a folder has no history.
		}
	};
	add(archiveFolder(undefined, env), "this session");
	for (const id of sessionLineage()) byId(id, "forked from");
	byId(env[PARENT_SESSION_ENV]?.trim(), "parent session");
	return folders;
}

async function runMirrorWrite(command: TranscriptCommand, fallback: () => void): Promise<void> {
	try {
		await sharedTranscriptWriter().submit(command);
	} catch (error) {
		if (writerErrorKind(error) !== "unavailable") throw error;
		fallback();
	}
}

async function pruneStoreKeys(workspace: string, store: string, model: string, keys: string[]): Promise<void> {
	if (keys.length === 0) return;
	await runMirrorWrite({ kind: "recall-prune", workspace, store, model, keys }, () => {
		const mirror = sharedAgentDb().mirror;
		mirror.transaction(() => recallVectors.deleteKeys(mirror.db, workspace, store, model, keys));
	});
}

/**
 * Embeds what this workspace's recall stores hold and has no current vector (new or changed text), newest first, in
 * batches the archive-index worker runs, and prunes vectors of records that are gone. It never throws for an
 * unavailable model (offline, off, download failed): it stops and leaves the vectors it has, and recall uses words.
 * Every vector is filed under this workspace's id, so no other workspace reads it.
 */
export async function backfillVectors(cwd: string, options: BackfillOptions = {}): Promise<BackfillResult> {
	const embedder = activeEmbedder(vectorSettings());
	if (!embedder) return { embedded: 0, pending: 0 };
	const workspace = workspaceDb(cwd).workspace.id;
	const result: BackfillResult = { embedded: 0, pending: 0 };
	let budget = options.maxDocs ?? Number.POSITIVE_INFINITY;

	for (const { store, collect } of options.sources ?? docSources()) {
		options.signal?.throwIfAborted();
		const collected = collect(cwd);
		const known = recallVectors.known(sharedAgentDb().mirror.db, workspace, store, embedder.model);
		const todo = collected.docs.filter((doc) => known.get(doc.key) !== hashOf(embedder.model, doc.text));
		let done = 0;
		let stopped = false;
		for (let at = 0; at < todo.length && !stopped && budget > 0; at += BATCH) {
			const batch = todo.slice(at, at + Math.min(BATCH, budget));
			stopped = !(await embedBatch(embedder, workspace, batch, options.signal));
			if (stopped) break;
			done += batch.length;
			result.embedded += batch.length;
			budget -= batch.length;
			await yieldTurn();
		}
		result.pending += todo.length - done;
		if (stopped) return finish(result);
		if (collected.complete && done === todo.length) {
			const keep = new Set(collected.docs.map((doc) => doc.key));
			const staleKeys = [...known.keys()].filter((key) => !keep.has(key));
			await pruneStoreKeys(workspace, store, embedder.model, staleKeys);
		}
	}

	options.signal?.throwIfAborted();
	const historyBatch = await collectVectorsInWorker(
		{
			mirrorFile: transcriptDbPath(agentDbPath()),
			workspaceId: workspace,
			model: embedder.model,
			maxDocs: Number.isFinite(budget) ? budget : MAX_DOCS * 3,
			sessionsRoot: sessionsRoot(),
			ownFolders: buildOwnFolders(workspace),
		},
		options.signal,
	);

	for (const storeBatch of historyBatch.stores) {
		options.signal?.throwIfAborted();
		let done = 0;
		let stopped = false;
		for (let at = 0; at < storeBatch.todo.length && !stopped && budget > 0; at += BATCH) {
			const batch = storeBatch.todo.slice(at, at + Math.min(BATCH, budget));
			stopped = !(await embedBatch(embedder, workspace, batch, options.signal));
			if (stopped) break;
			done += batch.length;
			result.embedded += batch.length;
			budget -= batch.length;
			await yieldTurn();
		}
		result.pending += storeBatch.totalTodo - done;
		if (stopped) return finish(result);
		if (storeBatch.complete && done === storeBatch.totalTodo && storeBatch.staleKeys.length > 0)
			await pruneStoreKeys(workspace, storeBatch.store, embedder.model, storeBatch.staleKeys);
	}

	return finish(result);
}

/** Records the pass for `/memory embeddings`. */
function finish(result: BackfillResult): BackfillResult {
	recordProgress({ ...result, at: Date.now() });
	return result;
}

/** Embeds and stores `batch`; false when the model failed (a failure the caller must not retry at once). */
async function embedBatch(
	embedder: Embedder,
	workspace: string,
	batch: readonly VectorDoc[],
	signal?: AbortSignal,
): Promise<boolean> {
	let vectors: Float32Array[];
	noteDownloadStarted(embedder.model);
	try {
		vectors = await abortable(
			embedder.embed(
				batch.map((doc) => doc.text),
				"passage",
				signal,
			),
			signal,
		);
	} catch (error) {
		signal?.throwIfAborted();
		embedderFailed(error);
		return false;
	}
	embedderWorked();
	noteDownloadFinished();
	const rows = batch.map((doc, at) => ({
		workspace,
		store: doc.store,
		key: doc.key,
		model: embedder.model,
		hash: hashOf(embedder.model, doc.text),
		vector: vectors[at],
		payload: JSON.stringify(doc.candidate),
		...(doc.scope ? { scope: doc.scope } : {}),
		...(doc.session ? { session: doc.session } : {}),
	}));
	await runMirrorWrite({ kind: "recall-put", rows }, () => {
		const mirror = sharedAgentDb().mirror;
		mirror.transaction(() => recallVectors.put(mirror.db, rows));
	});
	return true;
}
