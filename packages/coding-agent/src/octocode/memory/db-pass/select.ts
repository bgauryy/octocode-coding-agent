import { renderPrompt } from "../../../core/prompt-template.ts";
import { clipText, DAY_MS } from "../../shared/util.ts";
import { jaccard, memoryLabel, stem, terms } from "../query.ts";
import type { Memory } from "../record.ts";
import type { MemoryStore } from "../store.ts";
import { listCandidates, pendingCandidates } from "../file/candidates.ts";
import { MAX_DB_OPS, type ShownNotes } from "./ops.ts";

/**
 * What a database pass shows its model: clusters of saved notes that overlap (word overlap among the newest notes, and
 * full-text neighbours of each candidate), pending candidates, and notes unused for `DECAY_DAYS`. Bounded, so one call
 * is cheap; a store with nothing to show makes no call.
 */

export const DECAY_DAYS = 90;
const SCAN = 300;
const MAX_CLUSTERS = 10;
const CLUSTER_SIZE = 6;
const MAX_CANDIDATES = 20;
const MAX_UNUSED = 15;
/** Word overlap at which two notes belong to one cluster. */
const CLUSTER_JACCARD = 0.3;
/** Lower bar for a candidate's full-text neighbour. */
const NEIGHBOUR_JACCARD = 0.2;
const NEIGHBOURS = 4;

export interface Selection {
	clusters: Memory[][];
	candidates: Memory[];
	unused: Memory[];
}

const words = (memory: Memory): string[] => [
	...new Set(terms(`${memory.title} ${memory.keywords} ${memory.body}`).map(stem)),
];

/** Whether a pass may retire `memory` on its own: not pinned, not global. */
export const mayChange = (memory: Pick<Memory, "pinned" | "scope">): boolean =>
	!memory.pinned && memory.scope !== "global";

export function select(store: MemoryStore, now: number): Selection {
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
		.map((group) => group.slice(0, CLUSTER_SIZE));
	const cutoff = now - DECAY_DAYS * DAY_MS;
	const unused = saved
		.filter((memory) => mayChange(memory) && Math.max(memory.updatedAt, memory.lastUsed ?? 0) < cutoff)
		.slice(0, MAX_UNUSED);
	return { clusters, candidates, unused };
}

/** Whether a selection has anything for a model to judge. */
export const isEmpty = (selection: Selection): boolean =>
	selection.clusters.length === 0 && selection.unused.length === 0;

/** The ids a reply may name. A candidate in no cluster has nothing to be promoted on, so it is not shown. */
export function shownOf(selection: Selection): ShownNotes {
	const members = selection.clusters.flat();
	const candidate = new Set(selection.candidates.map((memory) => memory.id));
	return {
		notes: new Set(members.filter((memory) => !candidate.has(memory.id)).map((memory) => memory.id)),
		candidates: new Set(members.filter((memory) => candidate.has(memory.id)).map((memory) => memory.id)),
		unused: new Set(selection.unused.map((memory) => memory.id)),
	};
}

const line = (memory: Memory, now: number, flags: string[] = []): string => {
	const tags = [
		memory.scope,
		memory.kind,
		...(memory.pinned ? ["pinned"] : []),
		...flags,
		`${Math.floor((now - memory.updatedAt) / DAY_MS)}d`,
	];
	return `- ${memoryLabel(memory.id)} (${tags.join(", ")}) ${clipText(memory.title.replace(/\s+/g, " "), 200)} — ${clipText(memory.body.replace(/\s+/g, " "), 240)}`;
};

export function dbPassPrompt(selection: Selection, now: number): string {
	const candidate = new Set(selection.candidates.map((memory) => memory.id));
	const shown = new Set(selection.clusters.flat().map((memory) => memory.id));
	return renderPrompt("workflows/memory/db-consolidate.md", {
		decayDays: DECAY_DAYS,
		maxOps: MAX_DB_OPS,
		date: new Date(now).toISOString().slice(0, 10),
		clusters:
			selection.clusters.length > 0
				? selection.clusters
						.map((group, index) =>
							[`Cluster ${index + 1}:`, ...group.filter((m) => !candidate.has(m.id)).map((m) => line(m, now))].join(
								"\n",
							),
						)
						.join("\n\n")
				: "(none)",
		candidates:
			selection.candidates
				.filter((memory) => shown.has(memory.id))
				.map((memory) => line(memory, now, ["candidate"]))
				.join("\n") || "(none)",
		unused: selection.unused.length > 0 ? selection.unused.map((memory) => line(memory, now)).join("\n") : "(none)",
	});
}
