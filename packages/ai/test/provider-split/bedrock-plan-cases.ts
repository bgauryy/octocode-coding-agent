/**
 * The input matrix of the Bedrock Converse model-policy fixtures: every case is the facts one decision reads, taken from
 * the real extraction functions on the catalog's models, the conversations the provider-split tests and the cache
 * matrices use, and the edge cases (no tools, one message, a model that takes no cache points, an application inference
 * profile, a 1-hour request that must downgrade, every thinking level, GovCloud, a model that has no configurable
 * effort). The Rust test reads the same facts from the fixture lines under
 * `crates/octocode-core-ai/fixtures/plans/bedrock/`.
 */
import type {
	BedrockCacheFacts,
	BedrockRequestFacts,
	BedrockThinkingFacts,
} from "../../src/api/bedrock-converse-stream/plan-types.ts";
import {
	bedrockCacheFacts,
	bedrockRequestFacts,
	bedrockThinkingFacts,
	type BedrockMessageShape,
} from "../../src/api/bedrock-converse-stream/policy-facts.ts";
import type { BedrockOptions } from "../../src/api/bedrock-converse-stream/types.ts";
import { pinnedCatalog } from "./pinned-catalog.ts";
import type {
	Message,
	Model,
	StreamOptions,
	ThinkingBudgets,
	ThinkingLevel,
	TranscriptContext,
} from "../../src/types.ts";
import { collapseSystemMessages } from "../../src/utils/transcript.ts";
import { nativeTo } from "../cache-matrix/wire.ts";
import { assistant, toolResult, transcript, update, user } from "../cache-matrix/transcripts.ts";
import type { PlanCase } from "./anthropic-plan-cases.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

type BedrockModel = Model<"bedrock-converse-stream">;
const pinned = pinnedCatalog("bedrock-plan-catalog.json", (all) => all.filter((m) => m.provider === "amazon-bedrock"));
const named = (id: string): BedrockModel => pinned.model("amazon-bedrock", id) as BedrockModel;
const PROFILE_ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123";

/** The models the cache cases run on: Claude with and without 1-hour points, Nova, models that cache nothing. */
const CACHE_MODELS: [string, BedrockModel][] = [
	["opus-4-8", named("us.anthropic.claude-opus-4-8")],
	["haiku-4-5", named("global.anthropic.claude-haiku-4-5-20251001-v1:0")],
	["sonnet-4-5", named("us.anthropic.claude-sonnet-4-5-20250929-v1:0")],
	["opus-4-1 (5 minutes only)", named("us.anthropic.claude-opus-4-1-20250805-v1:0")],
	[
		"opus-4-8 explicit 1h off",
		{ ...named("us.anthropic.claude-opus-4-8"), compat: { supportsLongCacheRetention: false } },
	],
	["nova-2-lite", named("global.amazon.nova-2-lite-v1:0")],
	["nova-pro", named("us.amazon.nova-pro-v1:0")],
	["kimi (no cache points)", named("global.moonshotai.kimi-k3.1")],
	["llama (no cache points)", named("us.meta.llama3-3-70b-instruct-v1:0")],
	["application profile, unnamed", { ...named("us.anthropic.claude-opus-4-8"), id: PROFILE_ARN, name: "My profile" }],
	[
		"application profile, named Claude",
		{ ...named("us.anthropic.claude-opus-4-8"), id: PROFILE_ARN, name: "Claude Sonnet 4.5" },
	],
];

const WORKSPACE_SPLIT = {
	instructionCacheBoundary: "docs",
	instructionWorkspaceBoundary: "project_context",
	instructionVolatileBoundary: "cwd",
	toolCacheBoundary: "search",
} satisfies StreamOptions;

interface Shape {
	label: string;
	build: (model: BedrockModel) => TranscriptContext;
	options?: StreamOptions;
	/** Tool names the SDK request carries; synthetic placeholder tools count as none. */
	tools: string[];
	/** The roles of the SDK message list, when they differ from the transcript's. */
	roles?: BedrockMessageShape["roles"];
}

const turns = (model: BedrockModel, count: number): Message[] => {
	const messages: Message[] = [];
	for (let i = 0; i < count; i++) {
		messages.push(user(`question ${i}`, 10 * i + 1));
		messages.push(assistant(model, 10 * i + 2, `answer ${i}`));
	}
	return messages;
};

const ROLE_OF = { user: "user", assistant: "assistant", toolResult: "tool", system: "system" } as const;
/** The roles the SDK message list has for a transcript: the collapsed system prompt first, then each turn. */
const rolesOf = (context: TranscriptContext): BedrockMessageShape["roles"] => [
	"system",
	...collapseSystemMessages(context)
		.messages.filter((m) => m.role !== "system")
		.map((m) => ROLE_OF[m.role]),
];

