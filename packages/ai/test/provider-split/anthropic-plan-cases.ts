/**
 * The input matrix of the Anthropic model-policy fixtures: every case is the facts one decision reads, taken from the
 * real extraction functions on the models, conversations and options the provider-split tests and the cache matrices
 * use, plus the edge cases (no tools, one message, more than four candidate marks, a 1-hour request that must
 * downgrade, every thinking level, a model that caches nothing). The Rust test reads the same facts from the fixture
 * lines under `crates/octocode-core-ai/fixtures/plans/anthropic/`.
 */
import { anthropicSdkTools } from "../../src/api/ai-sdk/anthropic-map.ts";
import { anthropicSdkMessages } from "../../src/api/ai-sdk/anthropic-messages.ts";
import { getAnthropicCompat } from "../../src/api/anthropic-messages/compat.ts";
import type {
	AnthropicCacheFacts,
	AnthropicRequestFacts,
	AnthropicThinkingFacts,
	OutputLimitFacts,
} from "../../src/api/anthropic-messages/plan-types.ts";
import {
	anthropicCacheFacts,
	anthropicRequestFacts,
	anthropicThinkingFacts,
	outputLimitFacts,
} from "../../src/api/anthropic-messages/policy-facts.ts";
import type { AnthropicOptions } from "../../src/api/anthropic-messages/types.ts";
import { getBuiltinModel, getBuiltinModels, getBuiltinProviders } from "../../src/providers/all.ts";
import type {
	Api,
	Message,
	Model,
	StreamOptions,
	ThinkingBudgets,
	ThinkingLevel,
	TranscriptContext,
} from "../../src/types.ts";
import { getCurrentTools, resolveTranscript } from "../../src/utils/transcript.ts";
import { nativeTo } from "../cache-matrix/wire.ts";
import { assistant, toolResult, transcript, update, user } from "../cache-matrix/transcripts.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

type AnthropicModel = Model<"anthropic-messages">;

export interface PlanCase<F> {
	name: string;
	facts: F;
	/** The inputs the facts came from, for the check that extraction and a plan function agree. */
	source: () => unknown;
}

const named = (provider: string, id: string): AnthropicModel =>
	getBuiltinModel(provider as never, id as never) as AnthropicModel;

/** The models the cache cases run on: long retention on and off, tool markers on and off, a non-Anthropic upstream. */
const CACHE_MODELS: [string, AnthropicModel][] = [
	["haiku-4-5", named("anthropic", "claude-haiku-4-5")],
	["opus-5-5", named("anthropic", "claude-opus-5-5")],
	["haiku-4-5 no 1h", { ...named("anthropic", "claude-haiku-4-5"), compat: { supportsLongCacheRetention: false } }],
	[
		"haiku-4-5 no tool markers",
		{ ...named("anthropic", "claude-haiku-4-5"), compat: { supportsCacheControlOnTools: false } },
	],
	["gateway non-anthropic upstream", named("vercel-ai-gateway", "alibaba/qwen-3-14b")],
];

const WORKSPACE_SPLIT = {
	instructionCacheBoundary: "docs",
	instructionWorkspaceBoundary: "project_context",
	instructionVolatileBoundary: "cwd",
	toolCacheBoundary: "search",
} satisfies StreamOptions;

interface Shape {
	label: string;
	build: (model: AnthropicModel) => TranscriptContext;
	options?: StreamOptions;
}

const turns = (model: AnthropicModel, count: number): Message[] => {
	const messages: Message[] = [];
	for (let i = 0; i < count; i++) {
		messages.push(user(`question ${i}`, 10 * i + 1));
		messages.push(assistant(model, 10 * i + 2, `answer ${i}`));
	}
	return messages;
};

const SHAPES: Shape[] = [
	{ label: "conversation", build: conversation },
	{ label: "conversation, three cached blocks", build: conversation, options: WORKSPACE_SPLIT },
	{ label: "no tools", build: (model) => transcript(nativeTo(model, [user("hi", 1)]), []) },
	{ label: "one message", build: (model) => transcript(nativeTo(model, [user("hi", 1)])) },
	{
		label: "one message, no boundaries",
		build: (model) => transcript(nativeTo(model, [user("hi", 1)])),
		options: {
			instructionCacheBoundary: undefined,
			instructionVolatileBoundary: undefined,
			toolCacheBoundary: undefined,
		},
	},
	{
		label: "ends on a user turn",
		build: (model) => transcript(nativeTo(model, [...turns(model, 3), user("last", 99)])),
	},
	{ label: "ends on an assistant turn", build: (model) => transcript(nativeTo(model, turns(model, 3))) },
	{
		label: "empty user text",
		build: (model) => transcript(nativeTo(model, [user("a", 1), assistant(model, 2, "b"), user("  ", 3)])),
	},
	{
		label: "image-only user turn",
		build: (model) => transcript(nativeTo(model, [user("a", 1), assistant(model, 2, "b"), user("see", 3, true)])),
	},
	{
		label: "long history with system updates",
		build: (model) =>
			transcript(
				nativeTo(model, [
					...turns(model, 6),
					update({ sections: { cwd: "<cwd>/other</cwd>" } }, 70),
					user("next", 71),
					assistant(model, 72, "done"),
					update({}, 73),
					user("again", 74),
				]),
			),
	},
	{
		label: "tool result tail with a trailing update",
		build: (model) =>
			transcript(
				nativeTo(model, [
					user("go", 1),
					assistant(model, 2, "", { name: "read", id: "c1", args: { path: "a" } }),
					toolResult("read", "c1", "body", 3),
					update({}, 4),
				]),
			),
	},
];

