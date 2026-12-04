/**
 * The input matrix of the OpenAI Chat Completions plan fixtures (marks, reasoning, request): every case is the facts one
 * decision reads, taken from the real extraction functions on the built-in models, a synthetic model for every
 * thinking format (the catalog has models for only some), the compat variants that change a decision and the
 * conversation shapes of the provider-split tests. The Rust test reads the same facts from the fixture lines under
 * `crates/octocode-core-ai/fixtures/plans/openai/`.
 */
import {
	completionsMarksFacts,
	completionsReasoningFacts,
	completionsRequestFacts,
} from "../../src/api/ai-sdk/completions-facts.ts";
import type {
	CompletionsMarksFacts,
	CompletionsReasoningFacts,
	CompletionsRequestFacts,
} from "../../src/api/openai-plan-types.ts";
import type { CompletionsWireFacts } from "../../src/api/openai-completions/cache-plan.ts";
import { getCompat } from "../../src/api/openai-completions/compat.ts";
import type { OpenAICompatCacheControl, OpenAICompletionsOptions } from "../../src/api/openai-completions/types.ts";
import type { ThinkingBudgets } from "../../src/types.ts";
import {
	instructionBlockTexts,
	splitSystemMessageIntoBlocks,
	type InstructionBlocks,
} from "../../src/utils/instruction-split.ts";
import { countHistoryTurns } from "../../src/utils/cache-profiles.ts";
import { getInitialSystemMessage, resolveTranscript } from "../../src/utils/transcript.ts";
import {
	THINKING_FORMATS,
	builtinCompletionsModels,
	syntheticCompletionsModels,
	type CompletionsModel,
	type Labeled,
} from "./openai-plan-models.ts";
import { LEVELS, LONG_KEY, RETENTIONS, SHAPES, WORKSPACE_SPLIT, type PlanCase } from "./openai-plan-shared.ts";
import { BOUNDARIES } from "./fixtures.ts";

const allModels = (): Labeled<CompletionsModel>[] => [...builtinCompletionsModels(), ...syntheticCompletionsModels()];
const isFormatModel = (label: string) =>
	THINKING_FORMATS.some((format) => label.startsWith(`synthetic ${format} `)) || label.includes("bedrock");

// ---- marks ----

export interface MarksSource {
	wire: CompletionsWireFacts;
	controls: { history?: OpenAICompatCacheControl; instructions?: OpenAICompatCacheControl };
	split: InstructionBlocks | undefined;
	boundary: string | undefined;
}

const SPLITS: [string, InstructionBlocks | undefined][] = [
	["no split", undefined],
	["one cached block", { cached: ["base"], volatile: "tail" }],
	["two cached blocks", { cached: ["base\n\n", "session\n\n"], volatile: "tail" }],
	["two cached blocks, no volatile", { cached: ["base\n\n", "session"] }],
	["three cached blocks with workspace", { cached: ["a\n\n", "b\n\n", "c\n\n"], volatile: "v", workspace: true }],
	["two cached blocks with workspace", { cached: ["a\n\n", "b\n\n"], volatile: "v", workspace: true }],
	["one cached block with workspace", { cached: ["a\n\n"], volatile: "v", workspace: true }],
];
const CONTROLS: [string, MarksSource["controls"]][] = [
	["both 5m", { history: { type: "ephemeral" }, instructions: { type: "ephemeral" } }],
	["both 1h", { history: { type: "ephemeral", ttl: "1h" }, instructions: { type: "ephemeral", ttl: "1h" } }],
	[
		"short instructions, long history",
		{ history: { type: "ephemeral", ttl: "1h" }, instructions: { type: "ephemeral" } },
	],
	["history only", { history: { type: "ephemeral" } }],
	["instructions only", { instructions: { type: "ephemeral", ttl: "1h" } }],
	["none", {}],
];
const TOOLS: string[][] = [[], ["a"], ["a", "b", "c"], ["a", "b", "c", "d", "e"]];

