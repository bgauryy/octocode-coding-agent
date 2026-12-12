/**
 * The input matrix of the OpenAI Responses plan fixtures: every case is the facts one decision reads, taken from the
 * real extraction functions on the models, conversations and options the provider-split tests and the cache matrices
 * use, plus the edge cases (ChatGPT sign-in, key-only caching, 12h and 24h retention, a model that caches nothing,
 * every thinking level, sampling tables). The Rust test reads the same facts from the fixture lines under
 * `crates/octocode-core-ai/fixtures/plans/openai/`.
 */
import { responsesLimitsFacts, responsesRequestFacts } from "../../src/api/ai-sdk/responses-facts.ts";
import { getCompat } from "../../src/api/openai-responses/compat.ts";
import type { OpenAIResponsesOptions } from "../../src/api/openai-responses/types.ts";
import type { ResponsesLimitsFacts, ResponsesRequestFacts } from "../../src/api/openai-plan-types.ts";
import type { InstructionBlocks } from "../../src/utils/instruction-split.ts";
import { resolveTranscript } from "../../src/utils/transcript.ts";
import { BOUNDARIES } from "./fixtures.ts";
import { builtinResponsesModels, syntheticResponsesModels, type ResponsesModel } from "./openai-plan-models.ts";
import { LEVELS, LONG_KEY, RETENTIONS, SHAPES, type PlanCase } from "./openai-plan-shared.ts";

export interface ResponsesSource {
	model: ResponsesModel;
	options: OpenAIResponsesOptions;
	context: ReturnType<typeof resolveTranscript> | undefined;
	split: InstructionBlocks | undefined;
}

const COMMON = { apiKey: "sk-test", sessionId: "plan-session" } as const;

function make(
	label: string,
	model: ResponsesModel,
	options: OpenAIResponsesOptions,
	context: Parameters<typeof resolveTranscript>[0] | undefined,
): PlanCase<ResponsesRequestFacts, ResponsesSource> {
	const normalized = context && resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
	const { facts, split } = responsesRequestFacts(model, options, normalized);
	return { name: label, facts, source: () => ({ model, options, context: normalized, split }) };
}

const allModels = () => [...builtinResponsesModels(), ...syntheticResponsesModels()];

export function responsesRequestCases(): PlanCase<ResponsesRequestFacts, ResponsesSource>[] {
	const cases: PlanCase<ResponsesRequestFacts, ResponsesSource>[] = [];
	const [first, ...otherShapes] = SHAPES;
	for (const [modelLabel, model] of allModels()) {
		// Every retention on the leading shape; the other shapes on the two retentions that decide the blocks.
		for (const [retentionLabel, retention] of RETENTIONS)
			cases.push(
				make(
					`${modelLabel} | ${first.label} | ${retentionLabel}`,
					model,
					{ ...COMMON, ...first.options, ...retention },
					first.build(model),
				),
			);
		// The workspace block carries no breakpoint: the plan keeps the shared blocks apart from it.
		const [, workspaceShape] = SHAPES;
		cases.push(
			make(
				`${modelLabel} | ${workspaceShape.label} | instructions long under short history`,
				model,
				{ ...COMMON, ...workspaceShape.options, cacheRetention: "short", instructionCacheRetention: "long" },
				workspaceShape.build(model),
			),
		);
		for (const shape of otherShapes)
			for (const [retentionLabel, retention] of RETENTIONS.slice(2, 3))
				cases.push(
					make(
						`${modelLabel} | ${shape.label} | ${retentionLabel}`,
						model,
						{ ...COMMON, ...shape.options, ...retention },
						shape.build(model),
					),
				);
		for (const effort of LEVELS)
			for (const summary of effort === "high" ? ([undefined, "concise"] as const) : ([undefined] as const)) {
				if (!effort && !summary && modelLabel.includes("synthetic")) continue;
				cases.push(
					make(
						`${modelLabel} | effort ${effort} | summary ${summary}`,
						model,
						{ ...COMMON, ...BOUNDARIES, reasoningEffort: effort, reasoningSummary: summary },
						first.build(model),
					),
				);
			}
	}
	// Sign in with ChatGPT, keys, tiers and request fields on the models that decide differently.
	const picks = allModels().filter(
		([label]) =>
			label === "openai/gpt-5" ||
			label.startsWith("openai/gpt-6-luna") ||
			label.includes("synthetic gpt-5 mid-conversation") ||
			label.includes("synthetic gpt-6-luna explicit mode, mid") ||
			label.includes("synthetic azure explicit mode,") ||
			label.includes("synthetic azure instruction breakpoints") ||
			label.includes("synthetic gpt-5 sampling by level"),
	);
	const extras: [string, OpenAIResponsesOptions][] = [
		["chatgpt sign-in token", { apiKey: "chatgpt-access-token", temperature: 0.4, reasoningEffort: "high" }],
		["chatgpt sign-in token, long", { apiKey: "chatgpt-access-token", cacheRetention: "long" }],
		["api key with temperature", { temperature: 0.4, reasoningEffort: "low" }],
		["explicit prompt cache key", { promptCacheKey: "shared-key", cacheRetention: "long" }],
		["environment prompt cache key", { env: { OCTOCODE_PROMPT_CACHE_KEY: "from-env" } }],
		["no session id", { sessionId: undefined }],
		["key longer than 64 code points", { promptCacheKey: LONG_KEY }],
		["caching off, key", { cacheRetention: "none", promptCacheKey: "shared-key" }],
		["service tier null", { serviceTier: null }],
		["service tier flex", { serviceTier: "flex", reasoningSummary: "detailed" }],
		["request sampling", { samplingParams: { temperature: 0.1, top_p: 0.5 }, reasoningEffort: "high" }],
		["request sampling over model", { samplingParams: { top_p: 0.5 }, reasoningEffort: "medium" }],
		["summary only", { reasoningSummary: "auto" }],
		["empty request sampling", { samplingParams: {} }],
	];
	for (const [modelLabel, model] of picks)
		for (const [label, options] of extras)
			cases.push(make(`${modelLabel} | ${label}`, model, { ...COMMON, ...BOUNDARIES, ...options }, first.build(model)));
	return cases;
}

export function responsesLimitsCases(): PlanCase<ResponsesLimitsFacts, { model: ResponsesModel; options: object }>[] {
	const cases: PlanCase<ResponsesLimitsFacts, { model: ResponsesModel; options: object }>[] = [];
	for (const [label, model] of allModels())
		for (const maxTokens of [undefined, 0, 8, 100_000])
			for (const temperature of [undefined, 0, 0.7]) {
				const options = { maxTokens, temperature };
				cases.push({
					name: `${label} | max ${maxTokens} | temperature ${temperature}`,
					facts: responsesLimitsFacts(model, options),
					source: () => ({ model, options }),
				});
			}
	return cases;
}
