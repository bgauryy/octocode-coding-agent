import { getAnthropicCompat } from "../src/api/anthropic-messages/compat.ts";
import type { AnthropicCacheFacts } from "../src/api/anthropic-messages/plan-types.ts";
import { planModel } from "../src/model-planner.ts";
import type { CacheRetention, Model } from "../src/types.ts";
import { servesNonAnthropicUpstream } from "../src/utils/provider-profile.ts";

type Control = { type: "ephemeral"; ttl?: "1h" | "5m" };

/**
 * The controls the planner gives the instruction layer (a system prompt marker) and the history layer (a marker on the
 * last turn) of a request with one system message and one user turn: the layered lifetime rule, seen through its plan.
 */
export function layeredCacheControl(
	model: Model<"anthropic-messages">,
	requested: { history: CacheRetention; instructions: CacheRetention },
): { instructions?: Control; history?: Control } {
	const facts: AnthropicCacheFacts = {
		requested,
		nonAnthropicUpstream: servesNonAnthropicUpstream(model),
		supportsLongRetention: getAnthropicCompat(model).supportsLongCacheRetention,
		supportsToolCacheControl: true,
		hasInitialSystem: true,
		toolNames: [],
		messages: [
			{ role: "system", empty: false, markable: true },
			{ role: "user", empty: false, markable: true },
		],
	};
	const { marks } = planModel("anthropic-cache", facts);
	return {
		instructions: marks.find((mark) => mark.at.kind === "system")?.control,
		history: marks.find((mark) => mark.at.kind === "message")?.control,
	};
}
