import { renderPrompt } from "../../../core/prompt-template.ts";
import { clipText, DAY_MS } from "../../shared/util.ts";
import { jaccard, memoryLabel, stem, terms } from "../query.ts";
import { MEMORY_KINDS, type Memory } from "../record.ts";
import type { MemoryStore } from "../store.ts";
import { listCandidates, pendingCandidates } from "../file/candidates.ts";
import { MAX_DB_OPS, type ShownNotes } from "./ops.ts";

/**
 * What a database pass shows its model: clusters of saved notes that overlap (word overlap among the newest notes, and
 * full-text neighbours of each candidate), pending candidates, and long agent-written notes that may cover several
 * topics. Bounded, so one call is cheap; a store with nothing to show makes no call. `archiveUnused` is not a model's
 * judgment: it archives what nobody used for `ARCHIVE_DAYS`.
 */

const ARCHIVE_DAYS = 60;
/** A body this long is likely to hold more than one topic. */
const LONG_BODY = 500;
const SCAN = 300;
const MAX_CLUSTERS = 10;
const CLUSTER_SIZE = 6;
const MAX_CANDIDATES = 20;
const MAX_LONG = 10;
/** Word overlap at which two notes belong to one cluster. */
const CLUSTER_JACCARD = 0.3;
/** Lower bar for a candidate's full-text neighbour. */
const NEIGHBOUR_JACCARD = 0.2;
const NEIGHBOURS = 4;

export interface Selection {
	clusters: Memory[][];
	candidates: Memory[];
	long: Memory[];
}

const words = (memory: Memory): string[] => [
	...new Set(terms(`${memory.title} ${memory.keywords} ${memory.body}`).map(stem)),
];

/** Whether a pass may retire `memory` on its own: not pinned, not global. */
export const mayChange = (memory: Pick<Memory, "pinned" | "scope">): boolean =>
	!memory.pinned && memory.scope !== "global";

/** Whether a pass may rewrite or archive `memory` unasked: agent-written (a user's note is theirs) and `mayChange`. */
const agentOwned = (memory: Pick<Memory, "pinned" | "scope" | "author">): boolean =>
	memory.author !== "user" && mayChange(memory);

/** Agent-written notes nobody edited or used for `ARCHIVE_DAYS`: what `archiveUnused` would archive. Reads only. */
export function unusedNotes(store: MemoryStore, now: number): Memory[] {
	const cutoff = now - ARCHIVE_DAYS * DAY_MS;
	return store
		.list("all", SCAN)
		.filter((memory) => agentOwned(memory) && Math.max(memory.updatedAt, memory.lastUsed ?? 0) < cutoff);
}

/** Notes older than this that no recall ever injected are archive candidates for a person to review. */
const NEVER_INJECTED_DAYS = 14;

/** Unpinned workspace notes (any author) never injected `NEVER_INJECTED_DAYS` after they were written. Reads only; pinned and global notes are never listed. */
export function neverInjected(store: MemoryStore, now: number): Memory[] {
	const cutoff = now - NEVER_INJECTED_DAYS * DAY_MS;
	return store
		.list("all", SCAN)
		.filter((memory) => mayChange(memory) && memory.useCount === 0 && memory.createdAt < cutoff);
}

/** Archives `unusedNotes`; one line each. Never a user's, pinned or global note. */
export function archiveUnused(store: MemoryStore, now: number): string[] {
	return store.batch(() =>
		unusedNotes(store, now).map((memory) => {
			store.retire(memory.id, `unused for ${ARCHIVE_DAYS}+ days`, now);
			return `archived ${memoryLabel(memory.id)} (unused)`;
		}),
	);
}

