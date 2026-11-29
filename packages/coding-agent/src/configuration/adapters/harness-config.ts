import { builtinHarness } from "../../octocode/shared/harness-document.ts";
import { effectiveHarness } from "../../octocode/harness-config/layers.ts";
import { harnessPath, readScope } from "../../octocode/harness-config/store.ts";
import { nameOf, refused } from "../result.ts";
import type { ConfigAdapter, ConfigContext, ConfigEntry, ConfigOp } from "../types.ts";
import { applyDocument, previewDocument, type DocumentTarget } from "./harness-write.ts";

type Section = "toolSets" | "general";
const SECTIONS: readonly Section[] = ["toolSets", "general"];

function targetOf(op: ConfigOp): DocumentTarget | undefined {
	const [section, key, ...rest] = nameOf(op.id).split(".");
	if (!SECTIONS.includes(section as Section) || !key || rest.length > 0) return undefined;
	return { kind: "field", section, key };
}

function unknownField(op: ConfigOp) {
	return refused(op, `Unknown harness setting "${nameOf(op.id)}"; use toolSets.<name> or general.<name>.`);
}

/** `harness-config:<section>.<key>`: the tool sets and general defaults of the scoped `harness.json` documents. */
export const harnessConfigAdapter: ConfigAdapter = {
	kinds: ["harness-config"],
	async list(ctx: ConfigContext) {
		const effective = effectiveHarness(ctx);
		const builtin = builtinHarness();
		const held = (scope: "global" | "project") => readScope(harnessPath(ctx, scope)).document;
		return SECTIONS.flatMap((section) =>
			Object.entries(effective[section]).map(([key, value]): ConfigEntry => {
				const own = (scope: "global" | "project") =>
					(held(scope)[section] as Record<string, unknown> | undefined)?.[key];
				const scopes = Object.fromEntries(
					(["global", "project"] as const).flatMap((scope) => (own(scope) === undefined ? [] : [[scope, own(scope)]])),
				);
				return {
					id: `harness-config:${section}.${key}`,
					kind: "harness-config",
					label: `${section}.${key}`,
					valueType: { type: "json" },
					value,
					scopes,
					setBy: scopes.project !== undefined ? "project" : scopes.global !== undefined ? "global" : "default",
					default: (builtin[section] as Record<string, unknown>)[key],
					appliesWhen: "next-session",
				};
			}),
		);
	},
	async preview(op, ctx) {
		const target = targetOf(op);
		return target ? previewDocument(op, ctx, target) : unknownField(op);
	},
	async apply(op, ctx) {
		const target = targetOf(op);
		return target ? applyDocument(op, ctx, target) : unknownField(op);
	},
};
