import { MemoryError } from "../errors.ts";
import { memoryLabel } from "../query.ts";
import { QUARANTINE_TAG, CANDIDATE_TAG, isRetired, RETIRED_TAG } from "../file/candidate-tags.ts";
import type { Memory } from "../record.ts";
import type { MemoryStore } from "../store.ts";
import type { DbOp } from "./ops.ts";
import { type QueuedChange, queueReviews } from "./review-queue.ts";
import { mayChange } from "./select.ts";

/** The author a pass's own notes carry: below a user in every ranking, like a reflection. */
const AUTHOR = "reflection";
const HIDDEN = new Set([CANDIDATE_TAG, QUARANTINE_TAG, RETIRED_TAG]);

export interface DbPassResult {
	/** One line per change made. */
	applied: string[];
	/** Changes to pinned or global notes, left for `/memory review`. */
	queued: QueuedChange[];
	/** Ops a note's own rules refused (a duplicate, a secret) or whose notes were gone. */
	skipped: string[];
}

/** Keywords a model wrote, without the tags that hide a note. */
const cleanKeywords = (keywords: string | undefined): string =>
	(keywords ?? "")
		.split(/\s+/)
		.filter((tag) => tag && !HIDDEN.has(tag))
		.join(" ");

/**
 * Applies validated `ops` in one transaction: a failure anywhere undoes all of them. Notes are archived (`retire`),
 * never deleted, and never pinned or global ones: those become review entries. `merge` writes the merged note and
 * retires its sources, so undoing it is a restore of each source and a delete of the merged note.
 */
export function applyDbOps(store: MemoryStore, ops: readonly DbOp[], now = Date.now()): DbPassResult {
	const result: DbPassResult = { applied: [], queued: [], skipped: [] };
	const hold = (text: string, why: string, ids: number[]) => result.queued.push({ at: now, text, why, ids });
	// An archived note, also one an earlier operation of this pass archived, is no note to change any more.
	const live = (ids: readonly number[]): Memory[] | undefined => {
		const found = ids.map((id) => store.get(id));
		return found.every((memory): memory is Memory => memory !== undefined && !isRetired(memory)) ? found : undefined;
	};
	const protectedWhy = (notes: readonly Memory[]) => {
		const stop = notes.find((memory) => !mayChange(memory));
		return stop ? `${memoryLabel(stop.id)} is ${stop.pinned ? "pinned" : "global"}` : undefined;
	};
	store.batch(() => {
		for (const op of ops) {
			switch (op.op) {
				case "add":
					try {
						const { memory } = store.set(
							{
								scope: op.scope,
								kind: op.kind,
								title: op.title,
								body: op.body,
								keywords: cleanKeywords(op.keywords),
								author: AUTHOR,
							},
							now,
						);
						result.applied.push(`added ${memoryLabel(memory.id)} "${memory.title}"`);
					} catch (error) {
						if (!(error instanceof MemoryError)) throw error;
						result.skipped.push(`add "${op.title}": ${error.message}`);
					}
					break;
				case "merge": {
					const sources = live(op.targets);
					if (!sources) result.skipped.push(`merge ${op.targets.map(memoryLabel).join(", ")}: a note is gone`);
					else if (protectedWhy(sources))
						hold(`merge ${op.targets.map(memoryLabel).join(", ")} into "${op.title}"`, protectedWhy(sources)!, [
							...op.targets,
						]);
					else {
						const merged = store.addMerged(
							{
								scope: sources[0].scope,
								kind: op.kind ?? sources[0].kind,
								title: op.title,
								body: op.body,
								keywords: cleanKeywords(op.keywords),
								author: AUTHOR,
							},
							now,
						);
						for (const source of sources) store.retire(source.id, `merged into ${memoryLabel(merged.id)}`, now);
						result.applied.push(`merged ${op.targets.map(memoryLabel).join(", ")} into ${memoryLabel(merged.id)}`);
					}
					break;
				}
				case "supersede": {
					const old = live([op.old, op.by]);
					if (!old) result.skipped.push(`supersede ${memoryLabel(op.old)}: a note is gone`);
					else if (protectedWhy([old[0]]))
						hold(`${memoryLabel(op.old)} superseded by ${memoryLabel(op.by)}: ${op.reason}`, protectedWhy([old[0]])!, [
							op.old,
							op.by,
						]);
					else {
						store.retire(op.old, `superseded by ${memoryLabel(op.by)}: ${op.reason}`, now);
						result.applied.push(`${memoryLabel(op.old)} superseded by ${memoryLabel(op.by)}`);
					}
					break;
				}
				case "promote":
					if (!live([op.id])) result.skipped.push(`promote ${memoryLabel(op.id)}: the candidate is gone`);
					else {
						store.promote(op.id, op.evidence, now);
						result.applied.push(`promoted ${memoryLabel(op.id)}`);
					}
					break;
				case "split": {
					const note = live([op.id]);
					if (!note) result.skipped.push(`split ${memoryLabel(op.id)}: the note is gone`);
					else if (protectedWhy(note) || note[0].author === "user")
						hold(
							`split ${memoryLabel(op.id)} into ${op.parts.length} notes`,
							protectedWhy(note) ?? `${memoryLabel(op.id)} is user-written`,
							[op.id],
						);
					else {
						const parts = op.parts.map((part) =>
							store.addMerged(
								{
									scope: note[0].scope,
									kind: part.kind ?? note[0].kind,
									title: part.title,
									body: part.body,
									keywords: cleanKeywords(part.keywords),
									author: AUTHOR,
								},
								now,
							),
						);
						store.retire(op.id, `split into ${parts.map((part) => memoryLabel(part.id)).join(", ")}`, now);
						result.applied.push(
							`split ${memoryLabel(op.id)} into ${parts.map((part) => memoryLabel(part.id)).join(", ")}`,
						);
					}
					break;
				}
				case "noop":
					break;
			}
		}
		queueReviews(store, result.queued, now);
	});
	return result;
}