export function select(store: MemoryStore): Selection {
	const saved = store.list("all", SCAN);
	const candidates = pendingCandidates(listCandidates(store)).slice(0, MAX_CANDIDATES);
	const items = [...saved, ...candidates];
	const bag = new Map(items.map((memory) => [memory.id, words(memory)]));
	const parent = new Map(items.map((memory) => [memory.id, memory.id]));
	const find = (id: number): number => {
		const up = parent.get(id)!;
		if (up === id) return id;
		const root = find(up);
		parent.set(id, root);
		return root;
	};
	const join = (a: number, b: number) => parent.set(find(a), find(b));
	for (let i = 0; i < items.length; i++)
		for (let j = i + 1; j < items.length; j++)
			if (jaccard(bag.get(items[i].id)!, bag.get(items[j].id)!) >= CLUSTER_JACCARD) join(items[i].id, items[j].id);
	for (const candidate of candidates)
		for (const hit of store.search(candidate.title, "all", NEIGHBOURS))
			if (
				bag.has(hit.id) &&
				hit.id !== candidate.id &&
				jaccard(bag.get(candidate.id)!, bag.get(hit.id)!) >= NEIGHBOUR_JACCARD
			)
				join(candidate.id, hit.id);
	const groups = new Map<number, Memory[]>();
	for (const memory of items) groups.set(find(memory.id), [...(groups.get(find(memory.id)) ?? []), memory]);
	const clusters = [...groups.values()]
		.filter((group) => group.length >= 2)
		// Clusters with a candidate first: a promotion needs company; then the largest.
		.sort(
			(a, b) =>
				Number(b.some((m) => candidates.includes(m))) - Number(a.some((m) => candidates.includes(m))) ||
				b.length - a.length,
		)
		.slice(0, MAX_CLUSTERS)
		.map((group) => {
			// A candidate stays in its cluster: the saved notes give way, never the candidates that need them.
			const saved = group.filter((memory) => !candidates.includes(memory));
			const pending = group.filter((memory) => candidates.includes(memory));
			const keptSaved = saved.slice(0, Math.max(1, CLUSTER_SIZE - pending.length));
			return [...keptSaved, ...pending.slice(0, CLUSTER_SIZE - keptSaved.length)];
		});
	const long = saved.filter((memory) => agentOwned(memory) && memory.body.length > LONG_BODY).slice(0, MAX_LONG);
	return { clusters, candidates, long };
}

/** Whether a selection has anything for a model to judge. */
export const isEmpty = (selection: Selection): boolean =>
	selection.clusters.length === 0 && selection.long.length === 0;

/** The ids a reply may name. A candidate in no cluster has nothing to be promoted on, so it is not shown; one in a cluster is shown there. */
export function shownOf(selection: Selection): ShownNotes {
	const members = selection.clusters.flat();
	const candidate = new Set(selection.candidates.map((memory) => memory.id));
	return {
		notes: new Set(members.filter((memory) => !candidate.has(memory.id)).map((memory) => memory.id)),
		candidates: new Set(members.filter((memory) => candidate.has(memory.id)).map((memory) => memory.id)),
		long: new Set(selection.long.map((memory) => memory.id)),
	};
}

const line = (memory: Memory, now: number, flags: string[] = [], bodyLimit = 240): string => {
	const tags = [
		memory.scope,
		memory.kind,
		...(memory.pinned ? ["pinned"] : []),
		...flags,
		`${Math.floor((now - memory.updatedAt) / DAY_MS)}d`,
	];
	return `- ${memoryLabel(memory.id)} (${tags.join(", ")}) ${clipText(memory.title.replace(/\s+/g, " "), 200)} — ${clipText(memory.body.replace(/\s+/g, " "), bodyLimit)}`;
};

export function dbPassPrompt(selection: Selection, now: number): string {
	const candidate = new Set(selection.candidates.map((memory) => memory.id));
	return renderPrompt("workflows/memory/db-consolidate.md", {
		kinds: MEMORY_KINDS.join(", "),
		longBody: LONG_BODY,
		maxOps: MAX_DB_OPS,
		date: new Date(now).toISOString().slice(0, 10),
		clusters:
			selection.clusters.length > 0
				? selection.clusters
						.map((group, index) =>
							[
								`Cluster ${index + 1}:`,
								...group.map((m) => line(m, now, candidate.has(m.id) ? ["candidate"] : [])),
							].join("\n"),
						)
						.join("\n\n")
				: "(none)",
		long:
			selection.long.length > 0
				? selection.long.map((memory) => line(memory, now, [], LONG_BODY)).join("\n")
				: "(none)",
	});
}
