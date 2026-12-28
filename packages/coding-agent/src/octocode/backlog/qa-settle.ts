import { type AgentDb, backlog } from "../../../../db/src/api.ts";
import { type Actor, auditActor, type Item } from "./item.ts";
import { getItem } from "./reads.ts";
import { qaMark } from "./receipts.ts";
import { updateItem } from "./writes.ts";

/**
 * Records an owed review's outcome on the completion it judged; the item stays done. It applies while the item is done
 * with that same completion, title and goal (a note added meanwhile changes none of them), else it writes nothing and
 * returns false. The original completion's author and evidence stay intact; the note and audit identify the session that
 * ran QA. No caller-supplied completion can use this path.
 */
export function settleOwedReview(
	agent: AgentDb,
	repo: string,
	now: () => number,
	reviewed: Pick<Item, "ref" | "title" | "goal" | "completions">,
	note: string,
	actor: Actor,
): boolean {
	return agent.withActor(auditActor(actor), () =>
		agent.transaction(() => {
			const item = getItem(agent.db, repo, reviewed.ref);
			const completion = item?.completions.at(-1);
			if (!item || item.state !== "done" || item.closed || completion?.qa !== "owed") return false;
			if (completion.id !== reviewed.completions.at(-1)?.id) return false;
			if (item.title !== reviewed.title || item.goal !== reviewed.goal) return false;
			const updated = updateItem(agent, repo, now, reviewed.ref, { note, version: item.version }, actor);
			const { id, qa: _qa, ...content } = completion;
			const operationKey = `qa-rerun-${id}`;
			backlog.addCompletion(
				agent.db,
				item.rowId,
				operationKey,
				JSON.stringify({
					...content,
					...qaMark(note),
					operationKey,
					replaces: id,
					at: now(),
					version: updated.version,
				}),
			);
			return true;
		}),
	);
}
