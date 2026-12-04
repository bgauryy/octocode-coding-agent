/**
 * The facts the Gemini model policy decides from, as plain JSON: what the model entry and the options say, with nothing
 * the decision does not read. Which wire format a model uses (a level or a budget) and which Gemini 2.5 family it is
 * are decided here from its id (the catalog's naming rules); what the request then carries is decided by the planner
 * registered with `setModelPlanner` (Rust, in the app) and pinned by the fixtures under
 * `crates/octocode-core-ai/fixtures/plans/google/`.
 */
import type { Model, SimpleStreamOptions, ThinkingBudgets } from "../../types.ts";
import type { GoogleRequestFacts, GoogleThinkingDecision, GoogleThinkingFacts } from "./google-plan-types.ts";
import { usesGoogleThinkingLevel } from "./google-thinking-format.ts";

type GoogleModel = Model<"google-generative-ai" | "google-vertex">;

/** The default thinking budget of each level for a Gemini 2.5 family. */
const GOOGLE_BUDGETS_BY_FAMILY = {
	pro: { minimal: 128, low: 2048, medium: 8192, high: 32768 },
	"flash-lite": { minimal: 512, low: 2048, medium: 8192, high: 24576 },
	flash: { minimal: 128, low: 2048, medium: 8192, high: 24576 },
} as const satisfies Record<string, Required<ThinkingBudgets>>;

export function getGemini25Family(modelId: string): keyof typeof GOOGLE_BUDGETS_BY_FAMILY | undefined {
	const family = /2\.5-(pro|flash(?:-lite)?)(?![a-z])/.exec(modelId)?.[1];
	return family as keyof typeof GOOGLE_BUDGETS_BY_FAMILY | undefined;
}

const modelFacts = (model: GoogleModel) => ({
	provider: model.provider,
	id: model.id,
	reasoning: model.reasoning,
	...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
	usesThinkingLevel: usesGoogleThinkingLevel(model),
});

export function googleThinkingFacts(
	model: GoogleModel,
	options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
): GoogleThinkingFacts {
	const family = getGemini25Family(model.id);
	const budgets = Object.fromEntries(Object.entries(options?.thinkingBudgets ?? {}).filter(([, v]) => v !== undefined));
	return {
		model: { ...modelFacts(model), ...(family ? { familyBudgets: GOOGLE_BUDGETS_BY_FAMILY[family] } : {}) },
		...(options?.reasoning ? { reasoning: options.reasoning } : {}),
		...(Object.keys(budgets).length ? { thinkingBudgets: budgets } : {}),
	};
}

export function googleRequestFacts(
	model: GoogleModel,
	thinking: GoogleThinkingDecision | undefined,
): GoogleRequestFacts {
	return {
		model: modelFacts(model),
		...(thinking
			? {
					thinking: {
						enabled: thinking.enabled,
						...(thinking.budgetTokens === undefined ? {} : { budgetTokens: thinking.budgetTokens }),
						...(thinking.level ? { level: thinking.level } : {}),
					},
				}
			: {}),
	};
}
