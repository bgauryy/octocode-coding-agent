/**
 * The models the OpenAI plan fixtures run on: one built-in model per distinct set of decision facts (so every shape the
 * catalog has appears once, whichever provider it comes from), plus synthetic models for what the catalog has no entry
 * for: every Chat Completions thinking format, the compat flags that change a decision, ChatGPT sign-in, Azure's cache
 * modes and Bedrock-hosted effort tables.
 */
import { completionsRequestFacts } from "../../src/api/ai-sdk/completions-facts.ts";
import { responsesRequestFacts } from "../../src/api/ai-sdk/responses-facts.ts";
import type { Api, Model } from "../../src/types.ts";
import { pinnedCatalog } from "./pinned-catalog.ts";

export type ResponsesModel = Model<"openai-responses" | "azure-openai-responses">;
export type CompletionsModel = Model<"openai-completions">;
export type Labeled<M> = [string, M];

const APIS: Api[] = ["openai-responses", "azure-openai-responses", "openai-completions"];
const NAMED: [string, string][] = [
	["openai", "gpt-5"],
	["openai", "gpt-6-luna"],
	["openrouter", "google/gemini-3.8-flash"],
	["openrouter", "anthropic/claude-fable-5.1:batch"],
	["openrouter", "openai/gpt-5"],
];
const WIRE = { systemPresent: true, systemText: "", historyTurns: 2, toolNames: ["a"] };

function dedupe<M extends Model<Api>>(models: M[], key: (model: M) => unknown): Labeled<M>[] {
	const seen = new Set<string>();
	const out: Labeled<M>[] = [];
	for (const model of models) {
		const id = JSON.stringify(key(model));
		if (seen.has(id)) continue;
		seen.add(id);
		out.push([`${model.provider}/${model.id}`, model]);
	}
	return out;
}

/** One live-catalog model per distinct set of decision facts, plus the named base models: what the snapshot holds. */
function representatives(all: Model<Api>[]): Model<Api>[] {
	const picked = new Map<string, Model<Api>>();
	for (const api of APIS) {
		const live = all.filter((model) => model.api === api);
		const reps =
			api === "openai-completions"
				? dedupe(live as CompletionsModel[], completionsKey)
				: dedupe(live as ResponsesModel[], responsesKey);
		for (const [label, model] of reps) picked.set(label, model);
	}
	for (const [provider, id] of NAMED) {
		const named = all.find((model) => model.provider === provider && model.id === id);
		if (named) picked.set(`${provider}/${id}`, named);
	}
	return [...picked.values()];
}

const catalog = pinnedCatalog("openai-plan-catalog.json", representatives);
const pinnedModel = catalog.model;
const builtin = <M extends Model<Api>>(api: Api): M[] => catalog.models().filter((model) => model.api === api) as M[];

const responsesKey = (model: ResponsesModel) => {
	const { facts } = responsesRequestFacts(model, { apiKey: "sk-test" });
	return {
		levels: facts.levels,
		model: facts.model,
		sampling: facts.sampling,
		api: model.api,
		provider: model.provider,
	};
};

const completionsKey = (model: CompletionsModel) => {
	const { facts } = completionsRequestFacts(model, { apiKey: "k" }, undefined, WIRE);
	// Output limits and the cache key candidate differ per model without changing a decision.
	return {
		...facts,
		split: undefined,
		sampling: undefined,
		wire: undefined,
		cache: { ...facts.cache, promptCacheKey: undefined },
		reasoning: facts.reasoning && { ...facts.reasoning, model: { ...facts.reasoning.model, maxTokens: undefined } },
	};
};

export function builtinResponsesModels(): Labeled<ResponsesModel>[] {
	return dedupe(
		[...builtin<ResponsesModel>("openai-responses"), ...builtin<ResponsesModel>("azure-openai-responses")],
		responsesKey,
	);
}

export function builtinCompletionsModels(): Labeled<CompletionsModel>[] {
	return dedupe(builtin<CompletionsModel>("openai-completions"), completionsKey);
}

const gpt5 = (): ResponsesModel => pinnedModel("openai", "gpt-5") as ResponsesModel;
const luna = (): ResponsesModel => pinnedModel("openai", "gpt-6-luna") as ResponsesModel;
const azure = (): ResponsesModel => builtin<ResponsesModel>("azure-openai-responses").find((m) => m.reasoning)!;

type Patch<M> = [string, Partial<M> | ((model: M) => M)];
function patched<M extends Model<Api>>(base: () => M, prefix: string, patches: Patch<M>[]): Labeled<M>[] {
	return patches.map(([label, patch]) => [
		`synthetic ${prefix} ${label}`,
		typeof patch === "function" ? patch(base()) : { ...base(), ...patch },
	]);
}
const compat = <M extends Model<Api>>(model: M, extra: object, at: Partial<M> = {}): M => ({
	...model,
	...at,
	compat: { ...model.compat, ...extra },
});

