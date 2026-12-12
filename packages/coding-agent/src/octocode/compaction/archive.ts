import { renderPrompt } from "../../core/prompt-template.ts";
import type { SetupPick, SessionBeforeCompactEvent } from "../../core/features/index.ts";
import type { CompactionEntry } from "../../core/session-manager.ts";
import { GOAL_HEADING, summarySection as section, TLDR_HEADING } from "../../core/compaction/summary-format.ts";
import {
	archiveFolder,
	LIBRARY_FILE,
	readSegments,
	segmentFile,
	segmentTldr,
	sessionLineage,
	writeSegment,
} from "../history/archive.ts";
import { isStaleSessionError, stringList } from "../shared/util.ts";
import { ENTRY_IDS_SOURCE } from "../history/archive/segments.ts";
import { firstUserLine, isoTime, renderMessages } from "./archive/render.ts";
import { asRecord, isRecord } from "@octocodeai/octocode-contracts/guards";
import { shownLine } from "../sessions/store.ts";

/**
 * The archive of compacted history (`history/archive.ts` owns where and how it is filed). Octocode's JSONL holds the summarized
 * messages too, but outside the folders Octocode's tools may read and in lines of hundreds of thousands of characters;
 * here each compaction's messages become one Markdown file the research tools search. The messages are captured when
 * Octocode prepares the compaction (`session_before_compact`) and written only after it succeeded (`session_compact`), so a
 * cancelled or failed compaction archives nothing, and whichever summary Octocode ended up with (Octocode's or its default)
 * the archive is the same.
 */

/** What a summary says of its own stretch of history, for the library. */
interface SummaryLabel {
	tldr?: string;
	topics: string[];
	/** The first line of the Goal section: the label when the summary has no TL;DR (Octocode's default summary). */
	goal?: string;
}

const bullet = (line: string): string => line.replace(/^\s*(?:[-*]\s+)?/, "").trim();

/** The TL;DR, its topics and the goal of a summary's model-written part (`splitSummary(…).body`). */
export function summaryLabel(body: string): SummaryLabel {
	const lines = section(body, TLDR_HEADING);
	const topics = lines.find((line) => /^topics:/i.test(line));
	const tldr = lines
		.filter((line) => line !== topics)
		.map(bullet)
		.join(" ");
	const goal = section(body, GOAL_HEADING).map(bullet)[0];
	return {
		topics: (topics ?? "")
			.replace(/^topics:\s*/i, "")
			.split(",")
			.map((topic) => topic.trim())
			.filter(Boolean),
		...(tldr ? { tldr } : {}),
		...(goal ? { goal } : {}),
	};
}

/** Entry ids are usable only with an aligned projection of both parts of the cut. */
export function compactedEntryIds(preparation: SessionBeforeCompactEvent["preparation"]) {
	const { messageEntryIds, turnPrefixEntryIds, messagesToSummarize, turnPrefixMessages } = preparation;
	if (
		(messageEntryIds?.length ?? 0) !== messagesToSummarize.length ||
		(turnPrefixEntryIds?.length ?? 0) !== turnPrefixMessages.length
	)
		return undefined;
	return [...(messageEntryIds ?? []), ...(turnPrefixEntryIds ?? [])];
}

interface Pending {
	firstKeptEntryId: string;
	/** The branch's leaf entry when the compaction began (the compaction entry becomes its child). */
	leaf?: string;
	messages: unknown[];
	/** The session entry id of each of `messages`, from the preparation; absent for a preparation that carried none. */
	entryIds?: Array<string | undefined>;
}

/**
 * The messages of the compaction in progress. `capture` runs when Octocode prepares it, `write` when it succeeded, `discard`
 * when it failed or was cancelled; a capture whose compaction never finished is replaced by the next one, and `write`
 * refuses one that is not the compaction it is asked about.
 */
export class ArchiveCapture {
	private pending: Pending | undefined;

	capture(event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">): void {
		const { preparation } = event;
		const leaf = event.branchEntries.at(-1)?.id;
		// The pointer message of an earlier compaction is a reference to the archive, not history: it is not filed again.
		const all = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		const carried = compactedEntryIds(preparation);
		const kept = all.flatMap((message: unknown, index) =>
			isRecord(message) && message.role === "custom" && message.customType === ARCHIVE_POINTER_TYPE
				? []
				: [{ message, id: carried?.[index] }],
		);
		const messages = kept.map((item) => item.message);
		this.pending = {
			...(carried ? { entryIds: kept.map((item) => item.id) } : {}),
			firstKeptEntryId: preparation.firstKeptEntryId,
			...(leaf ? { leaf } : {}),
			messages,
		};
	}

	/** Whether a compaction's messages are waiting to be written. */
	get captured(): boolean {
		return this.pending !== undefined;
	}

	discard(): void {
		this.pending = undefined;
	}

