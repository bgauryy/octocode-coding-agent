import {
	activeRates,
	type Api,
	calculateCost,
	type Context,
	getInitialSystemMessage,
	getSystemMessageText,
	type Model,
	normalizeContext,
	resolveModelCapabilities,
	resolveTranscriptTools,
	replaysWithReasoningUnchanged,
	type SimpleStreamOptions,
	type Usage,
} from "@octocodeai/octocode-ai";
import { getAnthropicCompat } from "@octocodeai/octocode-ai/api/anthropic-messages/compat";
import { azureSupportsExplicitPromptCacheMode } from "@octocodeai/octocode-ai/api/azure-openai-config";
import { createEmptyUsage } from "@octocodeai/octocode-ai/utils/assistant-message";
import { resolveCacheRetention, resolveInstructionCacheRetention } from "@octocodeai/octocode-ai/utils/cache-policy";
import { CACHE_PROFILES, countHistoryTurns, planCacheMarkers } from "@octocodeai/octocode-ai/utils/cache-profiles";
import { charsToTokens } from "@octocodeai/octocode-ai/utils/estimate";
import { splitSystemMessageIntoBlocks } from "@octocodeai/octocode-ai/utils/instruction-split";
import { isResponsesApi } from "@octocodeai/octocode-ai/utils/provider-host";
import { getToolLoadingMode } from "@octocodeai/octocode-ai/utils/tool-loading";
import { instructionCacheBoundaryOption } from "../model-runtime/instruction-boundary.ts";
import type { RuntimeSimpleStreamOptions } from "../model-runtime/requests.ts";
import type { SessionEntry } from "../session-manager.ts";

/** The shortest streaming horizon after the real request that started a run (`streamingWarmingLimitMs`). */
const MAX_WARMING_AGE_MS = 60 * 60_000;
/** Idle warming uses a shorter horizon because continuation estimates become less reliable with age. */
const MAX_IDLE_WARMING_AGE_MS = 30 * 60_000;
/**
 * How long after its start an idle run may still refresh: the idle horizon, or one lifetime when the entry lives longer,
 * so a one-hour entry gets the one refresh that falls at 90% of its lifetime instead of none.
 */
export function idleWarmingLimitMs(ttlMs: number): number {
	return Math.max(MAX_IDLE_WARMING_AGE_MS, ttlMs);
}
/**
 * How long after its start a streaming run may still refresh: one hour, or two lifetimes when the entry lives longer, so
 * a long tool run can bridge a one-hour entry more than once instead of losing it at the first hour.
 */
export function streamingWarmingLimitMs(ttlMs: number): number {
	return Math.max(MAX_WARMING_AGE_MS, 2 * ttlMs);
}
/**
 * A refresh is sent only when it is expected to save at least this many dollars. The chance that an idle refresh is
 * used comes from measured idle gaps (`idle-pool.ts`), pooled across sessions, not from a constant.
 */
export const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05;

/** Refresh at 90% of the TTL while preserving at least ten seconds of margin. */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
	if (!Number.isFinite(ttlMs) || ttlMs <= 10_000) return undefined;
	return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

const validSeconds = (seconds: number | undefined): seconds is number =>
	seconds !== undefined && Number.isFinite(seconds) && seconds > 0;

export type CacheWriteTier = "1h" | "12h";

interface PromptCacheLifetime {
	/** Lifetime of the shortest-lived entry the request writes: the history entry. */
	ttlMs: number;
	/**
	 * True when the instructions are written with a longer lifetime than the history. When the history entry
	 * expires, the instruction prefix is still read from its own entry, so only the history is rewritten.
	 */
	layered: boolean;
	/** The effective history retention setting. */
	history: "short" | "long";
	/** Which long-write bucket the adapter requests. The configured lifetime only determines when to refresh. */
	writeTier?: CacheWriteTier;
}

/**
 * Lifetimes of the prompt cache entries a request writes, for the retention pair the request used: the model's resolved
 * cache tiers (`resolveModelCapabilities`), which take a declared `promptCache` lifetime first and otherwise the lifetime
 * the adapter sends, and have no long tier where the adapter sends none (a marker adapter then sends long history at the
 * short lifetime). Undefined when the model has no lifetime for that tier or caching is off.
 */
