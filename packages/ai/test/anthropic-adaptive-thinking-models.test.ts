import { describe, expect, it } from "vitest";
import { getBuiltinModels, getBuiltinProviders } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

/** Families that always use adaptive thinking on Anthropic Messages, whichever hosting provider lists them. */
const ADAPTIVE_FAMILY = /(opus[-.](4[-.][678]|5)|sonnet[-.]4[-.]6|sonnet[-.]5|haiku[-.]5[-.]5|fable[-.]5|mythos[-.]5)/;
// Regression for #9323: Fireworks uses catalog effort metadata and verified fallbacks, not a fixed set of names.
// #11121: MiniMax models with catalog effort levels require adaptive thinking.
const CATALOG_EFFORT_PROVIDERS = ["fireworks/", "minimax/", "minimax-cn/"];

function getAllModels(): Model<Api>[] {
	return getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider) as Model<Api>[]);
}

describe("Anthropic adaptive thinking model metadata", () => {
	it("flags every Anthropic Messages model of an adaptive family, whatever else the catalog holds", () => {
		const models = getAllModels().filter(
			(model): model is Model<"anthropic-messages"> => model.api === "anthropic-messages",
		);
		const unflagged = models
			.filter((model) => ADAPTIVE_FAMILY.test(`${model.provider}/${model.id}`))
			.filter((model) => model.compat?.forceAdaptiveThinking !== true)
			.map((model) => `${model.provider}/${model.id}`);
		expect(unflagged).toEqual([]);
	});

	it("flags only adaptive families or catalog-effort providers", () => {
		const flagged = getAllModels()
			.filter((model): model is Model<"anthropic-messages"> => model.api === "anthropic-messages")
			.filter((model) => model.compat?.forceAdaptiveThinking === true)
			.map((model) => `${model.provider}/${model.id}`);
		expect(
			flagged.filter(
				(id) => !CATALOG_EFFORT_PROVIDERS.some((prefix) => id.startsWith(prefix)) && !ADAPTIVE_FAMILY.test(id),
			),
		).toEqual([]);
	});
});