	/**
	 * Files the captured messages as the next segment of `sessionId`'s archive; undefined when nothing was captured for
	 * this compaction. `label` is what the summary says of the stretch and `method` how it was written; the compaction's
	 * `details` give the files.
	 */
	write(
		entry: CompactionEntry,
		sessionId: string,
		label: SummaryLabel,
		method: string,
	): { n: number; file: string } | undefined {
		const { pending } = this;
		this.pending = undefined;
		if (!pending || pending.firstKeptEntryId !== entry.firstKeptEntryId) return undefined;
		let first = Infinity;
		let last = -Infinity;
		for (const message of pending.messages) {
			const time = isRecord(message) ? message.timestamp : undefined;
			if (typeof time !== "number" || !Number.isFinite(time)) continue;
			first = Math.min(first, time);
			last = Math.max(last, time);
		}
		const details = asRecord(entry.details);
		const tldr = label.tldr ?? label.goal ?? firstUserLine(pending.messages) ?? "(no text)";
		const from = isoTime(first);
		const to = isoTime(last);
		return writeSegment(
			{
				session: sessionId,
				entry: entry.id,
				...(from ? { from } : {}),
				...(to ? { to } : {}),
				tokensBefore: entry.tokensBefore,
				method,
				tldr: tldr.replace(/\s+/g, " ").trim(),
				topics: label.topics,
				readFiles: stringList(details.readFiles) ?? [],
				modifiedFiles: stringList(details.modifiedFiles) ?? [],
				messages: pending.messages.length,
				...(pending.leaf ? { leaf: pending.leaf } : {}),
				...(pending.entryIds ? { entryIds: ENTRY_IDS_SOURCE } : {}),
			},
			renderMessages(pending.messages, pending.entryIds),
		);
	}
}

/**
 * Where the whole of what a summary's note says was cut is kept, the one wording of that: this compaction's `segment` of
 * the archive when one is being written, else the session's transcript. `earlier` is for text that may come from any
 * compaction so far (the user messages a later summary no longer carries).
 */
export function fullTextIn(segment: number | undefined, earlier = false): string {
	if (segment === undefined) return "the transcript";
	return earlier ? `the archive (segment ${segment} and earlier)` : `segment ${segment} of the archive`;
}

/** How many of the newest earlier segments the pointer names; the library has the rest. */
export const POINTER_SEGMENTS = 2;
/** Characters kept of each named segment's TL;DR: the line points at the file, which holds the rest. */
const POINTER_TLDR_CHARS = 80;

/**
 * The archive as the lines of the summary's Recovery section (and of the message that carries them after a default
 * summary), kept short because every request until the next compaction re-sends them: one line with the action (search
 * it before answering about the past, never guess), how to search it, the folder and segment `current` (this
 * compaction's; its file is named by an entry Octocode has not appended yet, so `<n>-*.md`) in the words the summary
 * view reads back (`core/compaction/summary-view.ts`), and how many older segments only the library lists, then the newest earlier segments, each by file name with the start of its TL;DR. A forked
 * session's history before the fork is in the archives of the sessions it was forked from (`sessionLineage`): a line
 * names each, since a carried "segment N" note may mean one of theirs. Each line is one line of text.
 */
export function archivePointer(current: number): string[] {
	const folder = archiveFolder();
	const earlier = readSegments().filter((segment) => segment.n < current);
	const recent = earlier.slice(-POINTER_SEGMENTS).reverse();
	const forks = sessionLineage().flatMap((id) => {
		try {
			return [
				renderPrompt("notices/recovery/archive-fork.md", {
					id,
					folder: archiveFolder(id),
					count: readSegments(id).length,
				}),
			];
		} catch {
			return [];
		}
	});
	return [
		renderPrompt("notices/recovery/archive-line.md", {
			folder,
			library: LIBRARY_FILE,
			current,
			more: earlier.length - recent.length,
			earlier: recent.length > 0,
		}),
		...recent.map(
			(segment) => `${segmentFile(segment.n, segment.entry)} · ${shownLine(segmentTldr(segment), POINTER_TLDR_CHARS)}`,
		),
		...forks,
	];
}

/** The custom message type that carries the archive pointer after a summary Octocode did not write. */
export const ARCHIVE_POINTER_TYPE = "octocode-archive";

/**
 * Tells the model where the archive is when the summary is not Octocode's (Octocode's default summary, or another feature's)
 * and so has no pointer in its Recovery section: one hidden message after the compaction, which no turn waits for. It
 * rides at the end of the new context, behind the summary and the kept messages, so no cached prefix changes.
 */
export async function deliverArchivePointer(api: SetupPick<"session", "sendMessage">, current: number): Promise<void> {
	try {
		await api.session.sendMessage(
			{
				customType: ARCHIVE_POINTER_TYPE,
				content: renderPrompt("notices/compaction/archive-pointer.md", {
					lines: archivePointer(current)
						.map((line) => `- ${line}`)
						.join("\n"),
				}),
				display: false,
			},
			{ triggerTurn: false },
		);
	} catch (error) {
		if (!isStaleSessionError(error)) throw error;
	}
}
