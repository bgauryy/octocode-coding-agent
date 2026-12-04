import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { RunState } from "./run-state.ts";

/** The host's own object for a message the runtime sent back, when the host holds one equal to it. */
function ownOr(held: readonly AgentMessage[], message: AgentMessage): AgentMessage {
	return held.find((own) => own === message || isDeepStrictEqual(own, message)) ?? message;
}

/** The host's messages first, then the runtime's that the host does not hold (by content), without repeats. */
function merge(held: readonly AgentMessage[], unread: readonly AgentMessage[]): AgentMessage[] {
	const merged = [...held];
	for (const message of unread) {
		const own = ownOr(held, message);
		if (!merged.includes(own)) merged.push(own);
	}
	return merged;
}

/**
 * Puts back into the agent's queues the input the host drained for the run and the run never committed. Two places
 * hold it: the host itself (a poll answered, the run ended before the next `turn.begin`) and the runtime's `agent_end`
 * (`unreadSteering`, `unreadFollowUps`: a reply it drained that no poll read). The same message can be in both, which
 * counts once, as the host's own object.
 */
export function restoreUnreadInput(run: RunState): void {
	const restore = run.config.restoreQueuedMessages;
	const staged = run.staged;
	const held = { steer: [] as AgentMessage[], followUp: [] as AgentMessage[] };
	held[run.pending.kind].push(...run.pending.messages);
	if (staged) held[staged.kind].push(...staged.pending);
	run.pending = { kind: "steer", messages: [] };
	run.staged = undefined;
	const steering = merge(held.steer, run.unreadSteering);
	const followUps = merge(held.followUp, run.unreadFollowUps);
	run.unreadSteering = [];
	run.unreadFollowUps = [];
	if (steering.length > 0) restore?.("steer", steering);
	if (followUps.length > 0) restore?.("followUp", followUps);
}
