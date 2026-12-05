/**
 * The input matrix of the Gemini model-policy fixtures: every case is the facts one decision reads, taken from the real
 * extraction functions on the catalog's Google and Vertex models, plus synthetic models for the edge cases (a mapping
 * the API does not know, a numeric or unreadable `off` mapping, a model that cannot turn thinking off). The Rust test
 * reads the same facts from the fixture lines under `crates/octocode-core-ai/fixtures/plans/google/`.
 */
import { googleRequestFacts, googleThinkingFacts } from "../../src/api/ai-sdk/google-facts.ts";
import type {
	GoogleRequestFacts,
	GoogleThinkingDecision,
	GoogleThinkingFacts,
} from "../../src/api/ai-sdk/google-plan-types.ts";
import { pinnedCatalog } from "./pinned-catalog.ts";
import type { Model, ThinkingBudgets, ThinkingLevel } from "../../src/types.ts";
import type { PlanCase } from "./anthropic-plan-cases.ts";

type GoogleModel = Model<"google-generative-ai" | "google-vertex">;

const pinned = pinnedCatalog("google-plan-catalog.json", (all) =>
	all.filter((m) => m.provider === "google" || m.provider === "google-vertex"),
);
const flash = pinned.model("google", "gemini-3.8-flash") as GoogleModel;
const budgetFlash = pinned.model("google", "gemini-2.5-flash") as GoogleModel;
const withMap = (base: GoogleModel, thinkingLevelMap: Record<string, string | null> | undefined): GoogleModel => ({
	...base,
	thinkingLevelMap: thinkingLevelMap,
});

/** Every Google and Vertex model of the catalog, and synthetic ones for the mappings the catalog has none of. */
export function googleModels(): [string, GoogleModel][] {
	const catalog = (pinned.models() as GoogleModel[]).map((m): [string, GoogleModel] => [`${m.provider}/${m.id}`, m]);
	return [
		...catalog,
		["synthetic not reasoning", { ...flash, reasoning: false }],
		["synthetic level model, no map", withMap(flash, undefined)],
		["synthetic level model, unknown mapping", withMap(flash, { high: "bogus" })],
		["synthetic level model, odd mapping", withMap(flash, { high: "XHIGH", low: "Minimal", medium: null })],
		["synthetic level model, max mapped", withMap(flash, { max: "high", xhigh: "xhigh" })],
		["synthetic level model, off is a level", withMap(flash, { off: "minimal" })],
		["synthetic level model, off bogus", withMap(flash, { off: "bogus" })],
		["synthetic level model, no off", withMap(flash, { off: null })],
		[
			"synthetic level model, nothing supported",
			withMap(flash, { minimal: null, low: null, medium: null, high: null, off: null }),
		],
		["synthetic budget model, no map", withMap(budgetFlash, undefined)],
		["synthetic budget model, off 128", withMap(budgetFlash, { off: "128" })],
		["synthetic budget model, off 0", withMap(budgetFlash, { off: "0" })],
		["synthetic budget model, off empty", withMap(budgetFlash, { off: "" })],
		["synthetic budget model, off hex", withMap(budgetFlash, { off: "0x10" })],
		["synthetic budget model, off negative", withMap(budgetFlash, { off: "-5" })],
		["synthetic budget model, off fraction", withMap(budgetFlash, { off: "1.5" })],
		["synthetic budget model, off exponent", withMap(budgetFlash, { off: "1e3" })],
		["synthetic budget model, off words", withMap(budgetFlash, { off: "none" })],
		["synthetic budget model, off padded", withMap(budgetFlash, { off: " 7 " })],
		["synthetic budget model, off null", withMap(budgetFlash, { off: null })],
		["synthetic budget model, high mapped", withMap(budgetFlash, { high: "medium", xhigh: "high" })],
		["synthetic budget model, high unknown", withMap(budgetFlash, { high: "bogus" })],
		["synthetic budget model, high null", withMap(budgetFlash, { high: null })],
		["synthetic unknown family", { ...budgetFlash, id: "gemini-2.0-flash" }],
		["synthetic pro-latest budget", { ...budgetFlash, id: "gemini-2.5-pro-exp" }],
		["synthetic flash-lite budget", { ...budgetFlash, id: "gemini-2.5-flash-lite-preview" }],
	];
}

const LEVELS: (ThinkingLevel | undefined)[] = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"];
const BUDGETS: [string, ThinkingBudgets | undefined][] = [
	["default budgets", undefined],
	["custom budgets", { low: 3000, medium: 1, high: 50_000 }],
	["partial budgets", { high: 100 }],
];

export function thinkingCases(): PlanCase<GoogleThinkingFacts>[] {
	const cases: PlanCase<GoogleThinkingFacts>[] = [];
	for (const [label, model] of googleModels())
		for (const level of LEVELS)
			for (const [budgetLabel, thinkingBudgets] of BUDGETS) {
				if (!level && thinkingBudgets) continue;
				const options = { reasoning: level, thinkingBudgets };
				cases.push({
					name: `${label} | ${level ?? "no reasoning"} | ${budgetLabel}`,
					facts: googleThinkingFacts(model, options),
					source: () => ({ model, options }),
				});
			}
	return cases;
}

const DECISIONS: (GoogleThinkingDecision | undefined)[] = [
	undefined,
	{ enabled: false },
	{ enabled: true },
	{ enabled: true, level: "MINIMAL" },
	{ enabled: true, level: "HIGH" },
	{ enabled: true, level: "XHIGH" },
	{ enabled: true, level: "THINKING_LEVEL_UNSPECIFIED" },
	{ enabled: true, budgetTokens: -1 },
	{ enabled: true, budgetTokens: 0 },
	{ enabled: true, budgetTokens: 1234 },
];

export function requestCases(): PlanCase<GoogleRequestFacts>[] {
	const cases: PlanCase<GoogleRequestFacts>[] = [];
	for (const [label, model] of googleModels())
		for (const thinking of DECISIONS)
			cases.push({
				name: `${label} | ${thinking ? JSON.stringify(thinking) : "no thinking"}`,
				facts: googleRequestFacts(model, thinking),
				source: () => ({ model, thinking }),
			});
	return cases;
}

export const GOOGLE_KINDS = {
	"google-thinking": thinkingCases,
	"google-request": requestCases,
} as const;
