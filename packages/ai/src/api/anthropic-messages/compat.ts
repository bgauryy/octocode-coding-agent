import type { Model } from "../../types.ts";
import { rejectsAnthropicTemperature } from "../../utils/model-family.ts";
import { profileCacheFacts } from "../../utils/provider-profile.ts";

/**
 * The 1h tier follows `compat.supportsLongCacheRetention` when a model sets it (catalog entries for hosts that differ
 * from the default, or a custom provider). Otherwise it is host-bound, not model-bound: the provider
 * profile's `longRetention` fact says (Anthropic's API, OpenCode, OpenRouter's Claude models), so a model moved to another baseUrl falls
 * back to the 5-minute tier.
 */
export function getAnthropicCompat(model: Model<"anthropic-messages">) {
	const cache = profileCacheFacts(model);
	const long = cache.longRetention;
	const affinity = cache.sessionAffinity;
	return {
		supportsEagerToolInputStreaming: model.compat?.supportsEagerToolInputStreaming ?? true,
		supportsLongCacheRetention:
			model.compat?.supportsLongCacheRetention ??
			(long === true || (typeof long === "object" && long.modelPrefixes.some((prefix) => model.id.startsWith(prefix)))),
		sendSessionAffinityHeaders: model.compat?.sendSessionAffinityHeaders ?? affinity !== undefined,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? affinity,
		supportsCacheControlOnTools: model.compat?.supportsCacheControlOnTools ?? true,
		supportsTemperature: model.compat?.supportsTemperature ?? !rejectsAnthropicTemperature(model.id),
		allowEmptySignature: model.compat?.allowEmptySignature ?? false,
		supportsStrictTools: model.compat?.supportsStrictTools ?? false,
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? false,
		supportsMidConvoToolChanges: model.compat?.supportsMidConvoToolChanges ?? false,
	};
}
