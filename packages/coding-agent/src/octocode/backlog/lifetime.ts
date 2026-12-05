import { backlog } from "../../../../db/src/api.ts";
import { isUnderReview } from "./review-marker.ts";
import { BacklogError, type Actor, type BacklogStore } from "./store.ts";

/** The note a graceful exit leaves on each item it returns; the same text is how a resume recognises it. */
const exitNote = (session: string) => `Returned to todo: holder ${session} ended. Resuming ${session} restores it.`;

/** Prefix of the note `store.releaseEnded` writes when returning a dead holder's idle claim to todo. */
const endedReleasePrefix = (session: string) =>
	`Returned to todo: holder ${session} ended and the claim sat idle for over `;

/**
 * A session that ends gracefully (not a reload, which continues) returns its own ongoing items to todo, except those a
 * child run works on (`marks.workers`, a lingering child included) and those a QA review runs on (`isUnderReview`).
 * Returns the refs released.
 */
export function releaseOwn(store: BacklogStore, actor: Actor, now: number = Date.now()): string[] {
	const items = store.list({ states: ["ongoing"], assignees: [actor.id] }).items;
	const marks = store.marks(items, actor.id);
	const released: string[] = [];
	for (const item of items) {
		if (marks.get(item.ref)?.workers?.length || isUnderReview(item, now)) continue;
		try {
			store.update(item.ref, { state: "todo", note: exitNote(actor.id), version: item.version }, actor);
			released.push(item.ref);
		} catch (error) {
			// Another session changed the item meanwhile: it stands as it is.
			if (!(error instanceof BacklogError)) throw error;
		}
	}
	return released;
}

/**
 * The session started again (a resume, or a continued start): the items its exit released and nobody touched since go
 * back to ongoing for it. An item touched or claimed by anyone else stays as it is. Returns the refs restored.
 */
export function restoreOwn(store: BacklogStore, actor: Actor): string[] {
	const restored: string[] = [];
	const items = backlog.releasedItems(store.agent.db, store.repo, exitNote(actor.id), endedReleasePrefix(actor.id));
	for (const item of items) {
		const ref = `B${item.seq}`;
		try {
			store.update(
				ref,
				{ state: "ongoing", note: `Restored: holder ${actor.id} resumed.`, version: item.version },
				actor,
			);
			restored.push(ref);
		} catch (error) {
			if (!(error instanceof BacklogError)) throw error;
		}
	}
	return restored;
}
