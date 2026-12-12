import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { readWorkspaceIdentity } from "../../../storage/workspace.ts";
import { RECORD_FILE, type RecordHeader, readRecordHeader } from "./record.ts";
import { type Segment, segmentFiles, segmentsIn } from "./segments.ts";

export type HistoryRelation = "this session" | "forked from" | "parent session" | "same repository";

export interface HistorySession {
	/** The session's folder name (its id as a folder name). */
	id: string;
	/** Scope verified from the active checkout or the explicitly inherited parent checkout. */
	workspaceId: string;
	/** Its archive folder. */
	folder: string;
	relation: HistoryRelation;
	record?: RecordHeader;
	segments: Segment[];
	/** Its segment files as `segmentFiles` listed them with `segments`; `historyFiles` lists the folder when absent. */
	segmentFiles?: ReadonlyArray<{ n: number; name: string }>;
}

export type ScopedSession = Omit<HistorySession, "segments">;
export interface HistoryRoots {
	workspaceId: string;
	sessionsRoot: string;
	ownFolders: Array<{ folder: string; relation: Exclude<HistoryRelation, "same repository">; workspaceId: string }>;
}

/** Removed checkouts retain their history. A path reused by a different checkout does not confer access. */
export function matchesWorkspace(record: RecordHeader, key: string, cache?: Map<string, boolean>): boolean {
	if (record.repository !== key) return false;
	const known = cache?.get(record.workspace);
	if (known !== undefined) return known;
	const matches = !fs.existsSync(record.workspace) || readWorkspaceIdentity(record.workspace)?.id === key;
	cache?.set(record.workspace, matches);
	return matches;
}

/** Shared search order and checkout checks for archive reads and indexing. */
export function scopedSessions(input: HistoryRoots, header = readRecordHeader, poll?: () => void): ScopedSession[] {
	const seen = new Set<string>();
	const base: Array<Omit<HistorySession, "segments">> = [];
	const add = (folder: string, relation: HistoryRelation, workspaceId: string, record = header(folder)) => {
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
	const others: Array<{ folder: string; record: RecordHeader }> = [];
	for (const name of names) {
		poll?.();
		if (seen.has(name)) continue;
		const folder = path.join(input.sessionsRoot, name, "archive");
		const record = header(folder);
		if (!record || !matchesWorkspace(record, input.workspaceId, sameCheckout)) continue;
		if (canonicalPath(folder) === path.join(canonicalRoot, name, "archive")) others.push({ folder, record });
	}
	others.sort((a, b) => (b.record.lastActive ?? "").localeCompare(a.record.lastActive ?? ""));
	for (const { folder, record } of others) add(folder, "same repository", input.workspaceId, record);
	return base;
}
export function withSegments(base: readonly ScopedSession[], poll?: () => void): HistorySession[] {
	const sessions: HistorySession[] = [];
	for (const session of base) {
		poll?.();
		const sFiles = segmentFiles(session.folder);
		const segments = segmentsIn(session.folder, sFiles);
		if (session.record || segments.length) sessions.push({ ...session, segments, segmentFiles: sFiles });
	}
	return sessions;
}
/** One file of a session's history: its record, or a segment. */
export interface HistoryFile {
	file: string;
	session: Pick<HistorySession, "id" | "relation">;
	/** `record`, or `segment <n> · <TL;DR>`. */
	label: string;
}

/** The files of `sessions` in search order: each session's record, then its segments newest first. */
export function historyFiles(sessions: readonly HistorySession[]): HistoryFile[] {
	return sessions.flatMap((session) => {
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
}
