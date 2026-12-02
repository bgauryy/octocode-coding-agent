/**
 * What a request to a model will cache, planned before it is sent: the layers its context becomes (the tool list, the
 * instruction blocks, the messages) and the lifetime its cache profile writes each one with, from the same profile and
 * marker plan the adapters build the request from (`resolveCacheProfile`, `planCacheMarkers`). `describePayloadLayers`
 * measures a payload that was sent; this answers from the model, context and options alone. A model that caches nothing
 * (a local runner, `promptCache: false`) reports no cached layer and no routing key on any API.
 */

import { resolveModelCapabilities } from "../models/capabilities.ts";
import type { Api, CacheRetention, Context, Message, Model, StreamOptions } from "../types.ts";
import { resolveCacheRetention, resolveInstructionCacheRetention, resolvePromptCacheKey } from "./cache-policy.ts";
import {
	CACHE_PROFILES,
	type CacheProfile,
	countHistoryTurns,
	planCacheMarkers,
	resolveCacheProfile,
} from "./cache-profiles.ts";
import { splitSystemMessageIntoBlocks } from "./instruction-split.ts";
import { getSystemMessageText } from "./text.ts";
import { getCurrentTools, getInitialSystemMessage, normalizeContext } from "./transcript.ts";

interface InspectedLayer {
	/** `tools`: the tool list; `system`: one instruction block; `message`: one conversation message. */
	kind: "tools" | "system" | "message";
	role?: string;
	/** Position among the instruction blocks or among the messages. */
	index?: number;
	/** Length of the layer's text, or of its JSON form for tools and messages (the transcript's, not the wire's). */
	chars: number;
	/**
	 * The lifetime the request asks the provider to keep this layer for (`5m`, `1h`, `30m`, `12h`): the tier of the
	 * first breakpoint at or after it, since a breakpoint caches everything before it. Absent: the request names no
	 * lifetime for it (provider-managed caching, or none).
	 */
	cached?: string;
}

interface PayloadInspection {
	cache: {
		mechanism: CacheProfile["mechanism"];
		/** The cache profile the request follows (`CACHE_PROFILES`). */
		profile: string;
		/** Whether the request carries `prompt_cache_key`. */
		keySent: boolean;
	};
	/** In prompt order: tools, instruction blocks, messages. */
	layers: InspectedLayer[];
}

/** Lifetimes of the instruction and history breakpoints, or undefined where that layer carries none. */
interface Tiers {
	instructions?: string;
	history?: string;
}

function breakpointTiers(
	model: Model<Api>,
	profile: CacheProfile,
	instructions: CacheRetention,
	history: CacheRetention,
	env: StreamOptions["env"],
): Tiers {
	const longTier = resolveModelCapabilities(model, env).cache.lifetimes.long !== undefined && profile.ttl.long;
	const tier = (retention: CacheRetention) => (retention === "long" && longTier ? longTier : profile.ttl.default);
	const on = (retention: CacheRetention, value: string | undefined) => (retention === "none" ? undefined : value);
	if (profile.mechanism === "markers") {
		// A long entry cannot follow a short one, so long history behind short instructions is written short.
		const capped = instructions !== "none" && tier(instructions) !== tier(history);
		return {
			instructions: on(instructions, tier(instructions)),
			history: on(history, capped ? profile.ttl.default : tier(history)),
		};
	}
	if (profile.mechanism !== "explicit-breakpoint") return {};
	// Azure breakpoints take no `ttl`: one request TTL, the longer of the two tiers, covers them and the history.
	if (model.api === "azure-openai-responses" && profile.id === CACHE_PROFILES.openaiExplicit.id) {
		const shared = instructions === "long" || history === "long" ? tier("long") : profile.ttl.default;
		return { instructions: on(instructions, shared), history: on(history, shared) };
	}
	// OpenAI keeps the request TTL, which covers the history, at its default; the long tier is the instructions'.
	return {
		instructions: on(instructions, tier(instructions)),
		history: profile.markers.history ? on(history, profile.ttl.default) : undefined,
	};
}

