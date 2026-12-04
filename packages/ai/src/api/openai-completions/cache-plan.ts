import type { ChatCompletionMessageParam, ChatCompletionTool } from "../ai-sdk/openai-wire-types.ts";
import { planModel } from "../../model-planner.ts";
import { countHistoryTurns } from "../../utils/cache-profiles.ts";
import type { InstructionBlocks } from "../../utils/instruction-split.ts";
import { completionsMarksFacts } from "../ai-sdk/completions-facts.ts";
import type { CompletionsMarksDecision, CompletionsWireFacts } from "../openai-plan-types.ts";
import type { OpenAICompatCacheControl } from "./types.ts";

export function toolName(tool: ChatCompletionTool): string {
	return tool.type === "function" ? tool.function.name : tool.custom.name;
}

export type { CompletionsWireFacts } from "../openai-plan-types.ts";

/** Measures the counts the marker decision reads on the wire messages and tools the SDK serialized. */
export function completionsWireFacts(
	messages: readonly ChatCompletionMessageParam[],
	tools: readonly ChatCompletionTool[] | undefined,
): CompletionsWireFacts {
	const system = messages.find((candidate) => candidate.role === "system" || candidate.role === "developer");
	return {
		systemPresent: system !== undefined,
		...(typeof system?.content === "string" ? { systemText: system.content } : {}),
		historyTurns: countHistoryTurns(messages),
		toolNames: (tools ?? []).map(toolName),
	};
}

/**
 * Every marker of one Chat Completions request as plain data. Shape: `system.marked[i]` says whether instruction
 * block `i` (an index into `system.split.cached`, or 0 when the prompt stays one block) carries the control;
 * `tool.name` names the tool that ends the cached tool prefix; `history.marks` is how many conversation breakpoints
 * go on: 1 is the tail (the last conversation message that can carry text), 2 adds the previous request's tail (the
 * user or tool message before the final assistant turn). The tail targets are stated by role, not by index, because
 * the wire list is built by the SDK and which message can carry text is only known there.
 */
export interface CompletionsMarkPlan {
	system?: {
		control: OpenAICompatCacheControl;
		split?: { cached: string[]; volatile?: string };
		marked: boolean[];
	};
	tool?: { name: string };
	history?: { control: OpenAICompatCacheControl; marks: 1 | 2 };
}

/** The decision with the split block texts put back: the planner decides from counts, the texts stay here. */
export function completionsMarkPlan(
	decision: CompletionsMarksDecision,
	split: InstructionBlocks | undefined,
): CompletionsMarkPlan {
	const { system, ...rest } = decision;
	if (!system) return rest;
	const { split: counted, ...others } = system;
	return {
		...rest,
		system: {
			...others,
			...(counted && split
				? {
						split: {
							cached: [...split.cached],
							...(split.volatile === undefined ? {} : { volatile: split.volatile }),
						},
					}
				: {}),
		},
	};
}

/**
 * Decides which layers carry a marker with which control. `controls.instructions` covers the leading prompt and the
 * tool prefix, `controls.history` the conversation; either may be undefined to skip that layer. The split is used
 * only when the wire prompt is exactly the split blocks joined. The model planner decides from the counts measured on
 * the wire.
 */
export function planCompletionsMarks(
	facts: CompletionsWireFacts,
	controls: { history?: OpenAICompatCacheControl; instructions?: OpenAICompatCacheControl },
	splitSystem?: InstructionBlocks,
	toolCacheBoundary?: string,
): CompletionsMarkPlan {
	return completionsMarkPlan(
		planModel("completions-marks", completionsMarksFacts(facts, controls, splitSystem, toolCacheBoundary)),
		splitSystem,
	);
}