const RETENTIONS: [string, StreamOptions][] = [
	...CACHE_CASES.map((c): [string, StreamOptions] => [c.label, c.options]),
	["instructions long under short history", { cacheRetention: "short", instructionCacheRetention: "long" }],
	[
		"history none keeps instruction cache",
		{ cacheRetention: "none", instructionCacheRetention: "long", keepInstructionCache: true },
	],
];

/** The SDK input the adapter hands the cache step: the messages and tools before any marker. */
export function cacheInputs(model: AnthropicModel, context: TranscriptContext, options: AnthropicOptions) {
	const resolved = resolveTranscript(context, getAnthropicCompat(model).supportsMidConvoSystemMessages);
	const tools = anthropicSdkTools(getCurrentTools(resolved.messages), getAnthropicCompat(model).supportsStrictTools);
	const messages = anthropicSdkMessages(model, resolved, options, false);
	return { context: resolved, messages, tools };
}

const BROAD_SHAPES = ["conversation", "conversation, three cached blocks", "no tools"];

export function cacheCases(): PlanCase<AnthropicCacheFacts>[] {
	const cases: PlanCase<AnthropicCacheFacts>[] = [];
	for (const [modelLabel, model] of CACHE_MODELS)
		for (const shape of SHAPES)
			for (const [retentionLabel, retention] of RETENTIONS) {
				// Every shape on every retention for the first model; the others take the shapes that decide something else.
				if (model !== CACHE_MODELS[0][1] && !BROAD_SHAPES.includes(shape.label)) continue;
				const options: AnthropicOptions = { ...BOUNDARIES, ...shape.options, ...retention };
				const input = cacheInputs(model, shape.build(model), options);
				const { facts } = anthropicCacheFacts(model, input.context, options, input.messages, input.tools);
				cases.push({
					name: `${modelLabel} | ${shape.label} | ${retentionLabel}`,
					facts,
					source: () => ({ model, options, ...input }),
				});
			}
	return cases;
}

const LEVELS: (ThinkingLevel | undefined)[] = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"];

/** One builtin model per distinct thinking-relevant shape of the catalog, plus synthetic limits that force a budget cut. */
export function thinkingModels(withLimits: boolean): [string, AnthropicModel][] {
	const seen = new Set<string>();
	const models: [string, AnthropicModel][] = [];
	for (const provider of getBuiltinProviders())
		for (const model of getBuiltinModels(provider) as Model<Api>[]) {
			if (model.api !== "anthropic-messages") continue;
			const anthropic = model as AnthropicModel;
			const key = JSON.stringify([
				anthropic.reasoning,
				anthropic.thinkingLevelMap,
				anthropic.compat?.offThinkingType,
				anthropic.compat?.forceAdaptiveThinking,
				anthropic.compat?.supportsMidConvoEffort,
				anthropic.defaultEffort,
				getAnthropicCompat(anthropic).supportsTemperature,
				// Output limits only shape a budget model's plan; an adaptive model's does not read them.
				...(withLimits && anthropic.compat?.forceAdaptiveThinking !== true
					? [anthropic.maxTokens, anthropic.contextWindow]
					: []),
			]);
			if (seen.has(key)) continue;
			seen.add(key);
			models.push([`${provider}/${anthropic.id}`, anthropic]);
		}
	const haiku = named("anthropic", "claude-haiku-4-5");
	if (!withLimits) return [...models, ["synthetic not reasoning", { ...haiku, reasoning: false }]];
	models.push(
		["synthetic small window", { ...haiku, contextWindow: 20_000, maxTokens: 16_000 }],
		["synthetic tiny output", { ...haiku, contextWindow: 200_000, maxTokens: 2_000 }],
		["synthetic no window", { ...haiku, contextWindow: 0, maxTokens: 64_000 }],
		["synthetic not reasoning", { ...haiku, reasoning: false }],
	);
	return models;
}

const BUDGETS: [string, ThinkingBudgets | undefined][] = [
	["default budgets", undefined],
	["custom budgets", { low: 4000, high: 30_000 }],
];
const BASES: (number | undefined)[] = [undefined, 1000, 20_000, 128_000];

