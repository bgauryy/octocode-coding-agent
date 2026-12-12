import { type Db, recallVectors, transcripts } from "../../../../../db/src/api.ts";
import { putBounded } from "../../../utils/bounded-map.ts";
import {
	scopedSessions,
	withSegments,
	historyFiles,
	type HistorySession,
	type HistoryRelation,
	type HistoryRoots,
} from "../archive/scope.ts";
import { type Collected, hashOf, MAX_DOCS, type VectorDoc } from "./doc.ts";
import { archiveDocs, parseSessionTranscriptDocs, summaryDocs } from "./history-docs.ts";

const CACHE_LIMIT = 2048;

export interface CollectVectorsInput extends HistoryRoots {
	mirrorFile: string;
	model: string;
	maxDocs: number;
}

interface CollectedStoreBatch {
	store: "summary" | "archive" | "transcript";
	todo: VectorDoc[];
	totalTodo: number;
	complete: boolean;
	staleKeys: string[];
}

export interface CollectedHistoryBatch {
	stores: CollectedStoreBatch[];
}

interface CleanEntryRef {
	key: string;
	hash: string;
	time: number;
}

const transcriptSessionCache = new Map<
	string,
	{ mark: string; relation: HistoryRelation; model: string; entries: CleanEntryRef[] }
>();

function diffCollected(
	mirror: Db,
	workspaceId: string,
	store: "summary" | "archive",
	model: string,
	collected: Collected,
	budget: number,
): CollectedStoreBatch {
	const known = recallVectors.known(mirror, workspaceId, store, model);
	const todoAll = collected.docs.filter((doc) => known.get(doc.key) !== hashOf(model, doc.text));
	const keep = collected.complete ? new Set(collected.docs.map((doc) => doc.key)) : undefined;
	const staleKeys = keep ? [...known.keys()].filter((key) => !keep.has(key)) : [];
	return {
		store,
		todo: todoAll.slice(0, Math.max(0, budget)),
		totalTodo: todoAll.length,
		complete: collected.complete,
		staleKeys,
	};
}

async function diffTranscriptStore(
	mirror: Db,
	input: CollectVectorsInput,
	sessions: readonly HistorySession[],
	budget: number,
	check: () => Promise<void>,
): Promise<CollectedStoreBatch> {
	const marks = transcripts.sessionWatermarks(
		mirror,
		sessions.map((session) => session.id),
	);
	const known = recallVectors.known(mirror, input.workspaceId, "transcript", input.model);
	type RankedEntry = { key: string; time: number; doc?: VectorDoc };
	const allEntries: RankedEntry[] = [];
	let step = 0;
	for (const session of sessions) {
		const mark = marks.get(session.id);
		if (!mark) continue;
		if ((++step & 7) === 0) await check();
		const cacheKey = `${input.mirrorFile}\0${session.id}`;
		const cached = transcriptSessionCache.get(cacheKey);
		if (
			cached &&
			cached.mark === mark &&
			cached.relation === session.relation &&
			cached.model === input.model &&
			cached.entries.every(({ key, hash }) => known.get(key) === hash)
		) {
			for (const entry of cached.entries) allEntries.push({ key: entry.key, time: entry.time });
			continue;
		}
		const docs = parseSessionTranscriptDocs(mirror, session);
		let allClean = true;
		const cleanRefs: CleanEntryRef[] = [];
		for (const doc of docs) {
			const hash = hashOf(input.model, doc.text);
			const isClean = known.get(doc.key) === hash;
			if (!isClean) allClean = false;
			cleanRefs.push({ key: doc.key, hash, time: doc.time });
			allEntries.push(isClean ? { key: doc.key, time: doc.time } : { key: doc.key, time: doc.time, doc });
		}
		if (allClean)
			putBounded(
				transcriptSessionCache,
				cacheKey,
				{
					mark,
					relation: session.relation,
					model: input.model,
					entries: cleanRefs,
				},
				CACHE_LIMIT,
			);
		else transcriptSessionCache.delete(cacheKey);
	}
	allEntries.sort((a, b) => b.time - a.time || (a.key < b.key ? -1 : 1));
	const complete = allEntries.length <= MAX_DOCS;
	const kept = allEntries.slice(0, MAX_DOCS);
	const todoAll: VectorDoc[] = [];
	for (const entry of kept) if (entry.doc) todoAll.push(entry.doc);
	const keepSet = complete ? new Set(kept.map((entry) => entry.key)) : undefined;
	const staleKeys = keepSet ? [...known.keys()].filter((key) => !keepSet.has(key)) : [];
	return {
		store: "transcript",
		todo: todoAll.slice(0, Math.max(0, budget)),
		totalTodo: todoAll.length,
		complete,
		staleKeys,
	};
}

/** Collects and SHA-1 diffs `summary`, `archive` and `transcript` stores off the main thread, returning at most `maxDocs` docs. */
export async function collectHistoryVectors(
	mirror: Db,
	input: CollectVectorsInput,
	check: () => Promise<void>,
	poll: () => void,
): Promise<CollectedHistoryBatch> {
	const sessions = withSegments(scopedSessions(input, undefined, poll), poll);
	const files = historyFiles(sessions);
	await check();
	let budget = input.maxDocs;
	const summary = diffCollected(
		mirror,
		input.workspaceId,
		"summary",
		input.model,
		summaryDocs(mirror, input.workspaceId, sessions),
		budget,
	);
	budget = Math.max(0, budget - summary.todo.length);
	await check();
	const archive = diffCollected(
		mirror,
		input.workspaceId,
		"archive",
		input.model,
		archiveDocs(files, sessions, poll),
		budget,
	);
	budget = Math.max(0, budget - archive.todo.length);
	await check();
	const transcript = await diffTranscriptStore(mirror, input, sessions, budget, check);
	return { stores: [summary, archive, transcript] };
}
