/**
 * Bedrock Converse: the cache points (system blocks, tools, history), the thinking fields, the output limit and the
 * sampling rule for high reasoning decided as plain data by the caller, then applied through the same AI SDK path, send
 * the request the adapter sends today.
 *
 * "Apply" runs with caching off, no instruction boundaries and no reasoning level in its options. The leading prompt
 * arrives as one message and the plan cuts it, marks it and the history, and inserts the tool cache point.
 */
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { bedrockSdkMapping } from "../../src/api/ai-sdk/bedrock-map.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/bedrock-converse-stream.ts";
import { buildAdditionalModelRequestFields } from "../../src/api/bedrock-converse-stream/request-fields.ts";
import {
	bedrockCacheProfile,
	isAnthropicClaudeModel,
	supportsAdaptiveThinking,
	supportsPromptCaching,
} from "../../src/api/bedrock-converse-stream/model-match.ts";
import { longCacheTtl } from "../../src/api/bedrock-converse-stream/model-support.ts";
import type { BedrockOptions } from "../../src/api/bedrock-converse-stream/types.ts";
import { capCacheBreakpoints } from "../../src/api/anthropic-messages/cache-breakpoints.ts";
import {
	adjustMaxTokensForThinking,
	buildBaseOptions,
	clampMaxTokensToContext,
	clampReasoning,
	requestedReasoningEffort,
	thinkingBudgetForLevel,
	thinkingBudgetReduction,
} from "../../src/api/simple-options.ts";
import { fitClaudeThinkingBudget } from "../../src/api/anthropic-messages/thinking-budget.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { isBedrockNova2 } from "../../src/utils/bedrock-models.ts";
import { resolveLayeredCacheRetention } from "../../src/utils/cache-policy.ts";
import { countHistoryTurns, planCacheMarkers } from "../../src/utils/cache-profiles.ts";
import { splitSystemMessageIntoBlocks } from "../../src/utils/instruction-split.ts";
import { collapseSystemMessages, getInitialSystemMessage } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

type Point = { type: "default"; ttl?: string };
type Mark =
	| { at: { kind: "system"; index: number }; point: Point }
	| { at: { kind: "message"; index: number }; point: Point };

interface BedrockPlan {
	maxTokens: number;
	/** The options the Converse request is built from: the level and budgets, as the caller chose them. */
	reasoning: Pick<BedrockOptions, "reasoning" | "thinkingBudgets" | "thinkingBudgetReduction">;
	/** `providerOptions.bedrock.additionalModelRequestFields`. */
	additionalModelRequestFields?: Record<string, unknown>;
	/** The leading prompt cut into blocks (absent: one message). */
	system?: { cached: string[]; volatile?: string };
	/** Cache points on system messages and conversation messages, by index after the cut. */
	marks: Mark[];
	/** The tool cache point: inserted after the named tool, or at the end of the list. */
	toolPoint?: { point: Point; after?: string };
	maxMarkers: number;
	/** Nova 2 sends no temperature or top_p with high reasoning. */
	dropSampling: boolean;
}

/**
 * NOT a pure function today: all of it is inline in `bedrockSdkMapping` (api/ai-sdk/bedrock-map.ts) and `streamSimple`
 * (api/bedrock-converse-stream.ts). Positions are computed here over the messages the SDK would receive before any
 * point, taken from the adapter's own mapping with caching off.
 */
