import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { type Db, recallVectors, transcripts } from "../../../../../db/src/api.ts";
import { readWorkspaceIdentity } from "../../../storage/workspace.ts";
import { RECORD_FILE, type RecordHeader, readRecordHeader } from "../archive/record.ts";
import { segmentFiles, segmentsIn } from "../archive/segments.ts";
import { type Collected, hashOf, MAX_DOCS, type VectorDoc } from "./doc.ts";
import {
	archiveDocs,
	type HistoryRelation,
	parseSessionTranscriptDocs,
	type ScopedHistoryFile,
	type ScopedHistorySession,
	summaryDocs,
} from "./history-docs.ts";

const CACHE_LIMIT = 2048;

export interface CollectVectorsInput {
	mirrorFile: string;
	workspaceId: string;
	model: string;
	maxDocs: number;
	sessionsRoot: string;
	ownFolders: Array<{ folder: string; relation: Exclude<HistoryRelation, "same repository">; workspaceId: string }>;
}

export interface CollectedStoreBatch {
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

function putBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
	map.delete(key);
	if (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value!);
	map.set(key, value);
}

function resolveWorkerHistoryScope(
	input: CollectVectorsInput,
	poll: () => void,
): {
	sessions: ScopedHistorySession[];
	files: ScopedHistoryFile[];
} {
	const seen = new Set<string>();
	const base: Array<Omit<ScopedHistorySession, "segments">> = [];
	const add = (folder: string, relation: HistoryRelation, workspaceId: string, record = readRecordHeader(folder)) => {
		const id = path.basename(path.dirname(folder));
		if (!id || seen.has(id)) return;
		seen.add(id);
		base.push({ id, workspaceId, folder, relation, ...(record ? { record } : {}) });
	};
	for (const own of input.ownFolders) add(own.folder, own.relation, own.workspaceId);
	let names: string[] = [];
	try {
		names = fs.readdirSync(input.sessionsRoot);
	} catch {
		// No sessions folder: only `ownFolders` apply.
	}
	const canonicalRoot = canonicalPath(input.sessionsRoot);
	const sameCheckout = new Map<string, boolean>();
	const ours = (workspace: string) => {
		let known = sameCheckout.get(workspace);
		if (known === undefined) {
			known = !fs.existsSync(workspace) || readWorkspaceIdentity(workspace)?.id === input.workspaceId;
			sameCheckout.set(workspace, known);
		}
		return known;
	};
	const others: Array<{ folder: string; record: RecordHeader }> = [];
	for (const name of names) {
		poll();
		if (seen.has(name)) continue;
		const folder = path.join(input.sessionsRoot, name, "archive");
		const record = readRecordHeader(folder);
		if (record?.repository !== input.workspaceId || !ours(record.workspace)) continue;
		if (canonicalPath(folder) === path.join(canonicalRoot, name, "archive")) others.push({ folder, record });
	}
	others.sort((a, b) => (b.record.lastActive ?? "").localeCompare(a.record.lastActive ?? ""));
	for (const { folder, record } of others) add(folder, "same repository", input.workspaceId, record);
	const sessions: ScopedHistorySession[] = [];
	for (const session of base) {
		poll();
		const sFiles = segmentFiles(session.folder);
		const segments = segmentsIn(session.folder, sFiles);
		if (session.record || segments.length) sessions.push({ ...session, segments, segmentFiles: sFiles });
	}
	const files = sessions.flatMap((session): ScopedHistoryFile[] => {
		const tldr = new Map(session.segments.map((segment) => [segment.n, segment.tldr]));
		const record = session.record
			? [{ file: path.join(session.folder, RECORD_FILE), session, label: "record: goal and ending" }]
			: [];
		const segments = [...(session.segmentFiles ?? segmentFiles(session.folder))].reverse().map(({ n, name }) => ({
			file: path.join(session.folder, name),
			session,
			label: `segment ${n}${tldr.get(n) ? ` · ${tldr.get(n)}` : ""}`,
		}));
		return [...record, ...segments];
	});
	return { sessions, files };
}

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
	sessions: readonly ScopedHistorySession[],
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
			putBounded(transcriptSessionCache, cacheKey, {
				mark,
				relation: session.relation,
				model: input.model,
				entries: cleanRefs,
			});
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
	const { sessions, files } = resolveWorkerHistoryScope(input, poll);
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