export function completionsMarksCases(): PlanCase<CompletionsMarksFacts, MarksSource>[] {
	const cases: PlanCase<CompletionsMarksFacts, MarksSource>[] = [];
	const add = (
		splitLabel: string,
		split: InstructionBlocks | undefined,
		mismatch: boolean,
		systemPresent: boolean,
		historyTurns: number,
		toolNames: string[],
		controlLabel: string,
		controls: MarksSource["controls"],
		boundary: string | undefined,
	) => {
		const joined = split ? instructionBlockTexts(split).join("") : "plain prompt";
		const wire: CompletionsWireFacts = {
			systemPresent,
			...(systemPresent ? { systemText: mismatch ? `${joined} (changed)` : joined } : {}),
			historyTurns,
			toolNames,
		};
		cases.push({
			name: `${splitLabel}${mismatch ? " (wire differs)" : ""} | system ${systemPresent} | turns ${historyTurns} | tools ${toolNames.length} | ${controlLabel} | boundary ${boundary}`,
			facts: completionsMarksFacts(wire, controls, split, boundary),
			source: () => ({ wire, controls, split, boundary }),
		});
	};
	for (const [splitLabel, split] of SPLITS)
		for (const systemPresent of split ? [true] : [true, false])
			for (const historyTurns of [0, 1, 3])
				for (const toolNames of TOOLS)
					for (const [controlLabel, controls] of CONTROLS)
						for (const boundary of [undefined, "b", "d"])
							add(splitLabel, split, false, systemPresent, historyTurns, toolNames, controlLabel, controls, boundary);
	for (const [splitLabel, split] of SPLITS.slice(1))
		for (const toolNames of TOOLS.slice(1, 3))
			for (const [controlLabel, controls] of CONTROLS.slice(0, 2))
				add(splitLabel, split, true, true, 2, toolNames, controlLabel, controls, undefined);
	return cases;
}

// ---- reasoning ----

export interface ReasoningSource {
	model: CompletionsModel;
	options: OpenAICompletionsOptions;
}

const BUDGETS: [string, ThinkingBudgets | undefined][] = [
	["default budgets", undefined],
	["custom budgets", { minimal: 500, low: 4000, high: 30_000 }],
];

export function completionsReasoningCases(): PlanCase<CompletionsReasoningFacts, ReasoningSource>[] {
	const cases: PlanCase<CompletionsReasoningFacts, ReasoningSource>[] = [];
	// One model per distinct reasoning shape: the catalog repeats a shape across hundreds of models.
	const seen = new Set<string>();
	for (const [label, model] of allModels()) {
		const { model: facts, ...rest } = completionsReasoningFacts(model, { apiKey: "k", reasoningEffort: "high" });
		const key = JSON.stringify({ ...rest, model: { ...facts, maxTokens: undefined } });
		if (seen.has(key) && !label.startsWith("synthetic")) continue;
		seen.add(key);
		const budgeted = !!getCompat(model).thinkingTokenBudgetField;
		for (const effort of LEVELS)
			for (const maxTokens of budgeted ? [undefined, 1500, 100_000] : [undefined, 1500])
				for (const [budgetLabel, thinkingBudgets] of BUDGETS) {
					if (thinkingBudgets && (!effort || !budgeted || maxTokens === 100_000)) continue;
					const options: OpenAICompletionsOptions = {
						apiKey: "k",
						reasoningEffort: effort,
						maxTokens,
						thinkingBudgets,
					};
					cases.push({
						name: `${label} | effort ${effort} | max ${maxTokens} | ${budgetLabel}`,
						facts: completionsReasoningFacts(model, options),
						source: () => ({ model, options }),
					});
				}
	}
	return cases;
}

// ---- request ----

export interface RequestSource {
	model: CompletionsModel;
	options: OpenAICompletionsOptions;
	context: ReturnType<typeof resolveTranscript> | undefined;
	wire: CompletionsWireFacts;
}

const TOOL_NAMES = ["read", "search", "lookup"];

/** The wire counts of the conversation shape: its leading prompt as the SDK would write it, joined from the split blocks. */
function wireOf(
	context: RequestSource["context"],
	options: OpenAICompletionsOptions,
	tools: string[],
	changed: boolean,
): CompletionsWireFacts {
	const initial = context && getInitialSystemMessage(context.messages);
	const split =
		initial &&
		splitSystemMessageIntoBlocks(
			initial,
			options.instructionCacheBoundary,
			options.instructionVolatileBoundary,
			options.instructionWorkspaceBoundary,
		);
	const text = split ? instructionBlockTexts(split).join("") : "Base prompt";
	return {
		systemPresent: initial !== undefined,
		...(initial ? { systemText: changed ? `${text}!` : text } : {}),
		historyTurns: context ? countHistoryTurns(context.messages.slice(1)) : 0,
		toolNames: tools,
	};
}

