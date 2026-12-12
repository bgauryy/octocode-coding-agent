import { createStore, type StoreApi } from "zustand/vanilla";

/** How a subagent's run ended, for the footer's tally: `cancelled` (stopped by someone) is in neither bucket. */
export type AgentResult = "done" | "failed";

/**
 * What the footer says about the subagents that already ended: how each ended (the latest end of a child wins, a resumed
 * child ends again) and the isolated results still on `refs/octocode/<id>`, waiting for `/agents merge`.
 */
export interface AgentTally {
	ended: ReadonlyMap<string, AgentResult>;
	ready: readonly string[];
}

export type AgentTallyStore = StoreApi<AgentTally>;

/** A store with nothing ended and nothing to merge. */
export function createAgentTallyStore(): AgentTallyStore {
	return createStore<AgentTally>()(() => ({ ended: new Map(), ready: [] }));
}

const stores = new WeakMap<object, AgentTallyStore>();

/** The tally of the session `owner` (its feature setup) belongs to, as `liveAgentsOf`. */
export function agentTallyOf(owner: object): AgentTallyStore {
	let store = stores.get(owner);
	if (!store) {
		store = createAgentTallyStore();
		stores.set(owner, store);
	}
	return store;
}

/** The result an `AgentEnd.outcome` counts as: a failure, a run that reported (`done`, `partial`, `blocked`), or none (stopped). */
export function agentResult(outcome: string | undefined): AgentResult | undefined {
	if (outcome === "stopped") return undefined;
	return outcome === "failed" ? "failed" : "done";
}

/** Records how child `id` ended; an end that counts as neither takes the child out of the tally. */
export function noteAgentResult(store: AgentTallyStore, id: string, outcome: string | undefined): void {
	const result = agentResult(outcome);
	const ended = new Map(store.getState().ended);
	if (result) ended.set(id, result);
	else ended.delete(id);
	store.setState({ ended });
}

/** Publishes the isolated results waiting to merge; an unchanged list notifies nobody. */
export function setMergeReady(store: AgentTallyStore, ready: readonly string[]): void {
	const sorted = [...ready].sort();
	const now = store.getState().ready;
	if (sorted.length === now.length && sorted.every((id, index) => id === now[index])) return;
	store.setState({ ready: sorted });
}

/** The counts the footer sends. */
export function tallyCounts(tally: AgentTally): { done: number; failed: number; mergeReady: number } {
	let done = 0;
	let failed = 0;
	for (const result of tally.ended.values()) {
		if (result === "done") done++;
		else failed++;
	}
	return { done, failed, mergeReady: tally.ready.length };
}

/**
 * The one-time line for an isolated child that ended with a saved result: where it is and what to run. A failed child's
 * ref is kept for inspection, so the line says that instead.
 */
export function mergeReadyNotice(id: string, result: AgentResult | undefined): string {
	return result === "failed"
		? `✗ ${id} failed · ref kept (/agents merge ${id} or /agents discard ${id})`
		: `◈ ${id} finished · ready to merge (/agents merge ${id})`;
}
