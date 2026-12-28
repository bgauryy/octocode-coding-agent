import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { FeatureSetup } from "../core/features/index.ts";
import { notify } from "./shared/commands.ts";
import { derivePhase, isPendingPhase, sessionPhaseOf } from "./shared/session-phase.ts";

/** The custom message that asks the model once more for an answer after an empty reply. */
export const EMPTY_REPLY_TYPE = "octocode-empty-reply";

const EMPTY_REPLY_REQUEST =
	"Your last reply had no text and no tool call. Give your answer, or take the next step with a tool call.";

/** What the run fails with, and the terminal says, after the retry came back empty too. */
const EMPTY_REPLY_FAILURE = "The model replied with no text twice in a row, so the run ended without an answer.";

/** A turn that produced nothing the user can read or the loop can run: no text beyond whitespace and no tool call. */
function isEmptyStop(message: AgentMessage | undefined): boolean {
	if (message?.role !== "assistant" || message.stopReason !== "stop") return false;
	return !message.content.some(
		(block) => block.type === "toolCall" || (block.type === "text" && block.text.trim() !== ""),
	);
}

const isInput = (message: AgentMessage) => message.role !== "assistant" && message.role !== "toolResult";

/**
 * What last asked the model to act: the latest unbroken group of messages that are neither the model's own nor tool
 * results. The user's prompt and steering are `user` messages, and the context features add behind a prompt (recalled
 * memory, the backlog digest) stands in its group. A wake (a timer, a finished job, a child's report, mail) and this
 * feature's own request are `custom` messages that follow a reply or a tool result, so they start a group of their own.
 */
function latestInputs(messages: readonly AgentMessage[]): readonly AgentMessage[] {
	const end = messages.findLastIndex(isInput) + 1;
	const start = messages.slice(0, end).findLastIndex((message) => !isInput(message)) + 1;
	return messages.slice(start, end);
}

/**
 * A reply that ends a run with no text and no tool call used to end it silently. When the user's own input is what it
 * answers, the model is asked once for an answer or a next step; a second empty reply ends the run as failed and says
 * so. The request is a custom message appended after the empty reply, which providers leave out of requests, so the
 * request stays valid and earlier bytes do not change.
 *
 * What stays as it was: a run a wake started or ended on (the prompt tells the agent to end a wake that changes
 * nothing with no text), a session with background work, a timer or a wake pending (the agent is waiting for it),
 * queued input, a continuation another handler already asked for, any stop other than `stop`, and subagents, whose
 * parent is told they ended without an answer. Registered before the headless hold, which waits for background work.
 */
export function registerEmptyReply(api: FeatureSetup, options: { isSubagent: boolean }): void {
	if (options.isSubagent) return;
	const phase = sessionPhaseOf(api);
	api.bus.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed" || event.continue) return undefined;
		const messages = event.context.contextMessages;
		if (!isEmptyStop(messages.at(-1))) return undefined;
		if (ctx.hasPendingMessages() || event.context.pendingMessages.length > 0) return undefined;
		// The run itself is active here; what the session waits for is the work, the timers and the wakes.
		if (isPendingPhase(derivePhase({ ...phase.factsNow(), run: { active: false }, dialog: undefined })))
			return undefined;
		const inputs = latestInputs(messages);
		if (!inputs.some((input) => input.role === "user")) {
			if (inputs.some((input) => input.role === "custom" && input.customType === EMPTY_REPLY_TYPE)) {
				// Without a UI the run's own report writes the recorded failure.
				if (ctx.hasUI) notify(ctx.ui, EMPTY_REPLY_FAILURE, "warning");
				ctx.failRun(EMPTY_REPLY_FAILURE);
			}
			return undefined;
		}
		return {
			entries: [
				...event.entries,
				{ type: "custom_message" as const, customType: EMPTY_REPLY_TYPE, content: EMPTY_REPLY_REQUEST, display: true },
			],
			continue: true,
		};
	});
}
