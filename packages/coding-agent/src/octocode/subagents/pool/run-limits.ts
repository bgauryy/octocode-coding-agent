import type { Api, Model } from "@octocodeai/octocode-ai";
import type { CompactionLimits } from "../../../core/compaction/settings.ts";
import { limitsModelKey, resolveLimits } from "../../../core/limits.ts";
import { renderPrompt } from "../../../core/prompt-template.ts";
import type { ProviderWireApi, RustModelEndpointConfig } from "../../../core/rust-core/napi-bridge.ts";
import { autoCompactAt } from "../../shared/tokens.ts";
import { DEFAULT_MAX_REQUESTS, hardLimit } from "../budget.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { STAGGER_MAX_WAIT_MS } from "../stagger.ts";
import type { HostedRunInputs, RustLoopTexts, RustPrefixStagger } from "./rust-pool-types.ts";

/** The loop shows the wrap-up note when this many requests remain. */
const WRAP_UP_REQUESTS_LEFT = 2;

/** The wire protocols the runtime's endpoint can name; any other model api is named as `openai-completions`, which only labels the endpoint. */
const ENDPOINT_APIS: ReadonlySet<string> = new Set<ProviderWireApi>([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-gemini",
	"google-generative-ai",
]);

/** What the coordinator session hands the router: the settings that decide a pooled run's compaction point. */
export interface PoolSessionContext {
	/** The session's `limits.compaction` for `model`; absent: the built-in compaction point of the model's window. */
	readonly getCompactionLimits?: (model: Model<Api>) => CompactionLimits | undefined;
}

/** The `limits.compaction` the session's settings set for `model`, as the parent session reads it. */
export function compactionLimitsOf(
	settings: { readonly limits?: unknown } | undefined,
	model: Model<Api>,
): CompactionLimits {
	return resolveLimits(settings?.limits, limitsModelKey(model)).compaction;
}

/**
 * The inputs of a hosted run the runtime needs besides what its run host carries (prompt and tools): the request
 * limit, compaction point, stagger and loop texts its model and settings decide. The endpoint only names the
 * provider, the model and the cache settings (its url is never requested): the run host's session sends every request.
 */
export function hostedRunInputs(
	run: ChildRun,
	model: Model<Api>,
	sessionCtx: PoolSessionContext | undefined,
): HostedRunInputs {
	const api: ProviderWireApi = ENDPOINT_APIS.has(model.api)
		? model.api === "google-generative-ai"
			? "google-gemini"
			: (model.api as ProviderWireApi)
		: "openai-completions";
	const endpoint: RustModelEndpointConfig = {
		api,
		url: `host://${model.provider}/${model.id}`,
		model: model.id,
		provider: model.provider,
		...(run.identity.promptCacheKey ? { promptCacheKey: run.identity.promptCacheKey } : {}),
		...(run.identity.cachePreferences?.cacheRetention
			? { cacheRetention: run.identity.cachePreferences.cacheRetention }
			: {}),
	};
	// The soft limit steers a child; the runtime stops it at the hard limit. 0 (budget off) stays 0: it never stops it.
	const soft = run.identity.maxRequests ?? run.profile?.maxRequests ?? DEFAULT_MAX_REQUESTS;
	return {
		endpoint,
		maxRequests: soft > 0 ? hardLimit(soft) : 0,
		...(model.contextWindow > 0
			? { autoCompactTokens: autoCompactAt(model, undefined, sessionCtx?.getCompactionLimits?.(model)) }
			: {}),
		...prefixStagger(run),
		texts: loopTexts(),
	};
}

/** The wait for a sibling's cache entry, only for a run that staggers and shares a prompt-cache key. */
function prefixStagger(run: ChildRun): { prefixStagger?: RustPrefixStagger } {
	const { staggers, cacheTtlMs, promptCacheKey } = run.identity;
	if (staggers !== true || !promptCacheKey || cacheTtlMs === undefined) return {};
	return { prefixStagger: { ttlMs: cacheTtlMs, maxWaitMs: STAGGER_MAX_WAIT_MS } };
}

/** The loop's model-visible texts; the loop fills `{tool}` and `{stopReason}` per call. */
function loopTexts(): RustLoopTexts {
	return {
		budgetWrapUp: renderPrompt("notices/subagents/budget-wrap-up.md", { left: WRAP_UP_REQUESTS_LEFT }),
		truncatedTurn: renderPrompt("notices/subagents/pool-truncated-turn.md", {
			name: "{tool}",
			stopReason: "{stopReason}",
		}),
		unknownTool: renderPrompt("notices/subagents/pool-unknown-tool.md", { name: "{tool}" }),
	};
}