export function getPromptCacheLifetime(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): PromptCacheLifetime | undefined {
	const retention = resolveCacheRetention(options?.cacheRetention, options?.env);
	if (retention === "none") return undefined;
	const instructions = resolveInstructionCacheRetention(options);
	// Adapters with Anthropic-style markers send long history behind short instructions at the short lifetime; that is
	// the safe lifetime to plan with for any provider.
	const { mechanism, lifetimes, longInstructionsOnly } = resolveModelCapabilities(model, options?.env).cache;
	if (mechanism === "none") return undefined;
	// A marker adapter also sends long history at the short lifetime where the endpoint has no long tier, and OpenAI
	// explicit mode keeps the history on the request's short TTL (its long tier is for instruction breakpoints).
	const azureExplicit = model.api === "azure-openai-responses" && azureSupportsExplicitPromptCacheMode(model);
	const history =
		azureExplicit && validSeconds(lifetimes.long) && (retention === "long" || instructions === "long")
			? "long"
			: (instructions === "short" && retention === "long") ||
				  (mechanism === "markers" && lifetimes.long === undefined) ||
				  longInstructionsOnly
				? "short"
				: retention;
	const seconds = lifetimes[history];
	if (!validSeconds(seconds)) return undefined;
	// Without an explicit instruction tier, the instructions follow a long history; explicit mode then marks them at the long tier.
	const instructionTier = instructions ?? (longInstructionsOnly ? retention : undefined);
	const layered =
		instructionTier === "long" && history === "short" && validSeconds(lifetimes.long) && lifetimes.long > seconds;
	const writeTier =
		history === "long" ? (azureExplicit ? "12h" : mechanism === "markers" ? "1h" : undefined) : undefined;
	return { ttlMs: seconds * 1000, layered, history, ...(writeTier ? { writeTier } : {}) };
}

/**
 * Whether a one-token read keeps the history entry alive, so a refresh is worth sending. Not for OpenAI's 12h tier
 * (explicit mode): a read keeps the later of the entry's expiry and 30 minutes after the read
 * (https://developers.openai.com/api/docs/guides/prompt-caching), so it never restarts the 12h clock and a refresh near
 * its end extends nothing. False without a lifetime.
 */
export function isCacheWarmingRefreshable(lifetime: PromptCacheLifetime | undefined): boolean {
	return lifetime !== undefined && lifetime.writeTier !== "12h";
}

/** Lifetime of the history entry, the first one a request's cache loses. See {@link getPromptCacheLifetime}. */
export function getPromptCacheTtlMs(model: Model<Api>, options: SimpleStreamOptions | undefined): number | undefined {
	return getPromptCacheLifetime(model, options)?.ttlMs;
}

/**
 * Token estimate of the leading system blocks and tools that an instruction breakpoint can cover, at the dense end
 * of the model family's measured ratio (`charsPerToken`). Over-estimating it
 * under-estimates the history a miss would rewrite, so layered warming errs toward not refreshing.
 */
export function estimateInstructionPrefixTokens(
	context: Context,
	model?: Model<Api>,
	options?: RuntimeSimpleStreamOptions,
): number {
	const { messages } = normalizeContext(context);
	const system = getInitialSystemMessage(messages);
	if (!system) return 0;
	const boundaries = { ...options, ...instructionCacheBoundaryOption(messages, options) };
	// Responses places no separate workspace breakpoint. Other marker adapters can split the workspace block out.
	const responses = isResponsesApi(model?.api);
	const split = splitSystemMessageIntoBlocks(
		system,
		boundaries.instructionCacheBoundary,
		boundaries.instructionVolatileBoundary,
		responses ? undefined : boundaries.instructionWorkspaceBoundary,
	);
	const initialTools = system.toolsAdded ?? [];
	const toolMode = model ? getToolLoadingMode(model) : "none";
	// With native changes, the initial tools precede the leading instructions. Anthropic without initial
	// declarations instead sends the current list. Addition-only transports may fold removals into the top level.
	const tools =
		toolMode === "changes" && (responses || initialTools.length > 0)
			? initialTools
			: resolveTranscriptTools(messages, toolMode === "changes" ? "none" : toolMode).requestTools;
	let text = split ? split.cached.join("") : getSystemMessageText(system);
	if (split?.workspace) {
		// All three marker adapters with separate long instructions share these slots. The workspace block
		// may lose its marker to the second history anchor, in which case it expires with the history.
		const toolMarkers =
			model?.api !== "anthropic-messages" ||
			getAnthropicCompat(model as Model<"anthropic-messages">).supportsCacheControlOnTools;
		const plan = planCacheMarkers(CACHE_PROFILES.anthropic, {
			instructions: true,
			history: true,
			instructionBlocks: split.cached.length,
			workspaceBlock: true,
			historyTurns: countHistoryTurns(messages.filter((message) => message.role !== "system")),
			tools: toolMarkers ? tools.length : 0,
			toolBoundary: tools.findIndex((tool) => tool.name === boundaries.toolCacheBoundary) > 0,
		});
		text = split.cached.slice(0, plan.blocks.lastIndexOf(true) + 1).join("");
	}
	const toolChars = tools.length ? JSON.stringify(tools).length : 0;
	return charsToTokens(text.length + toolChars, model);
}

