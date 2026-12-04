import type { Api, Model } from "@octocodeai/octocode-ai";
import { renderPrompt } from "../../../core/prompt-template.ts";
import type { ProviderWireApi, RustModelEndpointConfig } from "../../../core/rust-core/napi-bridge.ts";
import { getPromptCacheTtlMs } from "../../../core/cache-warmer/economics.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { STAGGER_MAX_WAIT_MS } from "../stagger.ts";
import type { ChildRunInputs, RustLoopTexts, RustPrefixStagger } from "./rust-pool-types.ts";

/** The wire protocols the runtime's endpoint can name; any other model api is named as `openai-completions`, which only labels the endpoint. */
const ENDPOINT_APIS: ReadonlySet<string> = new Set<ProviderWireApi>([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-gemini",
	"google-generative-ai",
]);

/**
 * The inputs of a pooled child's run the runtime needs besides what its session carries (prompt and tools): the
 * stagger, cache clock and loop texts its model decides. Compaction is the child session's own. The request limit is not one: it is the run's
 * `RequestBudget` (`RustPoolExecutor`), never the runtime's. The endpoint only names the
 * provider, the model and the cache settings (its url is never requested): the child's session sends every request.
 */
export function childRunInputs(run: ChildRun, model: Model<Api>): ChildRunInputs {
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
	return {
		endpoint,
		...prefixStagger(run),
		// The lifetime of the history entry its requests write, from the model's catalog data and the run's retention.
		...cacheLifetime(run, model),
		texts: loopTexts(),
	};
}

/** The cache ledger's clock: how long the history entry a request of this run writes lives, when the catalog says. */
function cacheLifetime(run: ChildRun, model: Model<Api>): { cacheLifetimeMs?: number } {
	const ttlMs = getPromptCacheTtlMs(model, run.identity.cachePreferences) ?? run.identity.cacheTtlMs;
	return ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? { cacheLifetimeMs: Math.floor(ttlMs) } : {};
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
		truncatedTurn: renderPrompt("notices/subagents/pool-truncated-turn.md", {
			name: "{tool}",
			stopReason: "{stopReason}",
		}),
		unknownTool: renderPrompt("notices/subagents/pool-unknown-tool.md", { name: "{tool}" }),
	};
}
