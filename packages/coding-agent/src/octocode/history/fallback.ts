import { vocab } from "../../../../db/src/api.ts";
import { agentDbPath, archiveIndexDbPath } from "../../storage/state-paths.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import { stem } from "./rank/terms.ts";
import type { Why } from "./fuse.ts";

/**
 * The repair of a recall query whose words the stores do not know: each unknown word is searched as the commonest term
 * it starts (a prefix) or, failing that, as the nearest term within a typo (`db` `vocab`). The vocabulary is the union of
 * the distinct terms of every store's own index (transcripts, summaries, the archive index, and this workspace's backlog
 * and memories): terms only, never an entry. The shared indexes span workspaces, so a word another workspace uses can
 * complete this one's. Which
 * entries a repaired query returns is still decided by each store's own workspace filter.
 */

export interface Repair {
	/** The query to search instead. */
	text: string;
	/** What it did, one sentence per word, for the reader. */
	notes: string[];
	/** How hits found through the repaired terms matched: a typo anywhere makes it "corrected", else "prefix". */
	why: Extract<Why, "prefix" | "corrected">;
	/** The terms searched instead of the user's unknown words, and those words (lowercased). */
	to: string[];
	words: string[];
}

const any = <T>(lists: readonly (readonly T[])[]): T[] => [...new Set(lists.flat())];

/** The terms every store holds, as one vocabulary: known to any, completed or corrected from all. */
export function storeVocabulary(cwd: string): { use<T>(run: (vocabulary: vocab.Vocabulary) => T): T } {
	const agent = sharedAgentDb();
	// Backlog items and memories live in the workspace's own file (the machine file while workspace files are off).
	const records = workspaceDb(cwd).agent.db;
	const tables: Array<[Parameters<typeof vocab.ftsVocabulary>[0], string]> = [
		[agent.mirror.db, "transcript_fts"],
		[agent.mirror.db, "compaction_fts"],
		[records, "backlog_fts"],
		[records, "memories_fts"],
		[agent.db, "memories_fts"],
	];
	const parts: vocab.Vocabulary[] = tables.map(([db, fts]) => vocab.ftsVocabulary(db, fts));
	return {
		use(run) {
			return (
				vocab.withFileVocabulary(archiveIndexDbPath(agentDbPath()), "passages_fts", stem, (archive) =>
					run(union([...parts, archive])),
				) ?? run(union(parts))
			);
		},
	};
}

function union(parts: readonly vocab.Vocabulary[]): vocab.Vocabulary {
	return {
		exact: (word) => parts.some((part) => part.exact(word)),
		prefixed: (word) => any(parts.map((part) => part.prefixed(word))),
		near: (word) => any(parts.map((part) => part.near(word))),
	};
}

const note = (fix: vocab.WordFix): string =>
	fix.kind === "prefix"
		? `no exact match for '${fix.word}'; searched the prefix '${fix.word}*' as '${fix.to.join(" ")}'`
		: `no exact match for '${fix.word}'; showing '${fix.to.join(" ")}'`;

/** The repair of `keywords`, or undefined when every word is known or nothing is near an unknown one. */
export function repairQuery(keywords: string, cwd: string): Repair | undefined {
	const fixed = storeVocabulary(cwd).use((vocabulary) => vocab.fixWords(keywords, vocabulary));
	if (fixed.fixes.length === 0) return undefined;
	return {
		text: fixed.text,
		notes: fixed.fixes.map(note),
		to: fixed.fixes.flatMap((fix) => fix.to),
		words: fixed.fixes.map((fix) => fix.word.toLowerCase()),
		why: fixed.fixes.some((fix) => fix.kind === "corrected") ? "corrected" : "prefix",
	};
}
