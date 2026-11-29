import type { UsageBasis } from "../../../../db/src/api.ts";
import type { BacklogStore } from "../backlog/store.ts";
import { parseRef } from "../backlog/item.ts";

/** The item (and task) a request is booked to; `itemSeq` 0 is unattributed, with the refs the session held (`B3,B7`). */
export interface Focus {
	itemSeq: number;
	taskSeq: number;
	basis: Exclude<UsageBasis, "run">;
	held: string;
}

/** Who records: the backlog actor id (`self`: the session id, a child's team id) and the item a child was started for. */
export interface Recorder {
	store: BacklogStore;
	self: string;
	startedFor?: string | undefined;
}

/**
 * The focus of a request when it is recorded, in this order:
 * 1. the item of the session's ongoing step: the first ongoing step owned by an item among its own steps, those of the
 *    items it holds (the footer's `currentStep` rule, ongoing only) and, for a child, the steps it took on its item;
 * 2. the item a child was started for;
 * 3. the one item the session holds (ongoing, assigned to it);
 * 4. else unattributed, naming the items held then, so each one's share is bounded but never guessed.
 */
export function focusOf({ store, self, startedFor }: Recorder): Focus {
	const held = store.list({ states: ["ongoing"], assignees: [self] }).items;
	const steps = [
		...store.tasks.list({ session: self, states: ["ongoing"] }),
		...held.flatMap((item) => store.tasks.list({ item: item.ref, states: ["ongoing"] })),
		...(startedFor
			? store.tasks.list({ item: startedFor, states: ["ongoing"] }).filter((task) => task.assignee === self)
			: []),
	];
	const step = steps.find((task) => task.owner.kind === "item");
	const stepItem = step?.owner.kind === "item" ? parseRef(step.owner.ref) : undefined;
	if (step && stepItem !== undefined) return { itemSeq: stepItem, taskSeq: step.seq, basis: "task", held: "" };
	const started = startedFor ? parseRef(startedFor) : undefined;
	if (started !== undefined) return { itemSeq: started, taskSeq: 0, basis: "child", held: "" };
	const [only] = held;
	if (only && held.length === 1) return { itemSeq: only.seq, taskSeq: 0, basis: "held", held: "" };
	return {
		itemSeq: 0,
		taskSeq: 0,
		basis: "unattributed",
		held: held
			.map((item) => item.seq)
			.sort((a, b) => a - b)
			.map((seq) => `B${seq}`)
			.join(","),
	};
}

/**
 * `focusOf`, read again only when the board's file changed (`BacklogStore.revision`) or the actor did (a child learns its
 * team id after it starts): one stat per request otherwise.
 */
export function cachedFocus(recorder: Recorder): () => Focus {
	let revision: string | undefined;
	let focus: Focus | undefined;
	return () => {
		const now = `${recorder.self}\0${recorder.store.revision}`;
		if (focus === undefined || now !== revision) {
			focus = focusOf(recorder);
			revision = now;
		}
		return focus;
	};
}
