/**
 * Which prompt-cache profile a model's requests follow (`resolveCacheProfile`), beside the profile table and marker
 * planner it chooses from (`cache-profile-data.ts`). A model that caches nothing, a local runner or one with
 * `promptCache: false`, gets `none` on every API.
 */

import {
	azureSupportsExplicitPromptCacheMode,
	azureSupportsInstructionBreakpoints,
} from "../api/azure-openai-config.ts";
import { bedrockCacheProfile } from "../api/bedrock-converse-stream/model-match.ts";
import { getCompat as getResponsesCompat } from "../api/openai-responses/compat.ts";
import type { Api, Model, ProviderEnv } from "../types.ts";
import { CACHE_PROFILES, type CacheProfile } from "./cache-profile-data.ts";
import { cachesNothing, completionsCacheProfile, responsesCacheProfile } from "./cache-profile-resolve.ts";
import { servesNonAnthropicUpstream } from "./provider-profile.ts";

export {
	CACHE_PROFILES,
	type CacheLayout,
	type CacheProfile,
	countHistoryTurns,
	planCacheMarkers,
	type PromptCacheKeyRule,
} from "./cache-profile-data.ts";

/** The profile a request to `model` is built from: its mechanism, marker budget, lifetimes and key rule. */
export function resolveCacheProfile(model: Model<Api>, env?: ProviderEnv): CacheProfile {
	if (cachesNothing(model)) return CACHE_PROFILES.none;
	switch (model.api) {
		case "anthropic-messages":
			return servesNonAnthropicUpstream(model) ? CACHE_PROFILES.implicit : CACHE_PROFILES.anthropic;
		case "bedrock-converse-stream":
			return bedrockCacheProfile(model as Model<"bedrock-converse-stream">, env);
		case "openai-completions":
			return completionsCacheProfile(model as Model<"openai-completions">);
		case "openai-responses":
		case "openresponses": {
			// OpenResponses runs the Responses implementation unchanged (`api/openresponses.ts`). Instruction breakpoints
			// without explicit mode are Azure's (below).
			const compat = getResponsesCompat(model as Model<"openai-responses">);
			return responsesCacheProfile({ supportsExplicitPromptCacheMode: compat.supportsExplicitPromptCacheMode });
		}
		case "azure-openai-responses":
			return responsesCacheProfile({
				supportsExplicitPromptCacheMode: azureSupportsExplicitPromptCacheMode(model),
				supportsInstructionBreakpoints: azureSupportsInstructionBreakpoints(model),
			});
		case "mistral-conversations":
			return CACHE_PROFILES.mistralKey;
		case "google-generative-ai":
		case "google-vertex":
			return CACHE_PROFILES.implicit;
		default:
			return CACHE_PROFILES.none;
	}
}
