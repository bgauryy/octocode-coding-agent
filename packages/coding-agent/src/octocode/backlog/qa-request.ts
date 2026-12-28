import type { Completion } from "@octocodeai/octocode-contracts/backlogs";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import type { QaTrees } from "./qa-baseline.ts";
import { qaItemContext } from "./qa-context.ts";
import { linkedPullRequest, type QaRequest } from "./qa-gate.ts";
import { qaVerification } from "./receipts.ts";

/** What a reviewer is given of `item` and the completion reported for it, with the trees that bound its changes. */
export function qaRequest(
	backlog: Backlog,
	item: Item,
	completion: Pick<Completion, "summary" | "verification" | "files" | "receipt">,
	trees: QaTrees,
): QaRequest {
	const { receipt } = completion;
	return {
		ref: item.ref,
		title: item.title,
		goal: item.goal,
		summary: completion.summary,
		verification: qaVerification(completion.verification, receipt),
		...(receipt ? { receipt } : {}),
		files: completion.files.map((file) => file.path),
		pullRequest: linkedPullRequest(item.links),
		context: qaItemContext(backlog.store, item),
		...trees,
	};
}
