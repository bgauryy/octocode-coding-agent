import path from "node:path";
import { formatAnchor, parseAnchor } from "@octocodeai/octocode-contracts/evidence";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { compactions, sessions as sessionRows, transcriptSearch } from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { clip } from "../shared/text.ts";
import { SEGMENT_NAME } from "./archive/segments.ts";
import type { Candidate } from "./fuse.ts";
import { formatPassageId } from "./passage-id.ts";
import type { HistorySession } from "./transcripts.ts";

/**
 * Ranked hits from the stores the archive files do not hold: transcript entries (messages, tool calls with their
 * arguments, tool results and errors, and the files they name) and compaction summaries, both read from FTS5 indexes
 * filed when they were written (`db` `transcriptSearch`, `compactions.ranked`), so a keyword search costs a query, not a
 * scan; and the passages of the archive files themselves, read back from a file ranking's pages. Each is a ranked list
 * of `Candidate`s with an id `archive get` resolves (`transcript:` anchor, `compaction:` id, `archive:` anchor) for
 * `fuse.ts` to fuse. Every read is limited to the sessions and workspace the caller names.
 */

/** Hits of each store the fusion considers: enough to page through. */
export const PER_STORE = 50;
const HEADING = /^## \d+\. score ([\d.]+) · (.*)$/;
const CONTINUED = / \(continued\)$/;
const LINE_LABEL = /^[> ] *\d+│ /;
const LINES = /· lines (\d+)–\d+/;

export interface RecallLists {
	transcript: Candidate[];
	summary: Candidate[];
	/** Older transcript entries are still being filed (the background repair has not finished): some hits may be missing. */
	pending: boolean;
}

const stamp = (time?: string): string => (time ? ` · ${time}` : "");
export const oneLine = (text: string): string => clip(redactSecrets(text.replace(/\s+/g, " ").trim()), 300);
const millis = (time?: string): number | undefined => {
	const at = time ? Date.parse(time) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
};

/** The key an entry has in every store: a transcript entry and an archive passage of the same message share it. */
export const entryKey = (sessionId: string, entryId: string): string => `entry:${sessionId}/${entryId}`;

/** The transcript entries and (with `summaries`) compaction summaries of `sessions` that match `keywords`, best first. */
export function recallHits(
	sessions: readonly HistorySession[],
	keywords: string,
	summaries?: { workspace: string; own: readonly string[]; sessionIds?: readonly string[] },
): RecallLists {
	const agent = sharedAgentDb();
	const readable = sessions.filter(
		(session) => sessionRows.byId(agent.db, session.id)?.workspace_id === session.workspaceId,
	);
	const ids = readable.map((session) => session.id);
	const relation = new Map(readable.map((session) => [session.id, session.relation]));
	const found = transcriptSearch.search(agent.mirror.db, keywords, ids, PER_STORE);
	const transcript = found.hits.map((hit): Candidate => {
		const id = formatAnchor({ kind: "transcript", sessionId: hit.sessionId, entryId: hit.entryId });
		const time = millis(hit.time);
		return {
			store: "transcript",
			key: entryKey(hit.sessionId, hit.entryId),
			id,
			title: `${id} · ${hit.sessionId} (${relation.get(hit.sessionId)}) · transcript ${hit.role}${stamp(hit.time)}`,
			lines: [`  ${oneLine(hit.snippet)}`],
			...(found.complete ? {} : { partial: true, why: "some words" as const }),
			text: hit.snippet.replace(/[[\]]/g, ""),
			...(time === undefined ? {} : { time }),
		};
	});
	const rows = summaries
		? (compactions.ranked(
				agent.mirror.db,
				summaries.workspace,
				summaries.own,
				keywords,
				PER_STORE,
				summaries.sessionIds,
			) ?? [])
		: [];
	const summary = rows.map((row): Candidate => {
		const id = `compaction:${row.sessionId}:${row.entryId}`;
		return {
			store: "summary",
			key: id,
			id,
			title: `${id} · ${row.sessionId} (${relation.get(row.sessionId) ?? "same repository"}) · compaction summary${stamp(row.committedAt ? new Date(row.committedAt).toISOString() : undefined)}`,
			lines: [`  ${oneLine(row.summary)}`],
			text: row.summary,
			...(row.committedAt ? { time: row.committedAt } : {}),
		};
	});
	return { transcript, summary, pending: found.pending };
}

/**
 * The passages a file ranking's `pages` hold, in rank order, plus the intro lines of its first page. A passage continued
 * onto the next page keeps one block. A passage whose heading ends in an `archive:` anchor is keyed as that entry, so
 * the transcript hit of the same message fuses with it; any other passage gets a `passage:` id (`passage-id.ts`) that
 * `archive get` opens at its first line. A segment passage is dated by its segment's newest message (`sessions`).
 */
export function archiveCandidates(
	pages: readonly string[],
	sessions: readonly HistorySession[] = [],
): { intro: string[]; passages: Candidate[] } {
	const ended = new Map<string, number>();
	for (const session of sessions)
		for (const segment of session.segments) {
			const at = Date.parse(segment.to ?? "");
			if (Number.isFinite(at)) ended.set(`${session.id}/${segment.n}`, at);
		}
	const intro: string[] = [];
	const passages: Candidate[] = [];
	for (const line of pages.flatMap((page) => page.split("\n"))) {
		const match = HEADING.exec(line);
		if (match && CONTINUED.test(line)) continue;
		if (match) {
			const title = match[2];
			const parts = title.split(" \u00b7 ");
			const anchor = parseAnchor(parts.at(-1) ?? "");
			const name = path.basename(parts[0]);
			const sessionId = parts[1]?.split(" ")[0] ?? "";
			const first = Number(LINES.exec(title)?.[1]);
			const own =
				sessionId && Number.isInteger(first) && first > 0
					? formatPassageId({ sessionId, name, line: first })
					: undefined;
			const id = anchor?.kind === "archive" ? formatAnchor(anchor) : own;
			const time = ended.get(`${sessionId}/${SEGMENT_NAME.exec(name)?.[1] ?? ""}`);
			passages.push({
				store: "archive",
				key:
					anchor?.kind === "archive"
						? entryKey(anchor.sessionId, anchor.entryId)
						: `passage:${parts[0]}:${Number.isInteger(first) ? first : `#${passages.length}`}`,
				...(id ? { id } : {}),
				...(time === undefined ? {} : { time }),
				title: anchor?.kind === "archive" || !own ? title : `${title} \u00b7 ${own}`,
				lines: [],
				text: "",
			});
		} else if (passages.length > 0) {
			const last = passages.at(-1)!;
			last.lines.push(line);
			last.text += `${line.replace(LINE_LABEL, "")} `;
		} else if (line) intro.push(line);
	}
	return { intro, passages };
}