/**
 * Whether replaying the request with a one-token output cap leaves its cache entry untouched. Where the reasoning
 * budget derives from the output cap (Anthropic budget thinking, Bedrock), the replay would get a different budget,
 * which the message cache is keyed on, and the model could still think for thousands of tokens. The model's resolved
 * capabilities decide; an API they do not know is treated as not replayable.
 */
export function isReplayable(model: Model<Api>, options: SimpleStreamOptions | undefined): boolean {
	return !options?.reasoning || replaysWithReasoningUnchanged(model);
}

/** Reported reusable prefix and uncached tail of the latest real request. */
export function lastPromptTokens(entries: SessionEntry[]): { cached: number; input: number } {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "message" && entry.message.role === "assistant") {
			const usage = entry.message.usage;
			return { cached: usage.cacheRead + usage.cacheWrite, input: usage.input };
		}
	}
	return { cached: 0, input: 0 };
}

type CostTokens = Partial<
	Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h" | "cacheWrite12h">
>;

export function price(model: Model<Api>, tokens: CostTokens): number {
	return calculateCost(model, { ...createEmptyUsage(), ...tokens }).total;
}

/**
 * What the cached tokens cost at the model's listed cache-read rate for the request's context tier, or 0 when the model
 * lists none. A bill charges unlisted reads at the input rate (`calculateCost`), but that is no published discount, so
 * cache economics stay unknown.
 */
export function cacheReadPrice(model: Model<Api>, tokens: CostTokens): number {
	const base = activeRates(model.cost);
	const promptSize = (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
	let listed = base.cacheRead;
	let matchedThreshold = -1;
	for (const tier of base.tiers ?? []) {
		if (promptSize > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			listed = tier.cacheRead;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	return listed > 0 ? calculateCost(model, { ...createEmptyUsage(), ...tokens }).cacheRead : 0;
}

/** Price a whole request that writes a prefix. With no separate write rate at that context tier, bill it as input. */
export function priceWithCacheRewrite(
	model: Model<Api>,
	tokens: CostTokens,
	rewrite: number,
	writeTier?: CacheWriteTier,
): number {
	if (rewrite <= 0) return price(model, tokens);
	const cacheWrite = (tokens.cacheWrite ?? 0) + rewrite;
	const long = writeTier === "1h" ? { cacheWrite1h: rewrite } : writeTier === "12h" ? { cacheWrite12h: rewrite } : {};
	const promptSize = (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + cacheWrite;
	const base = activeRates(model.cost);
	let rates: { input: number; cacheWrite: number } = base;
	let matchedThreshold = -1;
	for (const tier of base.tiers ?? []) {
		if (promptSize > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
			rates = tier;
			matchedThreshold = tier.inputTokensAbove;
		}
	}
	const cost = calculateCost(model, { ...createEmptyUsage(), ...tokens, cacheWrite, ...long });
	return rates.cacheWrite >= rates.input && cost.cacheWrite > 0
		? cost.total
		: price(model, { ...tokens, input: (tokens.input ?? 0) + cacheWrite, cacheWrite: 0 });
}