const SHAPES: Shape[] = [
	{ label: "conversation", build: conversation, tools: ["read", "search", "lookup"] },
	{
		label: "conversation, three cached blocks",
		build: conversation,
		options: WORKSPACE_SPLIT,
		tools: ["read", "search", "lookup"],
	},
	{
		label: "conversation, tool boundary last",
		build: conversation,
		options: { toolCacheBoundary: "lookup" },
		tools: ["read", "search", "lookup"],
	},
	{
		label: "conversation, tool boundary unknown",
		build: conversation,
		options: { toolCacheBoundary: "nothing" },
		tools: ["read", "search", "lookup"],
	},
	{ label: "synthetic tools", build: conversation, tools: [] },
	{ label: "no tools", build: (model) => transcript(nativeTo(model, [user("hi", 1)]), []), tools: [] },
	{ label: "one message", build: (model) => transcript(nativeTo(model, [user("hi", 1)])), tools: ["read"] },
	{
		label: "one message, no boundaries",
		build: (model) => transcript(nativeTo(model, [user("hi", 1)])),
		options: {
			instructionCacheBoundary: undefined,
			instructionVolatileBoundary: undefined,
			toolCacheBoundary: undefined,
		},
		tools: ["read"],
	},
	{
		label: "ends on a user turn",
		build: (model) => transcript(nativeTo(model, [...turns(model, 3), user("last", 99)])),
		tools: ["read", "search"],
	},
	{
		label: "ends on an assistant turn",
		build: (model) => transcript(nativeTo(model, turns(model, 3))),
		tools: ["read", "search"],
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
		tools: ["read", "search"],
	},
	{
		label: "tool result tail",
		build: (model) =>
			transcript(
				nativeTo(model, [
					user("go", 1),
					assistant(model, 2, "", { name: "read", id: "c1", args: { path: "a" } }),
					toolResult("read", "c1", "body", 3),
				]),
			),
		tools: ["read", "search"],
	},
	{
		label: "no system message",
		build: (model) =>
			({ messages: nativeTo(model, [user("go", 1), assistant(model, 2, "ok"), user("more", 3)]) }) as TranscriptContext,
		tools: ["read"],
		roles: ["user", "assistant", "user"],
	},
	{ label: "empty request", build: conversation, tools: [], roles: [] },
	{ label: "system only", build: conversation, tools: ["read"], roles: ["system"] },
	{ label: "assistant first", build: conversation, tools: ["read"], roles: ["system", "assistant", "user"] },
];

const RETENTIONS: [string, StreamOptions][] = [
	...CACHE_CASES.map((c): [string, StreamOptions] => [c.label, c.options]),
	["instructions long under short history", { cacheRetention: "short", instructionCacheRetention: "long" }],
	[
		"history none keeps instruction cache",
		{ cacheRetention: "none", instructionCacheRetention: "long", keepInstructionCache: true },
	],
	["forced cache env", { cacheRetention: "long", env: { AWS_BEDROCK_FORCE_CACHE: "1" } }],
];

const BROAD_SHAPES = new Set(["conversation", "conversation, three cached blocks", "synthetic tools", "no tools"]);

export function cacheCases(): PlanCase<BedrockCacheFacts>[] {
	const cases: PlanCase<BedrockCacheFacts>[] = [];
	for (const [modelLabel, model] of CACHE_MODELS)
		for (const shape of SHAPES)
			for (const [retentionLabel, retention] of RETENTIONS) {
				// Every shape on every retention for the first two models; the others take the shapes that decide something else.
				if (!["opus-4-8", "nova-2-lite"].includes(modelLabel) && !BROAD_SHAPES.has(shape.label)) continue;
				const options: BedrockOptions = { env: {}, ...BOUNDARIES, ...shape.options, ...retention };
				const context = collapseSystemMessages(shape.build(model));
				const messages: BedrockMessageShape = { roles: shape.roles ?? rolesOf(context), toolNames: shape.tools };
				const { facts } = bedrockCacheFacts(model, context, options, messages);
				cases.push({
					name: `${modelLabel} | ${shape.label} | ${retentionLabel}`,
					facts,
					source: () => ({ model, context, options, shape: messages }),
				});
			}
	return cases;
}

const LEVELS: (ThinkingLevel | undefined)[] = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"];

/** Every Bedrock model of the catalog, and the synthetic ones the catalog has no entry for. */
export function bedrockModels(): [string, BedrockModel][] {
	const catalog = (pinned.models() as BedrockModel[]).map((m): [string, BedrockModel] => [m.id, m]);
	const claude = named("us.anthropic.claude-opus-4-8");
	const gpt = named("openai.gpt-5.5");
	return [
		...catalog,
		["synthetic gpt without a map", { ...gpt, id: "custom.gpt-x", name: "GPT X", thinkingLevelMap: undefined }],
		["synthetic gpt-oss, no map", { ...named("openai.gpt-oss-120b-1:0"), thinkingLevelMap: undefined }],
		["synthetic gov cloud id", { ...claude, id: "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0" }],
		["synthetic gov cloud arn", { ...claude, id: "arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/x" }],
		[
			"synthetic unknown, empty map",
			{ ...named("us.meta.llama3-3-70b-instruct-v1:0"), reasoning: true, thinkingLevelMap: {} },
		],
		["synthetic unknown, no map", { ...named("us.meta.llama3-3-70b-instruct-v1:0"), reasoning: true }],
		[
			"synthetic unknown, mixed map",
			{ ...named("us.meta.llama3-3-70b-instruct-v1:0"), reasoning: true, thinkingLevelMap: { high: "x", low: null } },
		],
		["synthetic claude not reasoning", { ...claude, reasoning: false }],
		["synthetic nova not reasoning", { ...named("global.amazon.nova-2-lite-v1:0"), reasoning: false }],
	];
}

