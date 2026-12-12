import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { backlog } from "../../../../db/src/api.ts";
import type { FeatureContext } from "../../core/features/index.ts";
import { BACKLOG_ITEM_ENV, PARENT_SESSION_ENV } from "@octocodeai/octocode-common/env";
import { openBacklog } from "../backlog/context.ts";
import { storeUnavailable } from "./errors.ts";

/** Match the current footer step, then the resume brief's highest priority held item.
 * A delegated child can only use its parent's still-active assignment.
 * Keep a fingerprint in the branch so edits to the goal reopen recall without persisting the goal text.
 */
export function activeRecallGoal(
	ctx: Pick<FeatureContext, "cwd" | "sessionManager">,
	options: { isSubagent: boolean; env?: NodeJS.ProcessEnv },
): { key: string; goal: string } | undefined {
	const env = options.env ?? process.env;
	const delegated = env[BACKLOG_ITEM_ENV];
	const parent = env[PARENT_SESSION_ENV];
	if (options.isSubagent && !(delegated && parent)) return undefined;
	const identify = (ref: string, goal: string) => ({ key: `${ref}:${sha256(goal)}`, goal });
	try {
		const { store, session } = openBacklog(ctx, { isSubagent: options.isSubagent, env });
		if (options.isSubagent) {
			const item = store.get(delegated!);
			return item?.state === "ongoing" && item.assignee === parent ? identify(item.ref, item.goal) : undefined;
		}
		const [step] = store.tasks.tracked(session, true);
		if (step) return identify(step.ref, step.goal);
		const [item] = backlog.ongoingItems(store.agent.db, store.repo, session);
		return item ? identify(`B${item.seq}`, item.goal) : undefined;
	} catch (error) {
		if (storeUnavailable(error)) return undefined;
		throw error;
	}
}
