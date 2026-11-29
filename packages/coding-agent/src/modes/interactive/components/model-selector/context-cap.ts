import type { Model } from "@octocodeai/octocode-ai";

/** The window direct OpenAI long-context models are held to, so requests stay in the cheaper price tier. */
const OPENAI_CAPPED_WINDOW = 272_000;

/**
 * Why a direct OpenAI model's window is smaller than the vendor's 1.05M, and how to raise it; undefined for any other
 * model. A model counts as capped when it sits at the 272K window and carries a price tier above it.
 */
export function contextCapNote(model: Model<any>): string | undefined {
	if (model.provider !== "openai" || model.contextWindow !== OPENAI_CAPPED_WINDOW) return undefined;
	if (!model.cost.tiers?.some((tier) => tier.inputTokensAbove === OPENAI_CAPPED_WINDOW)) return undefined;
	return "Context is capped at 272K for the price tier; raise it to 1.05M with contextWindow 1050000 in modelOverrides (models.json), at the higher tier price above 272K.";
}