/** One model per distinct shape: the catalog repeats each model under several geographic prefixes. */
function distinct(models: [string, BedrockModel][], shape: (model: BedrockModel) => unknown): [string, BedrockModel][] {
	const seen = new Set<string>();
	return models.filter(([, model]) => {
		const key = JSON.stringify(shape(model));
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

const REQUEST_VARIANTS: [string, Partial<BedrockOptions>][] = [
	["default", {}],
	["display omitted", { thinkingDisplay: "omitted" }],
	["custom budgets", { thinkingBudgets: { low: 3000, high: 9000 } }],
	["no interleaving", { interleavedThinking: false }],
	["gov region", { region: "us-gov-west-1" }],
	["other region", { region: "eu-west-1" }],
];

export function requestCases(): PlanCase<BedrockRequestFacts>[] {
	const cases: PlanCase<BedrockRequestFacts>[] = [];
	const shape = (model: BedrockModel) => ({
		...bedrockRequestFacts(model, { env: {} }).model,
		id: model.id.replace(/^(?:global|us|eu|apac|au|ca|in|jp)\./, ""),
	});
	for (const [label, model] of distinct(bedrockModels(), shape))
		for (const level of LEVELS)
			for (const [variantLabel, variant] of REQUEST_VARIANTS) {
				// The variants only change a request that thinks, on a model with a reasoning control of its own.
				if (variantLabel !== "default" && (!level || !/anthropic|nova|gpt-5.5|kimi/.test(label))) continue;
				const options: BedrockOptions = { env: {}, reasoning: level, ...variant };
				cases.push({
					name: `${label} | ${level ?? "no reasoning"} | ${variantLabel}`,
					facts: bedrockRequestFacts(model, options),
					source: () => ({ model, options }),
				});
			}
	return cases;
}

const BUDGETS: [string, ThinkingBudgets | undefined][] = [
	["default budgets", undefined],
	["custom budgets", { low: 4000, high: 30_000 }],
];
const BASES: (number | undefined)[] = [undefined, 1000, 20_000, 128_000];

/** Models with a budget (not adaptive) Claude path run the full grid; the others one pair. */
export function thinkingCases(): PlanCase<BedrockThinkingFacts>[] {
	const cases: PlanCase<BedrockThinkingFacts>[] = [];
	const haiku = named("global.anthropic.claude-haiku-4-5-20251001-v1:0");
	const models: [string, BedrockModel][] = [
		...bedrockModels(),
		["synthetic small window", { ...haiku, contextWindow: 20_000, maxTokens: 16_000 }],
		["synthetic tiny output", { ...haiku, contextWindow: 200_000, maxTokens: 2_000 }],
		["synthetic no window", { ...haiku, contextWindow: 0, maxTokens: 64_000 }],
	];
	const hello = transcript([user("hello", 1)]);
	const shape = (model: BedrockModel) => bedrockThinkingFacts(model, hello, { reasoning: "high" }, undefined).model;
	for (const [label, model] of distinct(models, shape)) {
		const small = model.contextWindow > 0 && model.contextWindow <= 20_000;
		const context = transcript(nativeTo(model, [user(small ? "x".repeat(40_000) : "hello", 1)]));
		const facts = bedrockThinkingFacts(model, context, { reasoning: "high" }, undefined);
		const grid = facts.model.claude && !facts.model.adaptive;
		for (const level of LEVELS)
			for (const [budgetLabel, budgets] of BUDGETS)
				for (const base of BASES) {
					if (!level && (budgets || base !== undefined)) continue;
					if (level && !grid && (budgets ? budgets !== BUDGETS[1][1] : false)) continue;
					if (level && !grid && base !== undefined && base !== 20_000) continue;
					const options = { reasoning: level, thinkingBudgets: budgets };
					cases.push({
						name: `${label} | ${level ?? "no reasoning"} | ${budgetLabel} | base ${base ?? "none"}`,
						facts: bedrockThinkingFacts(model, context, options, base),
						source: () => ({ model, context, options, base }),
					});
				}
	}
	return cases;
}

export const BEDROCK_KINDS = {
	"bedrock-cache": cacheCases,
	"bedrock-request": requestCases,
	"bedrock-thinking": thinkingCases,
} as const;
