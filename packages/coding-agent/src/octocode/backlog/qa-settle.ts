import { type AgentDb, backlog } from "../../../../db/src/api.ts";
import { type Actor, auditActor } from "./item.ts";
import { getItem } from "./reads.ts";
import { updateItem } from "./writes.ts";

/**
 * Records an owed review's verdict, whatever it is, on the exact completed version reviewed; the item stays done. The original completion's author and evidence stay
 * intact; the note and audit identify the session that ran QA. No caller-supplied completion can use this path.
 */
export function settleOwedReview(
	agent: AgentDb,
	repo: string,
	now: () => number,
	ref: string,
	version: number,
	note: string,
	actor: Actor,
): boolean {
	return agent.withActor(auditActor(actor), () =>
		agent.transaction(() => {
			const item = getItem(agent.db, repo, ref);
			const completion = item?.completions.at(-1);
			if (item?.version !== version || item.state !== "done" || item.closed || completion?.qa !== "owed") return false;
			const updated = updateItem(agent, repo, now, ref, { note, version }, actor);
			const { id, qa: _qa, ...content } = completion;
			const operationKey = `qa-rerun-${id}`;
			backlog.addCompletion(
				agent.db,
				item.rowId,
				operationKey,
				JSON.stringify({ ...content, operationKey, replaces: id, at: now(), version: updated.version }),
			);
			return true;
		}),
	);
}