export function syntheticResponsesModels(): Labeled<ResponsesModel>[] {
	return [
		...patched(gpt5, "gpt-5", [
			["not reasoning", { reasoning: false }],
			["mid-conversation effort", (m) => compat(m, { supportsMidConvoEffort: true })],
			[
				"no temperature, no max output",
				(m) => compat(m, { supportsTemperature: false, supportsMaxOutputTokens: false }),
			],
			["strict mode, no developer role", (m) => compat(m, { supportsStrictMode: true, supportsDeveloperRole: false })],
			["long retention", (m) => compat(m, { supportsLongCacheRetention: true })],
			["no long retention", (m) => compat(m, { supportsLongCacheRetention: false })],
			["off unsupported", { thinkingLevelMap: { off: null } }],
			["off named", { thinkingLevelMap: { off: "none" } }],
			["level values", { thinkingLevelMap: { minimal: null, low: "lo", medium: "lo", high: "hi", xhigh: "xh" } }],
			["every level null", { thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } }],
			["sampling defaults", { samplingParams: { temperature: 0.3, top_p: 0.9 } }],
			[
				"sampling by level",
				{
					samplingParams: { temperature: 0.3 },
					samplingParamsByThinkingLevel: { off: { top_p: 0.5 }, high: { temperature: 1, seed: 7 } },
				},
			],
			["sampling by level only", { samplingParamsByThinkingLevel: { medium: { top_p: 0.2 } } }],
			["empty sampling", { samplingParams: {} }],
			["mantle kimi", { id: "moonshotai.kimi-k3.1", baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1" }],
			["mantle glm", { id: "zai.glm-5.3", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1" }],
			["custom host, openai key", { baseUrl: "https://gateway.example.com/v1", provider: "custom" }],
			["copilot provider", { provider: "github-copilot" as never }],
			["xai provider", { provider: "xai" as never }],
		]),
		...patched(luna, "gpt-6-luna", [
			["explicit mode", {}],
			["explicit mode, no long", (m) => compat(m, { supportsLongCacheRetention: false })],
			["explicit mode, mid-conversation effort", (m) => compat(m, { supportsMidConvoEffort: true })],
			["explicit mode, custom host", { baseUrl: "https://gateway.example.com/v1", provider: "custom" }],
			[
				"explicit mode, custom host, long",
				(m) =>
					compat(
						m,
						{ supportsLongCacheRetention: true },
						{ baseUrl: "https://gateway.example.com/v1", provider: "custom" },
					),
			],
		]),
		...patched(azure, "azure", [
			["default", {}],
			["explicit mode", (m) => compat(m, { supportsExplicitPromptCacheMode: true })],
			[
				"explicit mode, no long",
				(m) => compat(m, { supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: false }),
			],
			["instruction breakpoints", (m) => compat(m, { supportsInstructionBreakpoints: true })],
			[
				"instruction breakpoints, long",
				(m) => compat(m, { supportsInstructionBreakpoints: true, supportsLongCacheRetention: true }),
			],
			["24h retention", (m) => compat(m, { supportsLongCacheRetention: true })],
			["mid-conversation effort", (m) => compat(m, { supportsMidConvoEffort: true })],
		]),
	];
}

const base = (): CompletionsModel => pinnedModel("openrouter", "google/gemini-3.8-flash") as CompletionsModel;
const claude = (): CompletionsModel =>
	pinnedModel("openrouter", "anthropic/claude-fable-5.1:batch") as CompletionsModel;
const openaiHost = (): CompletionsModel => ({
	...base(),
	provider: "custom",
	baseUrl: "https://api.openai.com/v1",
	id: "gpt-5",
	reasoning: true,
});

/** Every thinking format on its own model, with the reasoning compat each one reads. */
export const THINKING_FORMATS = [
	"openai",
	"openrouter",
	"deepseek",
	"together",
	"baseten",
	"zai",
	"qwen",
	"chat-template",
	"qwen-chat-template",
	"string-thinking",
	"ant-ling",
] as const;

const TEMPLATE = {
	flag: { $var: "thinking.enabled" },
	budget: { $var: "thinking.budget" },
	level: { $var: "thinking.effort" },
	onlyOn: { $var: "thinking.effort", omitWhenOff: true },
	fixed: true,
	name: "x",
	count: 3,
};

export function syntheticCompletionsModels(): Labeled<CompletionsModel>[] {
	const formats: Labeled<CompletionsModel>[] = [];
	for (const format of THINKING_FORMATS)
		for (const [label, extra, at] of [
			["effort supported", { supportsReasoningEffort: true }, { thinkingLevelMap: undefined }],
			["effort unsupported", { supportsReasoningEffort: false }, { thinkingLevelMap: undefined }],
			["off unsupported", { supportsReasoningEffort: true }, { thinkingLevelMap: { off: null } }],
			["off named", { supportsReasoningEffort: true }, { thinkingLevelMap: { off: "minimal" } }],
			[
				"level values",
				{ supportsReasoningEffort: true },
				{ thinkingLevelMap: { minimal: null, low: "lo", medium: "mid", high: null, xhigh: "xh" } },
			],
			["not reasoning", { supportsReasoningEffort: true }, { reasoning: false }],
			[
				"budget field",
				{ supportsReasoningEffort: true, thinkingTokenBudgetField: "thinking_budget" },
				{ thinkingLevelMap: undefined },
			],
			[
				"small output",
				{ supportsReasoningEffort: true, thinkingTokenBudgetField: "thinking_token_budget" },
				{ maxTokens: 2000, thinkingLevelMap: undefined },
			],
			[
				"template",
				{ supportsReasoningEffort: true, chatTemplateKwargs: TEMPLATE, chatTemplateArgs: TEMPLATE },
				{ thinkingLevelMap: undefined },
			],
		] as [string, object, Partial<CompletionsModel>][])
			formats.push([
				`synthetic ${format} ${label}`,
				compat(base(), { thinkingFormat: format, ...extra }, { reasoning: true, ...at }),
			]);
	const gpt = (label: string, extra: object, at: Partial<CompletionsModel> = {}): Labeled<CompletionsModel> => [
		`synthetic openai host ${label}`,
		compat(openaiHost(), extra, at),
	];
	return [
		...formats,
		[
			"synthetic no-levels model",
			compat(
				base(),
				{ thinkingFormat: "openai", supportsReasoningEffort: false },
				{ reasoning: true, thinkingLevelMap: { off: null, minimal: null } },
			),
		],
		[
			"synthetic host off effort",
			compat(
				pinnedModel("openrouter", "openai/gpt-5") as CompletionsModel,
				{ thinkingFormat: "openai" },
				{ thinkingLevelMap: undefined },
			),
		],
		[
			"synthetic bedrock kimi",
			compat(
				base(),
				{ thinkingFormat: "openai" },
				{
					id: "moonshotai.kimi-k3.1",
					reasoning: true,
					baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
				},
			),
		],
		[
			"synthetic bedrock glm",
			compat(
				base(),
				{ thinkingFormat: "openai" },
				{ id: "zai.glm-5.3", reasoning: true, baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1" },
			),
		],
		[
			"synthetic sampling by level",
			compat(
				base(),
				{},
				{
					reasoning: true,
					samplingParams: { temperature: 0.2 },
					samplingParamsByThinkingLevel: { off: { top_p: 0.4 }, high: { temperature: 0.9 } },
				},
			),
		],
		[
			"synthetic sampling by level, no reasoning format",
			compat(
				base(),
				{ thinkingFormat: "ant-ling" },
				{ reasoning: true, samplingParamsByThinkingLevel: { low: { top_p: 0.4 } } },
			),
		],
		["synthetic claude markers", claude()],
		["synthetic claude markers, no long", compat(claude(), { supportsLongCacheRetention: false })],
		[
			"synthetic markers, long, custom key",
			compat(claude(), { supportsLongCacheRetention: true, supportsPromptCacheKey: true }),
		],
		["synthetic markers, key refused", compat(claude(), { supportsPromptCacheKey: false })],
		gpt("default", {}),
		gpt("long retention", { supportsLongCacheRetention: true }),
		gpt("no long retention", { supportsLongCacheRetention: false }),
		gpt("explicit mode, long", { supportsExplicitPromptCacheMode: true, supportsLongCacheRetention: true }),
		gpt("key refused", { supportsPromptCacheKey: false }),
		gpt("key accepted, no store", { supportsPromptCacheKey: true, supportsStore: false }),
		gpt("no stream usage", { supportsUsageInStreaming: false }),
		gpt("max_tokens, priority, tool stream", { maxTokensField: "max_tokens", vllmPriority: 3, zaiToolStream: true }),
		gpt("max_completion_tokens", { maxTokensField: "max_completion_tokens" }),
		["synthetic no prompt cache", { ...openaiHost(), promptCache: false }],
		["synthetic local runner", { ...base(), provider: "ollama", baseUrl: "http://localhost:11434/v1" }],
		[
			"synthetic bedrock openai",
			{
				...openaiHost(),
				provider: "amazon-bedrock",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
				id: "openai.gpt-oss-120b",
			},
		],
	];
}