export function thinkingCases(): PlanCase<AnthropicThinkingFacts>[] {
	const cases: PlanCase<AnthropicThinkingFacts>[] = [];
	for (const [label, model] of thinkingModels(true)) {
		const small = model.contextWindow > 0 && model.contextWindow <= 20_000;
		const context = transcript(nativeTo(model, [user(small ? "x".repeat(40_000) : "hello", 1)]));
		for (const level of LEVELS)
			for (const [budgetLabel, budgets] of BUDGETS)
				for (const base of BASES) {
					// Budgets and output limits only matter to a request with a level; the others take the shared set once.
					if (!level && (budgets || base !== undefined)) continue;
					if (level && model.compat?.forceAdaptiveThinking === true && (budgets || base !== undefined)) continue;
					// The full budget grid runs on Anthropic's own models and the synthetic limits; other hosts take one pair.
					const grid = label.startsWith("anthropic/") || label.startsWith("synthetic");
					if (level && !grid && (budgets || (base !== undefined && base !== 20_000))) continue;
					const options = { reasoning: level, thinkingBudgets: budgets };
					cases.push({
						name: `${label} | ${level ?? "no reasoning"} | ${budgetLabel} | base ${base ?? "none"}`,
						facts: anthropicThinkingFacts(model, context, options, base),
						source: () => ({ model, context, options, base }),
					});
				}
	}
	return cases;
}

export function requestCases(): PlanCase<AnthropicRequestFacts>[] {
	const cases: PlanCase<AnthropicRequestFacts>[] = [];
	for (const [label, model] of thinkingModels(false)) {
		for (const thinkingEnabled of [undefined, true, false])
			for (const effort of [undefined, "low", "xhigh", "max"] as const)
				for (const thinkingBudgetTokens of [undefined, 0, 4096])
					for (const temperature of [undefined, 0.5]) {
						// The full grid runs on Anthropic's own models; other hosts take the corners.
						if (
							!label.startsWith("anthropic/") &&
							(effort === "low" || effort === "xhigh" || thinkingBudgetTokens === 0)
						)
							continue;
						const options: AnthropicOptions = {
							thinkingEnabled,
							effort,
							thinkingBudgetTokens,
							temperature,
							...(thinkingEnabled && effort === "low" ? { thinkingDisplay: "omitted" as const } : {}),
						};
						cases.push({
							name: `${label} | thinking ${thinkingEnabled} | effort ${effort} | budget ${thinkingBudgetTokens} | temperature ${temperature}`,
							facts: anthropicRequestFacts(model, options),
							source: () => ({ model, options }),
						});
					}
	}
	// The version header can come from the model, the options or both, in any letter case, and can be empty.
	const base = named("anthropic", "claude-haiku-4-5");
	const headers: [string, AnthropicModel, AnthropicOptions["headers"]][] = [
		["model header new version", { ...base, headers: { "anthropic-version": "2026-10-21" } }, undefined],
		[
			"model header old, options header new",
			{ ...base, headers: { "anthropic-version": "2023-06-01" } },
			{ "Anthropic-Version": "2026-11-01" },
		],
		["options header empty", base, { "ANTHROPIC-VERSION": "" }],
		[
			"options header removed",
			{ ...base, headers: { "anthropic-version": "2026-10-21" } },
			{ "anthropic-version": null },
		],
		["unrelated headers", { ...base, headers: { "x-test": "1" } }, { "x-other": "2" }],
	];
	for (const [label, model, optionHeaders] of headers) {
		const options: AnthropicOptions = { temperature: 0.7, headers: optionHeaders };
		cases.push({
			name: `version header | ${label}`,
			facts: anthropicRequestFacts(model, options),
			source: () => ({ model, options }),
		});
	}
	return cases;
}

const OUTPUT_APIS: Api[] = [
	"anthropic-messages",
	"bedrock-converse-stream",
	"openai-responses",
	"azure-openai-responses",
	"openresponses",
	"openai-completions",
	"google-generative-ai",
];

export function outputLimitCases(): PlanCase<OutputLimitFacts>[] {
	const cases: PlanCase<OutputLimitFacts>[] = [];
	const ids = [
		["plain", "claude-haiku-4-5", "https://api.anthropic.com"],
		["kimi on bedrock", "moonshotai.kimi-k3.1", "https://bedrock-runtime.us-east-1.amazonaws.com"],
		["kimi elsewhere", "moonshotai.kimi-k3.1", "https://example.com"],
	] as const;
	for (const api of OUTPUT_APIS)
		for (const [label, id, baseUrl] of ids)
			for (const maxTokens of [4096, 200_000])
				for (const requested of [undefined, 0, 8, 1000, 150_000]) {
					const model = { api, id, baseUrl, maxTokens };
					cases.push({
						name: `${api} | ${label} | max ${maxTokens} | requested ${requested}`,
						facts: outputLimitFacts(model, requested),
						source: () => ({ model, requested }),
					});
				}
	return cases;
}

export const ALL_KINDS = {
	"anthropic-cache": cacheCases,
	"anthropic-thinking": thinkingCases,
	"anthropic-request": requestCases,
	"output-limit": outputLimitCases,
} as const;
