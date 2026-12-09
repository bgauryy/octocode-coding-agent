/**
 * The session as the application service sees it. Adapters run session operations through `ApplicationPort.invoke`;
 * only the operations listed here are reachable, so a new public session method joins the adapter surface only when it
 * is added to this list. The service itself reads the few session members in `ApplicationSession`.
 */

import type {
	ApplicationOperation,
	ApplicationOperationArgs,
	ApplicationOperationResult,
} from "@octocodeai/octocode-contracts";
import type { DeltaLaneConfig } from "@octocodeai/octocode-agent-core";
import type { AgentSessionApi } from "../agent-session/api.ts";

const APPLICATION_OPERATIONS = [
	"prompt",
	"steer",
	"followUp",
	"sendUserMessage",
	"abort",
	"stopActiveWork",
	"abortCompaction",
	"abortBranchSummary",
	"compact",
	"executeBash",
	"runUserBash",
	"recordBashResult",
	"abortBash",
	"setModel",
	"cycleModel",
	"setScopedModels",
	"setThinkingLevel",
	"cycleThinkingLevel",
	"getContextWindowLimit",
	"setContextWindow",
	"setCacheWarmingMode",
	"setSteeringMode",
	"setFollowUpMode",
	"setQueuedInputMode",
	"clearQueue",
	"holdQueuedInput",
	"releaseQueuedInput",
	"moveQueuedInput",
	"removeQueuedInput",
	"setSessionName",
	"navigateTree",
	"reload",
	"getContextReport",
	"askSideQuestion",
	"getRepositoryDiff",
	"getUntrackedDiff",
	"exportToHtml",
	"exportToJsonl",
	"summarizeForBugReport",
] as const satisfies readonly (keyof AgentSessionApi)[];

const OPERATIONS: ReadonlySet<string> = new Set(APPLICATION_OPERATIONS);

/** The session methods `invoke` runs. */
type SessionOperations = Pick<AgentSessionApi, (typeof APPLICATION_OPERATIONS)[number]>;

/** Operations the port runs over the session's parts, for which the session has no method of its own. */
interface PortOperations {
	/**
	 * Labels a session tree entry, or clears its label (`null`), as the Node tree selector does: a label entry appended
	 * to the session (`appendLabelChange`). Returns that entry's id; an unknown entry id throws.
	 */
	setEntryLabel(entryId: string, label: string | null): string;
}

/** The operations `invoke` runs. */
export type ApplicationOperations = SessionOperations & PortOperations;

/** What the application service reads from its session, besides the operations. */
export type ApplicationSession = SessionOperations &
	Pick<
		AgentSessionApi,
		"sessionId" | "messages" | "isStreaming" | "model" | "sessionManager" | "subscribe" | "answerDialog" | "holdDialog"
	> &
	// Optional so a session without tools (a fixture) still projects; its calls then use the generic display. A session
	// without a model runtime publishes no thinking levels, billing, spend split or model list, and refuses `setModel`;
	// one without settings publishes no startup default.
	{ setDeltaLane?: (lane: DeltaLaneConfig | undefined) => void } & Partial<
		Pick<
			AgentSessionApi,
			| "getToolRenderers"
			| "modelRuntime"
			| "thinkingLevel"
			| "getAvailableThinkingLevels"
			| "getContextUsage"
			| "settingsManager"
		>
	>;

function portOperations(session: Pick<ApplicationSession, "sessionManager">): PortOperations {
	return {
		setEntryLabel: (entryId, label) => session.sessionManager.appendLabelChange(entryId, label ?? undefined),
	};
}

/** Run a listed operation on the session; any other name, even of a session method, is refused. */
export function invokeOperation<K extends ApplicationOperation<ApplicationOperations>>(
	session: SessionOperations & Pick<ApplicationSession, "sessionManager">,
	operation: K,
	args: ApplicationOperationArgs<ApplicationOperations, K>,
): ApplicationOperationResult<ApplicationOperations, K> {
	if (operation !== "setEntryLabel" && !OPERATIONS.has(operation))
		throw new Error(`${operation} is not an application operation`);
	const target = operation === "setEntryLabel" ? portOperations(session) : session;
	const method = (
		target as unknown as Record<K, (...parameters: typeof args) => ApplicationOperationResult<ApplicationOperations, K>>
	)[operation];
	return method.apply(target, args);
}
