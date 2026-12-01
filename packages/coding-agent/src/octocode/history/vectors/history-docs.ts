import fs from "node:fs";
import path from "node:path";
import { formatAnchor } from "@octocodeai/octocode-contracts/evidence";
import { compactions, type Db, transcripts } from "../../../../../db/src/api.ts";
import type { RecordHeader } from "../archive/record.ts";
import type { Segment } from "../archive/segments.ts";
import { formatPassageId } from "../passage-id.ts";
import { analyzeLines } from "../rank/analyze.ts";
import { entryKey, oneLine } from "../recall-key.ts";
import { transcriptText } from "../transcript-text.ts";
import { type Collected, embedText, MAX_DOCS, newest, type VectorDoc } from "./doc.ts";

/** Passages shorter than this say nothing to embed (a heading, a one-word message). */
const MIN_CHARS = 24;
const CACHE_LIMIT = 2048;

export type HistoryRelation = "this session" | "forked from" | "parent session" | "same repository";

export interface ScopedHistorySession {
	id: string;
	workspaceId: string;
	folder: string;
	relation: HistoryRelation;
	record?: RecordHeader;
	segments: Segment[];
	segmentFiles?: ReadonlyArray<{ n: number; name: string }>;
}

export interface ScopedHistoryFile {
	file: string;
	session: Pick<ScopedHistorySession, "id" | "relation">;
	label: string;
}

const millis = (time: unknown): number => {
	const at = typeof time === "string" ? Date.parse(time) : Number.NaN;
	return Number.isFinite(at) ? at : 0;
};

const archiveFileCache = new Map<string, { stamp: string; docs: VectorDoc[] }>();

function putBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
	map.delete(key);
	if (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value!);
	map.set(key, value);
}

/** Parses user and assistant transcript passages for one session using SQL pre-filtering and finalized page reads. */
export function parseSessionTranscriptDocs(
	mirror: Db,
	session: Pick<ScopedHistorySession, "id" | "relation">,
): VectorDoc[] {
	const docs: VectorDoc[] = [];
	for (let after = -1; ;) {
		const page = transcripts.userAssistantEntriesPage(mirror, session.id, after, 128);
		if (page.length === 0) break;
		after = page.at(-1)!.position;
		for (const { data: json } of page) {
			let entry: unknown;
			try {
				entry = JSON.parse(json);
			} catch {
				continue;
			}
			const said = transcriptText(entry);
			const entryId = (entry as { id?: unknown }).id;
			if (!said || typeof entryId !== "string" || (said.role !== "user" && said.role !== "assistant")) continue;
			const text = embedText(said.text);
			if (text.length < MIN_CHARS) continue;
			const id = formatAnchor({ kind: "transcript", sessionId: session.id, entryId });
			const time = millis(said.time);
			const key = entryKey(session.id, entryId);
			docs.push({
				store: "transcript",
				key,
				text,
				session: session.id,
				time,
				candidate: {
					store: "transcript",
					key,
					id,
					title: `${id} · ${session.id} (${session.relation}) · transcript ${said.role}${said.time ? ` · ${said.time}` : ""}`,
					lines: [`  ${oneLine(text)}`],
					...(time ? { time } : {}),
					text,
				},
			});
		}
	}
	return docs;
}

/** The passages of the archive files of `files`, reusing cached passages while `(size, mtimeMs, ino)` stays unchanged. */
export function archiveDocs(
	files: readonly ScopedHistoryFile[],
	sessions: readonly ScopedHistorySession[],
	poll?: () => void,
): Collected {
	const ended = new Map<string, number>();
	for (const session of sessions)
		for (const segment of session.segments) ended.set(`${session.id}/${segment.n}`, millis(segment.to));
	const docs: VectorDoc[] = [];
	for (const { file, session, label } of files) {
		poll?.();
		const name = path.basename(file);
		const time = ended.get(`${session.id}/${/^(\d+)-/.exec(name)?.[1] ?? /segment-(\d+)/.exec(name)?.[1] ?? ""}`) ?? 0;
		const cacheKey = `${file}\0${session.id}\0${session.relation}\0${label}\0${time}`;
		let stat: fs.Stats | undefined;
		try {
			stat = fs.statSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code) continue;
			throw error;
		}
		if (!stat.isFile()) continue;
		const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
		const hit = archiveFileCache.get(cacheKey);
		if (hit?.stamp === stamp) {
			docs.push(...hit.docs);
			continue;
		}
		let lines: string[];
		try {
			lines = fs.readFileSync(file, "utf8").split("\n");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code) continue;
			throw error;
		}
		const fileDocs: VectorDoc[] = [];
		for (const passage of analyzeLines(file, lines)) {
			const text = embedText(
				lines
					.slice(passage.start, passage.end + 1)
					.join(" ")
					.replace(/^#+ \w+\s*/g, ""),
			);
			if (text.length < MIN_CHARS) continue;
			const first = passage.start + 1;
			const id = formatPassageId({ sessionId: session.id, name, line: first });
			fileDocs.push({
				store: "archive",
				key: `passage:${file}:${first}`,
				text,
				session: session.id,
				time,
				candidate: {
					store: "archive",
					key: `passage:${file}:${first}`,
					id,
					title: `${file} · ${session.id} (${session.relation}) · ${label} · lines ${first}\u2013${passage.end + 1} · ${id}`,
					lines: [`  ${oneLine(text)}`],
					...(time ? { time } : {}),
					text,
				},
			});
		}
		putBounded(archiveFileCache, cacheKey, { stamp, docs: fileDocs });
		docs.push(...fileDocs);
	}
	return newest(docs);
}

/** The compaction summaries filed for `workspace`, whichever session wrote them (a word search reads them the same way). */
export function summaryDocs(mirror: Db, workspace: string, sessions: readonly ScopedHistorySession[]): Collected {
	const relation = new Map(sessions.map((session) => [session.id, session.relation]));
	const docs = compactions.forWorkspace(mirror, workspace, MAX_DOCS + 1).map((row): VectorDoc => {
		const id = `compaction:${row.sessionId}:${row.entryId}`;
		return {
			store: "summary",
			key: id,
			text: embedText(row.summary),
			session: row.sessionId,
			time: row.committedAt ?? 0,
			candidate: {
				store: "summary",
				key: id,
				id,
				title: `${id} · ${row.sessionId} (${relation.get(row.sessionId) ?? "same repository"}) · compaction summary`,
				lines: [`  ${oneLine(row.summary)}`],
				text: row.summary,
				...(row.committedAt ? { time: row.committedAt } : {}),
			},
		};
	});
	return newest(docs);
}
