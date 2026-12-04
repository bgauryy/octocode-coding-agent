import type { ModelMessage } from "ai";
import type { Model, TranscriptContext } from "../../types.ts";
import { planModel } from "../../model-planner.ts";
import {
	bedrockCacheFacts,
	bedrockRequestFacts,
	type BedrockMessageShape,
} from "../bedrock-converse-stream/policy-facts.ts";
import type {
	BedrockCachePoint,
	BedrockCacheTarget,
	BedrockRequestDecision,
} from "../bedrock-converse-stream/plan-types.ts";
import type { BedrockOptions } from "../bedrock-converse-stream/types.ts";

export type { BedrockMessageShape } from "../bedrock-converse-stream/policy-facts.ts";

/**
 * Every cache decision of one Bedrock request as plain data. Message indices count the SDK message list after the leading
 * prompt is cut into blocks (`system.split`), so block `i` of a split prompt sits at `system.index + i`. A mark
 * without `point` clears the message's provider options (the layer carries no point). `tool` is the point that ends
 * the tool list, placed after the tool named `after` (the end of the list when absent). `downgraded` says a 1-hour
 * request is sent at the 5-minute tier.
 */
export interface BedrockCachePlan {
	system?: { index: number; split?: { cached: string[]; volatile?: string } };
	marks: { at: BedrockCacheTarget; point?: BedrockCachePoint }[];
	tool?: { point: BedrockCachePoint; after?: string };
	maxMarkers: number;
	/** The estimated prefix size past which markers are removed; absent where the provider has no limit. */
	maxCachedTokens?: number;
	downgraded: boolean;
	/** An application inference profile that names no cacheable model, with caching requested: it runs uncached. */
	unrecognizedProfile: boolean;
}

/**
 * Decides where the cache points of one request go and with which lifetime, without touching the messages or tools. The
 * facts (model support, retention, the roles and tool names of the SDK request) go to the model planner, and the plan it
 * returns applies to the messages with `applyBedrockCachePlan`.
 */
export function planBedrockCache(
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	options: BedrockOptions,
	shape: BedrockMessageShape,
): BedrockCachePlan {
	const { facts, split } = bedrockCacheFacts(model, context, options, shape);
	const { system, ...decision } = planModel("bedrock-cache", facts);
	if (!system) return decision;
	if (!split || split.cached.length !== system.split.cached || (split.volatile !== undefined) !== system.split.volatile)
		throw new Error("The model planner cut the system prompt differently from the facts it was given");
	return {
		...decision,
		system: {
			index: system.index,
			split: { cached: [...split.cached], ...(split.volatile === undefined ? {} : { volatile: split.volatile }) },
		},
	};
}

/** The cache point as the SDK takes it on a message. */
const providerOptions = (point: BedrockCachePoint | undefined) =>
	point ? { bedrock: { cachePoint: point } } : undefined;

/** Cuts the leading prompt as the plan says and sets the plan's cache points on the messages, in place. */
export function applyBedrockCachePlan(plan: BedrockCachePlan, messages: ModelMessage[]): void {
	const point = (at: BedrockCacheTarget) =>
		plan.marks.find((m) => m.at.kind === at.kind && m.at.index === at.index)?.point;
	if (plan.system?.split) {
		const { index, split } = plan.system;
		const blocks: ModelMessage[] = split.cached.map((content, i) => ({
			role: "system",
			content,
			providerOptions: providerOptions(point({ kind: "system", index: index + i })),
		}));
		if (split.volatile !== undefined) blocks.push({ role: "system", content: split.volatile });
		messages.splice(index, 1, ...blocks);
	} else {
		for (const { at, point: value } of plan.marks)
			if (at.kind === "system") messages[at.index].providerOptions = providerOptions(value);
	}
	for (const { at, point: value } of plan.marks)
		if (at.kind === "message") messages[at.index].providerOptions = providerOptions(value);
}

/** The request-level decisions of one Bedrock call as plain data: cache, thinking fields and sampling. The output limit is decided only in `planOutputLimit`. */
export interface BedrockRequestPlan extends BedrockRequestDecision {
	cache: BedrockCachePlan;
}

export function planBedrockRequest(
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	options: BedrockOptions,
	shape: BedrockMessageShape,
): BedrockRequestPlan {
	return {
		cache: planBedrockCache(model, context, options, shape),
		...planModel("bedrock-request", bedrockRequestFacts(model, options)),
	};
}

/** Nova 2 at high reasoning takes no temperature or top_p: removes them from the serialized request, in place. */
export function applyBedrockSampling(
	plan: Pick<BedrockRequestPlan, "dropSampling">,
	body: Record<string, unknown>,
): void {
	const inference = body.inferenceConfig as { temperature?: number; topP?: number } | undefined;
	if (plan.dropSampling && inference) {
		delete inference.temperature;
		delete inference.topP;
	}
}

/** Inserts the plan's tool cache point into the serialized tool list, after the tool it names or at the end. */
export function applyBedrockToolPoint(plan: Pick<BedrockCachePlan, "tool">, body: Record<string, unknown>): void {
	const config = body.toolConfig as
		| { tools?: { toolSpec?: { name?: string }; cachePoint?: BedrockCachePoint }[] }
		| undefined;
	if (!plan.tool || !config?.tools?.length) return;
	const { after: shared, point } = plan.tool;
	const after = shared ? config.tools.findIndex((entry) => entry.toolSpec?.name === shared) + 1 : 0;
	config.tools.splice(after > 0 ? after : config.tools.length, 0, { cachePoint: point });
}