function plan(
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
): BedrockPlan {
	// thinking: the body of streamSimple
	const base = buildBaseOptions(model, context, user, undefined);
	let maxTokens = base.maxTokens!;
	let reasoning: BedrockPlan["reasoning"];
	if (!user.reasoning) reasoning = { reasoning: undefined };
	else if (!isAnthropicClaudeModel(model)) reasoning = { reasoning: requestedReasoningEffort(model, user) };
	else if (supportsAdaptiveThinking(model.id, model.name))
		reasoning = { reasoning: user.reasoning, thinkingBudgets: user.thinkingBudgets };
	else {
		const adjusted = adjustMaxTokensForThinking(base.maxTokens, model.maxTokens, user.reasoning, user.thinkingBudgets);
		maxTokens = clampMaxTokensToContext(model, context, adjusted.maxTokens);
		const budget = fitClaudeThinkingBudget(adjusted.thinkingBudget, maxTokens);
		reasoning = {
			reasoning: budget === 0 ? undefined : user.reasoning,
			thinkingBudgetReduction: thinkingBudgetReduction(
				fitClaudeThinkingBudget(thinkingBudgetForLevel(user.reasoning, user.thinkingBudgets), model.maxTokens),
				budget,
			),
			thinkingBudgets: { ...user.thinkingBudgets, [clampReasoning(user.reasoning)!]: budget },
		};
	}
	const options: BedrockOptions = { ...base, ...reasoning, maxTokens };

	// cache: the messages and tools as the SDK receives them, before any point
	const before = bedrockSdkMapping(model, context, { ...options, cacheRetention: "none", reasoning: undefined });
	const messages = before.messages!;
	const names = Object.keys(before.tools!);
	const retention = resolveLayeredCacheRetention(options);
	const shortInstructions = retention.instructions !== "none" && !longCacheTtl(model, retention.instructions).ttl;
	const history = shortInstructions && longCacheTtl(model, retention.history).ttl ? "short" : retention.history;
	const point = (value: typeof history): Point | undefined =>
		value !== "none" && supportsPromptCaching(model, options.env)
			? { type: "default", ...longCacheTtl(model, value) }
			: undefined;
	const profile = bedrockCacheProfile(model, options.env);
	const toolPoints = names.length > 0 && profile.markers.tools && point(retention.instructions) !== undefined;
	const sharedEnd = toolPoints && options.toolCacheBoundary ? Math.max(0, names.indexOf(options.toolCacheBoundary)) : 0;
	const initial = getInitialSystemMessage(collapseSystemMessages(context).messages);
	const split = initial
		? splitSystemMessageIntoBlocks(
				initial,
				options.instructionCacheBoundary,
				options.instructionVolatileBoundary,
				options.instructionWorkspaceBoundary,
			)
		: undefined;
	const systemIndex = messages.findIndex((m) => m.role === "system");
	const layout = planCacheMarkers(profile, {
		instructionBlocks: split ? split.cached.length : systemIndex >= 0 ? 1 : 0,
		workspaceBlock: split?.workspace === true,
		instructions: point(retention.instructions) !== undefined,
		history: point(history) !== undefined,
		historyTurns: countHistoryTurns(messages),
		tools: names.length,
		toolBoundary: sharedEnd > 0,
	});
	const marks: Mark[] = [];
	const instructionPoint = point(retention.instructions);
	if (systemIndex >= 0 && instructionPoint)
		for (const [index, marked] of layout.blocks.entries())
			if (marked) marks.push({ at: { kind: "system", index: systemIndex + index }, point: instructionPoint });
	const historyPoint = point(history);
	const last = messages.at(-1);
	if ((last?.role === "user" || last?.role === "tool") && layout.history > 0 && historyPoint) {
		marks.push({ at: { kind: "message", index: messages.length - 1 }, point: historyPoint });
		const assistant = messages.findLastIndex((m) => m.role === "assistant");
		const previous = messages[assistant - 1];
		if (previous && (previous.role === "user" || previous.role === "tool") && layout.history > 1)
			marks.push({ at: { kind: "message", index: assistant - 1 }, point: historyPoint });
	}
	return {
		maxTokens,
		reasoning,
		additionalModelRequestFields: buildAdditionalModelRequestFields(model, options),
		system: split
			? { cached: [...split.cached], ...(split.volatile === undefined ? {} : { volatile: split.volatile }) }
			: undefined,
		marks,
		toolPoint:
			layout.tool && toolPoints && instructionPoint
				? { point: instructionPoint, after: sharedEnd > 0 ? names[sharedEnd - 1] : undefined }
				: undefined,
		maxMarkers: profile.maxMarkers,
		dropSampling: isBedrockNova2(model.id) && ["high", "xhigh", "max"].includes(options.reasoning ?? ""),
	};
}