/** The conversation positions of the history breakpoints: the last turn, then the turn before the last assistant reply. */
function historyAnchors(messages: readonly Message[], count: number): number[] {
	const tail = messages.findLastIndex((message) => message.role !== "assistant");
	if (count === 0 || tail < 0) return [];
	if (count === 1) return [tail];
	const reply = messages.findLastIndex((message, index) => index < tail && message.role === "assistant");
	const previous = messages.findLastIndex((message, index) => index < reply && message.role !== "assistant");
	return previous >= 0 ? [tail, previous] : [tail];
}

/**
 * The layers a request to `model` with `context` and `options` will have, and the lifetime each is cached for, before
 * anything is sent. `keySent` follows the profile's key rule and needs a key to send (`sessionId` or `promptCacheKey`).
 */
export function inspectPayloadLayers(model: Model<Api>, context: Context, options?: StreamOptions): PayloadInspection {
	const profile = resolveCacheProfile(model, options?.env);
	const off = profile.mechanism === "none";
	const history = off ? "none" : resolveCacheRetention(options?.cacheRetention, options?.env);
	const instructions = off ? "none" : (resolveInstructionCacheRetention(options) ?? history);
	const { messages } = normalizeContext(context);
	const system = getInitialSystemMessage(messages);
	const conversation = system ? messages.slice(1) : messages;
	const tools = getCurrentTools(messages);
	// Only adapters with explicit breakpoints split the instructions; Responses places no workspace breakpoint.
	const breakpoints = profile.mechanism === "markers" || profile.mechanism === "explicit-breakpoint";
	const split =
		system && breakpoints && instructions !== "none"
			? splitSystemMessageIntoBlocks(
					system,
					options?.instructionCacheBoundary,
					options?.instructionVolatileBoundary,
					profile.mechanism === "markers" ? options?.instructionWorkspaceBoundary : undefined,
				)
			: undefined;
	const text = system ? getSystemMessageText(system) : "";
	const blocks = split
		? [...split.cached, ...(split.volatile === undefined ? [] : [split.volatile])]
		: text
			? [text]
			: [];
	const cachedBlocks = split ? split.cached.length : blocks.length;
	const tiers = breakpointTiers(model, profile, instructions, history, options?.env);
	const plan = planCacheMarkers(profile, {
		instructionBlocks: cachedBlocks,
		workspaceBlock: split?.workspace === true,
		instructions: instructions !== "none",
		history: history !== "none",
		historyTurns: countHistoryTurns(conversation),
		tools: profile.markers.tools ? tools.length : 0,
		toolBoundary: tools.findIndex((tool) => tool.name === options?.toolCacheBoundary) > 0,
	});
	// Explicit breakpoints go on every cached instruction block and, where the profile caches history, the last turn.
	const explicit = profile.mechanism === "explicit-breakpoint";
	const blockMarked = (index: number) => (explicit ? index < cachedBlocks : plan.blocks[index]);
	const anchors = historyAnchors(conversation, explicit ? (tiers.history ? 1 : 0) : plan.history);

	const layers: InspectedLayer[] = [];
	const marks: (string | undefined)[] = [];
	if (tools.length > 0) {
		layers.push({ kind: "tools", chars: JSON.stringify(tools).length });
		marks.push(plan.tool ? tiers.instructions : undefined);
	}
	blocks.forEach((block, index) => {
		layers.push({ kind: "system", index, chars: block.length });
		marks.push(blockMarked(index) ? tiers.instructions : undefined);
	});
	conversation.forEach((message, index) => {
		layers.push({ kind: "message", role: message.role, index, chars: JSON.stringify(message).length });
		marks.push(anchors.includes(index) ? tiers.history : undefined);
	});
	// A breakpoint caches everything before it: each layer takes the tier of the first breakpoint at or after it.
	let covering: string | undefined;
	for (let index = layers.length - 1; index >= 0; index--) {
		covering = marks[index] ?? covering;
		if (covering) layers[index].cached = covering;
	}

	const key = resolvePromptCacheKey(options) !== undefined;
	const keySent =
		key && history !== "none" && (profile.key === "cached" || (profile.key === "long" && history === "long"));
	return { cache: { mechanism: profile.mechanism, profile: profile.id, keySent }, layers };
}
