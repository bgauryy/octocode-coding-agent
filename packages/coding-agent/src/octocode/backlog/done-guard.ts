import type { WorkRow } from "../shared/running-work.ts";
import { type Item, parseRef } from "./item.ts";
import type { BacklogStore } from "./store.ts";

/**
 * What this process still runs that an item's `done` must wait for, as the host reads it. Every read is of this session
 * (or this child) only: another session's children, jobs and reservations are its own to release.
 */
export interface Holdings {
	/** The children running now, by `[child, item]` pair (including handed items). */
	children(): Iterable<readonly [string, string]>;
	/** The background bash jobs and timers running now (`item` of a job, `items` a timer's note names). */
	work(): readonly WorkRow[];
	/** The paths this agent reserves, as `coordinate` lists them (a trailing `/` marks a tree). */
	locks(): readonly string[];
	/** Releases reservations of this agent, named as `locks` lists them. */
	release(locks: readonly string[]): void;
	/** The isolated worktrees kept for item `ref` of the checkout at `cwd`: their agent ids. */
	worktrees(ref: string, cwd: string): readonly string[];
}

/** The items searched below an item for a child that still works for it; a board is far smaller. */
const DERIVED_LIMIT = 500;

/** `item`'s refs and those of every item derived from it: its sub-items at any depth and the items that came from it, from them too. */
function derivedRefs(store: Pick<BacklogStore, "list" | "derived">, item: Item): Map<string, string> {
	/** Each ref with the one it was reached from. */
	const found = new Map<string, string>();
	const queue = [item];
	for (let at = queue.shift(); at && found.size < DERIVED_LIMIT; at = queue.shift())
		for (const next of [...store.list({ parentId: at.ref }).items, ...store.derived(at)]) {
			if (next.ref === item.ref || found.has(next.ref)) continue;
			found.set(next.ref, at.ref);
			queue.push(next);
		}
	return found;
}

const trimmed = (path: string): string => path.replace(/^\.\//, "").replace(/\/+$/, "");

/** The reservations among `locks` that overlap an entry of `paths`: those inside one, and those that reach beyond it. */
export function overlapping(locks: readonly string[], paths: readonly string[]): { inside: string[]; wider: string[] } {
	const wanted = paths.map(trimmed).filter(Boolean);
	const inside: string[] = [];
	const wider: string[] = [];
	for (const lock of locks) {
		const held = trimmed(lock);
		if (wanted.some((path) => path === held || held.startsWith(`${path}/`))) inside.push(lock);
		else if (wanted.some((path) => path.startsWith(`${held}/`))) wider.push(lock);
	}
	return { inside, wider };
}

/**
 * After `item` is done, releases this session's reservations inside its paths, except those that `others` (the items
 * the session still works on) need too. Returns the line for the reply, or undefined when it held none.
 */
export function releaseLocks(
	item: Pick<Item, "paths">,
	others: readonly Pick<Item, "ref" | "paths">[],
	holdings: Holdings,
): string | undefined {
	const free: string[] = [];
	const kept: string[] = [];
	for (const lock of overlapping(holdings.locks(), item.paths).inside) {
		const other = others.find(({ paths }) => {
			const shared = overlapping([lock], paths);
			return shared.inside.length + shared.wider.length > 0;
		});
		if (other) kept.push(`${lock} (${other.ref} needs it)`);
		else free.push(lock);
	}
	if (free.length) holdings.release(free);
	const parts = [
		...(free.length ? [`released ${free.join(", ")}`] : []),
		...(kept.length ? [`kept ${kept.join(", ")}`] : []),
	];
	return parts.length ? `Reservations: ${parts.join("; ")}` : undefined;
}

const servesItem = (ref: string | undefined, seq: number): boolean => ref !== undefined && parseRef(ref) === seq;

/**
 * The refusal for `done` on `item` when this session still runs children linked to it or to items derived from it, bash
 * jobs or timers started for it, holds reservations that reach beyond its paths or keeps worktrees made for it; undefined
 * when none. It names each thing to release. Reservations inside the item's paths refuse nothing by themselves: `done`
 * releases them (`releaseLocks`). `close` is never asked: closing ends an item whose work is dropped.
 */
export function doneRefusal(
	store: Pick<BacklogStore, "list" | "derived">,
	item: Item,
	holdings: Holdings,
	cwd: string,
): string | undefined {
	const below = derivedRefs(store, item);
	const running = [...holdings.children()];
	const runningIds = new Set(running.map(([child]) => child));
	const holds: string[] = [];
	for (const [child, ref] of running) {
		if (ref === item.ref)
			holds.push(`child ${child} works on ${item.ref}: wait for its report or stop it (\`coordinate\` action stop)`);
		else if (below.has(ref))
			holds.push(
				`child ${child} works on ${ref}, derived from ${item.ref}: wait for its report or stop it (\`coordinate\` action stop)`,
			);
	}
	for (const row of holdings.work()) {
		if (row.kind === "bash" && servesItem(row.item, item.seq))
			holds.push(`bash job ${row.id} runs for ${item.ref}: let it end or stop it`);
		if (row.kind === "timer" && row.items?.some((ref) => servesItem(ref, item.seq)))
			holds.push(`timer ${row.id} was set for ${item.ref}: cancel it (\`notify\` op off)`);
	}
	const { inside, wider } = overlapping(holdings.locks(), item.paths);
	const reservation = (lock: string) =>
		`reservation ${lock} covers the item's paths: release it (\`coordinate\` action unlock)`;
	holds.push(...wider.map(reservation));
	for (const worktree of holdings.worktrees(item.ref, cwd))
		if (!runningIds.has(worktree))
			holds.push(
				`worktree ${worktree} was made for ${item.ref}: merge it (\`coordinate\` action merge) or ask the user to discard it`,
			);
	if (holds.length === 0) return undefined;
	holds.push(...inside.map(reservation));
	return `${item.ref} was not completed: this session still holds work for it. Release: ${holds.join("; ")}. Then mark it done again. To end the item without finishing that work, close it (kind obsolete, duplicate or wont_do).`;
}
