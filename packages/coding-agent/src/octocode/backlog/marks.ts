import { type Db, agentRuns, backlog, jobs } from "../../../../db/src/api.ts";
import { ownerAlive } from "../shared/job-standing.ts";
import { type Item, parseRef } from "./item.ts";
import { getItem, list, liveHolders } from "./reads.ts";
import { taskCounts } from "./tasks/reads.ts";
import { stepProgress } from "./step-progress.ts";

/**
 * What a line about an item says beyond its own row: the prerequisites still open, its open steps, the children working
 * on it, a claim whose holder ended, and for a done item what is open beneath it. `hideParent` drops the `⊂B<n>` marker where the list is already
 * under that parent.
 */
export interface ItemMarks {
	blockedBy?: string[];
	/** Its steps done of those not dropped, while any is open. */
	steps?: { done: number; total: number };
	stale?: boolean;
	openBelow?: string[];
	/** The children of a live session that work on the item now (`agent` `item`), newest first. */
	workers?: string[];
	hideParent?: boolean;
}

/** Children of a live session working on unfinished items of `items` now (`agent` `item`), newest first, by item seq. */
export function openWorkers(db: Db, repo: string, items: readonly Item[]): Map<number, string[]> {
	const workers = new Map<number, string[]>();
	const unfinished = items.filter((item) => item.state !== "done").map((item) => item.seq);
	if (!unfinished.length) return workers;
	for (const run of agentRuns.openForItems(db, repo, unfinished))
		workers.set(run.seq, [...(workers.get(run.seq) ?? []), run.agentId]);
	return workers;
}

/**
 * The marks of `items`, by ref; an item with nothing to mark has no entry. `self` and `parents` are the reader's own
 * sessions, whose claims are never stale. A page costs a fixed few statements (steps, prerequisites, open items below
 * the done ones, the children working on open ones, and one batched read of distinct claim holders).
 */
export function itemMarks(
	db: Db,
	repo: string,
	items: readonly Item[],
	self?: string,
	parents?: ReadonlySet<string>,
): Map<string, ItemMarks> {
	const marks = new Map<string, ItemMarks>();
	if (!items.length) return marks;
	const steps = taskCounts(db, repo).items;
	const seqs = items.flatMap((item) => item.dependsOn.flatMap((ref) => parseRef(ref.id) ?? []));
	const done = backlog.doneSeqs(db, repo, [...new Set(seqs)]);
	const open = (ref: string) => !done.has(parseRef(ref) ?? -1);
	const below = backlog.openDescendants(
		db,
		repo,
		items.filter((item) => item.state === "done").map((item) => item.rowId),
	);
	const workers = openWorkers(db, repo, items);
	// A running background job that names an item blocks it too: the item's work is not finished while the job runs.
	const running = new Map<string, string[]>();
	for (const job of jobs.runningForItems(
		db,
		repo,
		items.filter((item) => item.state !== "done").map((item) => item.ref),
	))
		if (job.item !== null && ownerAlive(job)) running.set(job.item, [...(running.get(job.item) ?? []), job.job]);
	const holders = liveHolders(
		db,
		items.flatMap((item) =>
			item.state === "ongoing" && item.assignee && item.assignee !== self && !parents?.has(item.assignee)
				? [item.assignee]
				: [],
		),
	);
	for (const item of items) {
		const mark: ItemMarks = {};
		const blockedBy = [...item.dependsOn.map((ref) => ref.id).filter(open), ...(running.get(item.ref) ?? [])];
		if (blockedBy.length) mark.blockedBy = blockedBy;
		const tally = steps[item.ref];
		const progress = stepProgress(tally);
		if (progress && progress.done < progress.total) mark.steps = progress;
		if (
			item.state === "ongoing" &&
			item.assignee &&
			item.assignee !== self &&
			!parents?.has(item.assignee) &&
			!holders.has(item.assignee)
		)
			mark.stale = true;
		const openBelow = item.state === "done" ? below.get(item.rowId) : undefined;
		if (openBelow?.length) mark.openBelow = openBelow.map((seq) => `B${seq}`);
		const working = workers.get(item.seq);
		if (working) mark.workers = working;
		if (Object.keys(mark).length) marks.set(item.ref, mark);
	}
	return marks;
}

/**
 * The done items that now need a second look because `item` is not done: its parents up the chain and the items that
 * depend on it, each with what it was waiting for. Empty when `item` is done.
 */
export function reviewNeeded(db: Db, repo: string, item: Item): string[] {
	if (item.state === "done") return [];
	const found: string[] = [];
	const seen = new Set<string>([item.ref]);
	for (let at: Item | undefined = item; at?.parentId && !seen.has(at.parentId);) {
		seen.add(at.parentId);
		const parent = getItem(db, repo, at.parentId);
		if (parent?.state === "done") found.push(`${parent.ref} (parent of ${at.ref})`);
		at = parent;
	}
	for (const dependant of list(db, repo, { dependsOn: [item.ref], states: ["done"] }).items)
		found.push(`${dependant.ref} (depends on ${item.ref})`);
	return found;
}
