import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { equalAsJson } from "./event-port.ts";
import type { RunState } from "./run-state.ts";

/** Batched user inputs can all have the same timestamp. Reuse their text without copying attachments. */
function promptText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	return content.find((part) => part.type === "text")?.text;
}

/** Each unread echo can account for one held occurrence. Identical additional inputs are still separate requests. */
function merge(held: AgentMessage[], unread: readonly AgentMessage[]): AgentMessage[] {
	let matched = 0;
	while (matched < held.length && matched < unread.length && equalAsJson(held[matched], unread[matched])) matched++;
	if (matched === unread.length) return held;
	if (matched === held.length) return held.concat(unread.slice(matched));

	// A missing or reordered echo should not turn every following lookup into a full scan.
	// Timestamps need not be unique. Check the full wire value within a bucket.
	const byTime = new Map<number, Map<string | undefined, AgentMessage[]>>();
	for (let i = matched; i < held.length; i++) {
		const own = held[i];
		let byPrompt = byTime.get(own.timestamp);
		if (!byPrompt) byTime.set(own.timestamp, (byPrompt = new Map()));
		const text = promptText(own);
		const bucket = byPrompt.get(text);
		if (bucket) bucket.push(own);
		else byPrompt.set(text, [own]);
	}
	const merged = [...held];
	for (let i = matched; i < unread.length; i++) {
		const message = unread[i];
		const bucket = byTime.get(message.timestamp)?.get(promptText(message));
		const at = bucket?.findIndex((own) => equalAsJson(own, message)) ?? -1;
		if (bucket && at >= 0) {
			bucket[at] = bucket[bucket.length - 1];
			bucket.pop();
		} else merged.push(message);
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
	held[run.pending.kind] = run.pending.messages;
	if (staged) held[staged.kind] = held[staged.kind].concat(staged.pending);
	run.pending = { kind: "steer", messages: [] };
	run.staged = undefined;
	const steering = merge(held.steer, run.unreadSteering);
	const followUps = merge(held.followUp, run.unreadFollowUps);
	run.unreadSteering = [];
	run.unreadFollowUps = [];
	if (steering.length > 0) restore?.("steer", steering);
	if (followUps.length > 0) restore?.("followUp", followUps);
}