const withPoint = (message: ModelMessage, point?: Point): ModelMessage => {
	message.providerOptions = point ? { bedrock: { cachePoint: point } } : undefined;
	return message;
};

const MODELS: [string, () => Model<"bedrock-converse-stream">][] = [
	["Claude Opus 4.8 (adaptive thinking)", () => getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8")],
	[
		"Claude Haiku 4.5 (budget thinking)",
		() => getBuiltinModel("amazon-bedrock", "global.anthropic.claude-haiku-4-5-20251001-v1:0"),
	],
	[
		"Nova 2 Lite (explicit cache, reasoningConfig)",
		() => getBuiltinModel("amazon-bedrock", "global.amazon.nova-2-lite-v1:0"),
	],
];
const REASONING: (ThinkingLevel | undefined)[] = ["high", "low", undefined];
const common = { apiKey: "test-token", env: {}, region: "us-east-1", maxRetries: 0, temperature: 0.7 } as const;

describe.each(MODELS)("bedrock-converse-stream plan as data: %s", (_label, getModel) => {
	describe.each(CACHE_CASES)("$label", ({ options: cache }) => {
		it.each(REASONING)("thinking %s: the plan applied through the SDK sends today's body", async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const user = { ...common, ...BOUNDARIES, ...cache, reasoning };

			const baseline = await capture((fetch) => streamSimple(model, context, { ...user, fetch }));

			const wirePlan = JSON.parse(JSON.stringify(plan(model, context, user))) as BedrockPlan;
			const send = (planned: boolean) =>
				capture((fetch) => {
					const options: BedrockOptions = { ...common, cacheRetention: "none", maxTokens: wirePlan.maxTokens, fetch };
					const mapping = bedrockSdkMapping(model, context, options);
					if (!planned) return streamSdk(model, context, options, mapping);
					const messages = mapping.messages!;
					const systemIndex = messages.findIndex((m) => m.role === "system");
					if (wirePlan.system && systemIndex >= 0) {
						const { cached, volatile } = wirePlan.system;
						messages.splice(
							systemIndex,
							1,
							...cached.map((content): ModelMessage => ({ role: "system", content })),
							...(volatile === undefined ? [] : [{ role: "system" as const, content: volatile }]),
						);
					}
					for (const { at, point } of wirePlan.marks) withPoint(messages[at.index], point);
					const augment = mapping.augmentRequest!;
					return streamSdk(model, context, options, {
						...mapping,
						providerOptions: {
							bedrock: { additionalModelRequestFields: wirePlan.additionalModelRequestFields },
						} as never,
						augmentRequest: (body) => {
							augment(body);
							const inference = body.inferenceConfig as { temperature?: number; topP?: number } | undefined;
							if (wirePlan.dropSampling && inference) {
								delete inference.temperature;
								delete inference.topP;
							}
							const config = body.toolConfig as
								| { tools?: { toolSpec?: { name?: string }; cachePoint?: Point }[] }
								| undefined;
							if (wirePlan.toolPoint && config?.tools?.length) {
								const after = wirePlan.toolPoint.after
									? config.tools.findIndex((entry) => entry.toolSpec?.name === wirePlan.toolPoint!.after) + 1
									: 0;
								config.tools.splice(after > 0 ? after : config.tools.length, 0, {
									cachePoint: wirePlan.toolPoint.point,
								});
							}
							if (wirePlan.maxMarkers > 0) capCacheBreakpoints(body, wirePlan.maxMarkers);
						},
					});
				});
			const applied = await send(true);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: with caching on, the unplanned call (caching off, no boundaries) differs from the baseline.
			const cacheOn = cache.cacheRetention !== "none";
			expect(markers(baseline.body).length > 0).toBe(cacheOn);
			if (cacheOn) expect(canonical((await send(false)).body)).not.toBe(canonical(baseline.body));
		});
	});
});
