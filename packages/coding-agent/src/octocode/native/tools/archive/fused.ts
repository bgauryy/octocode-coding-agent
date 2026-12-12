import path from "node:path";
import { workspaceDb } from "../../../../storage/workspace-database.ts";
import { ownArchives } from "../../../history/archive.ts";
import { repairQuery } from "../../../history/fallback.ts";
import { type Candidate, fuse, type Fused } from "../../../history/fuse.ts";
import { renderFused } from "../../../history/fused-page.ts";
import { rankHistoryPages } from "../../../history/rank.ts";
import { termsOf } from "../../../history/rank/terms.ts";
import { vectorHits } from "../../../history/vectors/search.ts";
import { archiveCandidates, recallHits } from "../../../history/recall-hits.ts";
import { type RepairLabel, whyMatched } from "../../../history/why.ts";
import type { HistoryFile, HistorySession } from "../../../history/transcripts.ts";
import { liveRecords } from "./record-docs.ts";
import { recordHits } from "./records-hits.ts";

export interface FusedRank {
	text: string;
	page: number;
	pages: number;
	/** Hits the fusion holds (after merging the same entry and collapsing near-duplicates). */
	hits: number;
	files: number;
	degraded?: string;
}

export interface FusedOptions {
	cwd: string;
	records: boolean;
	sessionIds?: readonly string[];
	signal?: AbortSignal;
}

/** Hits below which the query's unknown words are repaired from the stores' vocabulary. */
const FEW_HITS = 3;
const WORD = /[\p{L}\p{N}]+/gu;

/** The words a hit must hold to match "all words": the query's, 3 letters or more, as the stores stem them. */
const wanted = (keywords: string): string[] =>
	(keywords.match(WORD) ?? [])
		.filter((word) => word.length >= 3)
		.flatMap((word) => termsOf(word.toLowerCase()).slice(0, 1));

/** How `candidate` matched: a store's own label, else by the user's words and the repair that found it. */
function labelled(candidate: Candidate, terms: readonly string[], repair: RepairLabel | undefined): Candidate {
	if (candidate.why === "similar meaning" || (candidate.why && !repair)) return candidate;
	return { ...candidate, why: whyMatched(candidate.text, terms, repair) };
}

interface Gathered {
	hits: Fused[];
	lists: Candidate[][];
	intro: string[];
	pending: boolean;
	files: number;
	degraded?: string;
}

/** Rank only lexical candidates here. A repaired query still embeds the original wording exactly once. */
async function gather(
	files: readonly HistoryFile[],
	selected: readonly HistorySession[],
	keywords: string,
	options: FusedOptions,
	repair?: RepairLabel,
	original = keywords,
): Promise<Gathered> {
	const ranked = files.length > 0 ? await rankHistoryPages(files, keywords, options.signal) : undefined;
	const archive = archiveCandidates(ranked?.pages ?? [], selected);
	const recalled = recallHits(selected, keywords, {
		workspace: workspaceDb(options.cwd).workspace.id,
		cwd: options.cwd,
		own: ownArchives().map((folder) => path.basename(path.dirname(folder))),
		...(options.sessionIds ? { sessionIds: options.sessionIds } : {}),
	});
	const records = options.records ? recordHits(options.cwd, keywords) : { backlog: [], memory: [] };
	const terms = wanted(original);
	const wordLists = [archive.passages, recalled.transcript, recalled.summary, records.backlog, records.memory].map(
		(list) => list.map((candidate) => labelled(candidate, terms, repair)),
	);
	return {
		hits: fuse(wordLists, Date.now()),
		lists: wordLists,
		intro: archive.intro,
		pending: recalled.pending,
		files: ranked?.files ?? 0,
		...(ranked?.degraded ? { degraded: ranked.degraded } : {}),
	};
}

/**
 * One recall query over this workspace's stores, fused by reciprocal rank (`history/fuse.ts`): archive passages, transcript
 * entries and compaction summaries of the readable sessions, and with `records` the workspace's backlog items and the
 * memories visible to it. Hits continue across pages in one stable order. When few hits match, unknown words are
 * repaired (prefix, then typo) from the stores' vocabulary and the page says what was done; a repair that finds no
 * more than the exact query leaves it as it was.
 */
export async function fusedRank(
	files: readonly HistoryFile[],
	selected: readonly HistorySession[],
	keywords: string,
	page: number,
	options: FusedOptions,
): Promise<FusedRank> {
	let found = await gather(files, selected, keywords, options);
	let notes: string[] = [];
	if (found.hits.length < FEW_HITS) {
		const repair = repairQuery(keywords, options.cwd);
		if (repair) {
			const repaired = await gather(
				files,
				selected,
				repair.text,
				options,
				{ ...repair, words: repair.words.map((word) => termsOf(word)[0]) },
				keywords,
			);
			if (repaired.hits.length > found.hits.length) {
				notes = repair.notes.map((line) => `${line[0].toUpperCase()}${line.slice(1)}.`);
				found = repaired;
			}
		}
	}
	const similar = await vectorHits(workspaceDb(options.cwd).workspace.id, keywords, {
		sessionIds: new Set(selected.map((session) => session.id)),
		...(options.sessionIds ? { summarySessionIds: new Set(options.sessionIds) } : {}),
		records: options.records,
		...(options.signal ? { signal: options.signal } : {}),
	});
	const nearby = options.records ? liveRecords(options.cwd, similar) : similar;
	if (nearby.length > 0) found.hits = fuse([...found.lists, nearby], Date.now());
	const shown = renderFused(found.hits, page, { intro: found.intro, pending: found.pending, notes });
	return {
		...shown,
		hits: found.hits.length,
		files: found.files,
		...(found.degraded ? { degraded: found.degraded } : {}),
	};
}