function requestCase(
	label: string,
	model: CompletionsModel,
	options: OpenAICompletionsOptions,
	context: Parameters<typeof resolveTranscript>[0] | undefined,
	changed = false,
	tools = TOOL_NAMES,
): PlanCase<CompletionsRequestFacts, RequestSource> {
	const normalized = context && resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
	const wire = wireOf(normalized, options, tools, changed);
	return {
		name: label,
		facts: completionsRequestFacts(model, options, normalized, wire).facts,
		source: () => ({ model, options, context: normalized, wire }),
	};
}

const COMMON = { apiKey: "test-key", sessionId: "plan-session" } as const;

export function completionsRequestCases(): PlanCase<CompletionsRequestFacts, RequestSource>[] {
	const cases: PlanCase<CompletionsRequestFacts, RequestSource>[] = [];
	for (const [label, model] of allModels()) {
		const grid = !isFormatModel(label);
		const catalog = !label.startsWith("synthetic");
		// The catalog repeats shapes across hundreds of models: it takes the leading shape and the four base retentions.
		for (const [shapeIndex, shape] of (grid && !catalog ? SHAPES : SHAPES.slice(0, 1)).entries())
			// Every retention on the leading shape; the other shapes on the default one.
			for (const [retentionIndex, [retentionLabel, retention]] of (grid
				? RETENTIONS.slice(0, catalog ? 4 : shapeIndex === 0 ? undefined : 3)
				: RETENTIONS.slice(2, 3)
			).entries())
				for (const effort of grid
					? retentionIndex < 2 && shapeIndex === 0
						? ([undefined, "high"] as const)
						: ([undefined] as const)
					: LEVELS) {
					const options: OpenAICompletionsOptions = {
						...COMMON,
						...shape.options,
						...retention,
						reasoningEffort: effort,
					};
					cases.push(
						requestCase(
							`${label} | ${shape.label} | ${retentionLabel} | effort ${effort}`,
							model,
							options,
							shape.build(model),
						),
					);
				}
	}
	const picks = allModels().filter(
		([label]) =>
			label.startsWith("synthetic openai host") ||
			label.includes("claude markers") ||
			label === "openrouter/google/gemini-3.8-flash" ||
			label.includes("sampling by level"),
	);
	const extras: [string, OpenAICompletionsOptions, boolean?, string[]?][] = [
		["wire prompt differs from the blocks", { ...WORKSPACE_SPLIT, cacheRetention: "long" }, true],
		["no tools", { ...BOUNDARIES, cacheRetention: "long" }, false, []],
		["one tool", { ...BOUNDARIES }, false, ["read"]],
		["tool boundary missing", { ...BOUNDARIES, toolCacheBoundary: "nope" }],
		["tool boundary is the first tool", { ...BOUNDARIES, toolCacheBoundary: "read" }],
		["explicit prompt cache key", { promptCacheKey: "shared-key", cacheRetention: "long" }],
		["environment prompt cache key", { env: { OCTOCODE_PROMPT_CACHE_KEY: "from-env" }, cacheRetention: "long" }],
		["key longer than 64 code points", { promptCacheKey: LONG_KEY, cacheRetention: "long" }],
		["no session id", { sessionId: undefined, cacheRetention: "long" }],
		["request sampling", { samplingParams: { temperature: 0.1, top_p: 0.5 }, reasoningEffort: "high" }],
		["max tokens", { maxTokens: 4096, reasoningEffort: "medium" }],
	];
	for (const [label, model] of picks)
		for (const [extraLabel, extra, changed, tools] of extras) {
			const options: OpenAICompletionsOptions = { ...COMMON, ...BOUNDARIES, ...extra };
			cases.push(requestCase(`${label} | ${extraLabel}`, model, options, SHAPES[0].build(model), changed, tools));
		}
	return cases;
}
