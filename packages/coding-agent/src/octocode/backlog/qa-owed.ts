import { backlog as backlogQueries } from "../../../../db/src/api.ts";
import type { FeatureContext } from "../../core/features/index.ts";
import { harnessSource } from "../events/source.ts";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import { qaItemContext } from "./qa-context.ts";
import { linkedPullRequest, qaNote, type QaReviewer } from "./qa-gate.ts";
import { qaVerification } from "./receipts.ts";
import { runBacklog } from "./tool-run.ts";
import { oneWrite } from "./tool-support.ts";

/** The topic a review owed because no reviewer could start is recorded under. */
const UNAVAILABLE_TOPIC = "qa.unavailable";
/** How many owed reviews one successful reviewer start works through; the rest wait for the next start, so a `done` stays quick. */
const OWED_PER_START = 5;

/** Records that `item` completed with its review owed, for hooks and the web view (one row per item version). */
export function recordUnavailable(backlog: Backlog, item: Item, cause: string, signal?: AbortSignal): Promise<void> {
	const at = Date.now();
	const source = harnessSource("backlog");
	return backlog.store.recordEvent(
		{
			at,
			topic: UNAVAILABLE_TOPIC,
			key: `qa-unavailable:${item.ref}`,
			source: JSON.stringify(source),
			payload: JSON.stringify({ item: item.ref, cause }),
			digest: `QA owed on ${item.ref}: ${cause}`,
			dedupeKey: `${UNAVAILABLE_TOPIC}:${item.ref}:${item.version}`,
		},
		signal,
	);
}

/**
 * Called when a reviewer has just started and answered: reviews the items whose review is owed, oldest first and one at a
 * time (at most `OWED_PER_START`). A Ready verdict records the review on the item and clears the debt; any other verdict
 * sends the item back like an ordinary QA failure when this session completed it, and to todo, unassigned, when another
 * session did. Stops at the first review that cannot run. Returns the lines to show the caller, empty when
 * nothing was owed.
 */
export async function reviewOwed(
	backlog: Backlog,
	review: QaReviewer,
	ctx: FeatureContext,
	skip: string,
	signal?: AbortSignal,
): Promise<string[]> {
	const owed = backlogQueries
		.owedReviewSeqs(backlog.store.agent.db, backlog.store.repo)
		.map((seq) => `B${seq}`)
		.filter((ref) => ref !== skip);
	const lines: string[] = [];
	for (const ref of owed.slice(0, OWED_PER_START)) {
		signal?.throwIfAborted();
		const item = backlog.store.get(ref);
		if (!item || item.state !== "done" || item.closed || item.completions.at(-1)?.qa !== "owed") continue;
		const completion = item.completions.at(-1)!;
		const outcome = await review(
			{
				ref: item.ref,
				title: item.title,
				goal: item.goal,
				summary: completion.summary,
				verification: qaVerification(completion.verification, completion.receipt),
				...(completion.receipt ? { receipt: completion.receipt } : {}),
				files: completion.files.map((file) => file.path),
				pullRequest: linkedPullRequest(item.links),
				context: qaItemContext(backlog.store, item),
			},
			ctx,
			signal,
		);
		if (!("verdict" in outcome)) {
			const why = "unavailable" in outcome ? outcome.unavailable : outcome.skipped;
			lines.push(`${owed.length - lines.length} owed review(s), from ${item.ref}, still wait: ${why}`);
			return lines;
		}
		const note = `Owed review, now run. ${qaNote(outcome)}`;
		const word = outcome.verdict.verdict;
		const applied = await oneWrite(() =>
			backlog.store.transactionWhenReady(() => {
				if (word === "Ready") return backlog.store.settleOwedReview(item.ref, item.version, note, backlog.actor);
				const current = backlog.store.get(item.ref);
				if (current?.version !== item.version || current.completions.at(-1)?.id !== completion.id) return false;
				runBacklog(
					backlog,
					{
						op: "update",
						id: item.ref,
						version: item.version,
						state: completion.actor === backlog.actor.id ? "ongoing" : "todo",
						note,
					},
					{ subagent: false, word: "done" },
				);
				return true;
			}, signal),
		);
		if (!applied) {
			lines.push(`${item.ref}: changed during owed QA; the verdict was not applied. Review the current item.`);
		} else if (word === "Ready") {
			lines.push(`${item.ref}: owed QA review ran, Ready`);
		} else if (completion.actor === backlog.actor.id) {
			lines.push(`${item.ref}: owed QA review ran, ${word}: the item was reopened (see its note)`);
		} else {
			lines.push(
				`${item.ref}: owed QA review ran, ${word}: another session completed it, so it went back to todo, unassigned (see its note)`,
			);
		}
	}
	if (owed.length > OWED_PER_START)
		lines.push(`${owed.length - OWED_PER_START} more owed review(s) wait for the next reviewer start.`);
	return lines;
}
