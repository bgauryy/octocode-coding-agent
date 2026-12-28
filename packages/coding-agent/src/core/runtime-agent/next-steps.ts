import { AsyncLocalStorage } from "node:async_hooks";
import type { Agent, AgentLoopConfig, AgentMessage } from "@octocodeai/octocode-agent-core";
import { displayOf } from "@octocodeai/octocode-common/text";
import type { HostNormalizedMessage, NextStep } from "@octocodeai/octocode-contracts/host-ports";
import { inputOrigin } from "../input-origin.ts";
import type { RuntimeRunSpec } from "./ports.ts";

export function supportsNextSteps(api: string | undefined): boolean {
	return api === "openai-completions" || api === "anthropic-messages";
}

/** Only the initiating editor can read this slot. Never put it in agent state, prompt options or session events. */
export interface NextStepsSlot {
	active(): boolean;
	steps?: NextStep[];
	/** The last complete answer only. Neither reasoning nor tool results can seed a fallback. */
	fallbackAnswer?: string;
}

export function clearNextSteps(slot: NextStepsSlot | undefined): void {
	if (!slot) return;
	slot.steps = undefined;
	slot.fallbackAnswer = undefined;
}

/** Only a substantial, complete text answer from a normal tool-enabled request qualifies. */
export function fallbackAnswer(message: HostNormalizedMessage, config: AgentLoopConfig): string | undefined {
	if (
		message.stopReason !== "stop" ||
		message.errorMessage !== undefined ||
		message.toolCalls.length ||
		(config.toolChoice ?? "auto") !== "auto"
	)
		return;
	// Custom sampling can override the tool list and selection on the provider wire.
	const { model } = config;
	for (const params of [
		model.samplingParams,
		model.samplingParamsByThinkingLevel?.[config.reasoning ?? "off"],
		config.samplingParams,
	]) {
		if (params?.tools !== undefined || params?.tool_choice !== undefined) return;
	}
	const answer = message.text.trim();
	// Count Unicode code points, including line breaks, without copying the entire answer.
	return /^.{120}/su.test(answer) ? answer : undefined;
}

interface Submission {
	agent: Agent;
	text: string;
	slot: NextStepsSlot;
	claimed?: boolean;
}
const submissions = new AsyncLocalStorage<Submission>();

/** An async context alone is insufficient: tools and their child agents inherit it. */
export function withNextSteps<T>(submission: Submission, start: () => T): T {
	return submissions.run(submission, start);
}

export function claimNextSteps(agent: Agent, spec: RuntimeRunSpec, prompts: AgentMessage[]): NextStepsSlot | undefined {
	const submission = submissions.getStore();
	if (!submission || submission.agent !== agent) return;
	const { slot, text } = submission;
	clearNextSteps(slot);
	if (submission.claimed || spec.mode !== "prompt" || spec.inputKind !== "initial" || inputOrigin() !== "terminal")
		return;
	submission.claimed = true;
	// Check the actual prompt after command expansion, input hooks and path attachment.
	const users = prompts.filter((message) => message.role === "user");
	if (users.length !== 1) return;
	const content = users[0].content;
	let raw: string;
	if (typeof content === "string") raw = content;
	else {
		if (content.length !== 1 || content[0].type !== "text") return;
		raw = content[0].text;
	}
	// The event loop adds a source header to typed input before the runtime sees it.
	const { body, origin } = displayOf(raw);
	if (body !== text || (origin && origin.kind !== "terminal")) return;
	return slot.active() ? slot : undefined;
}
