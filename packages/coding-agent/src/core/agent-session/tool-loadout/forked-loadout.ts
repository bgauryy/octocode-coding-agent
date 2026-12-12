import { inheritedPromptState } from "../../session-manager/inherited-prompt.ts";
import type { SessionInternals } from "../host.ts";
import type { SessionToolLoadout } from "../tool-loadout.ts";
import { spanOf } from "./held-tools.ts";

/**
 * For a fork that copied its parent's declarations (`inherited-prompt.ts`): keeps the active tools its own selection
 * chose and, until a compaction folds the copy, keeps the parent's declarations as they are, refusing the tools the
 * selection leaves out. Returns whether the session is such a fork; any other session restores its loadout instead.
 */
export function keepForkedLoadout(
	tools: Pick<SessionToolLoadout, "held" | "setActiveTools">,
	session: Pick<SessionInternals["session"], "sessionManager" | "agent" | "getActiveToolNames">,
): boolean {
	const state = inheritedPromptState(session.sessionManager.getBranch());
	if (state === "none") return false;
	if (state === "inherited") {
		tools.held.inherit(spanOf(session.agent.state.messages));
		tools.setActiveTools(session.getActiveToolNames());
	}
	return true;
}
