import fs from "node:fs";
import { formatAnchor } from "@octocodeai/octocode-contracts/evidence";
import { compactions, transcripts } from "../../../../../db/src/api.ts";
import { sharedAgentDb } from "../../../storage/database.ts";
import { analyzeLines } from "../rank/analyze.ts";
import { entryKey, oneLine } from "../recall-hits.ts";
import { formatPassageId } from "../passage-id.ts";
import { transcriptText } from "../transcript-text.ts";
import { type HistoryFile, type HistorySession } from "../transcripts.ts";
import path from "node:path";
import { type Collected, embedText, MAX_DOCS, newest, type VectorDoc } from "./doc.ts";

/** Passages shorter than this say nothing to embed (a heading, a one-word message). */
const MIN_CHARS = 24;

const millis = (time: unknown): number => {
	const at = typeof time === "string" ? Date.parse(time) : Number.NaN;
	return Number.isFinite(at) ? at : 0;
};

/** The passages of the archive files of `files` (what a word search ranks), keyed and labelled as its hits are. */
export function archiveDocs(files: readonly HistoryFile[], sessions: readonly HistorySession[]): Collected {
	const ended = new Map<string, number>();
	for (const session of sessions)
		for (const segment of session.segments) ended.set(`${session.id}/${segment.n}`, millis(segment.to));
	const docs: VectorDoc[] = [];
	for (const { file, session, label } of files) {
		let lines: string[];
		try {
			lines = fs.readFileSync(file, "utf8").split("\n");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code) continue;
			throw error;
		}
		const name = path.basename(file);
		const time = ended.get(`${session.id}/${/segment-(\d+)/.exec(name)?.[1] ?? ""}`) ?? 0;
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
			docs.push({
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
	}
	return newest(docs);
}

/** The user and assistant messages of `sessions`, read from the transcript mirror. */
export function transcriptDocs(sessions: readonly HistorySession[]): Collected {
	const mirror = sharedAgentDb().mirror.db;
	const docs: VectorDoc[] = [];
	for (const session of sessions)
		for (const json of transcripts.entries(mirror, session.id)) {
			let entry: unknown;
			try {
				entry = JSON.parse(json);
			} catch {
				continue;
			}
			const said = transcriptText(entry);
			const entryId = (entry as { id?: unknown }).id;
			if (!said || typeof entryId !== "string" || !["user", "assistant"].includes(said.role)) continue;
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
	return newest(docs);
}

/** The compaction summaries filed for `workspace`, whichever session wrote them (a word search reads them the same way). */
export function summaryDocs(workspace: string, sessions: readonly HistorySession[]): Collected {
	const mirror = sharedAgentDb().mirror.db;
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
