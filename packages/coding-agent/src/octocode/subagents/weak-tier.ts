import type { Catalog } from "../../core/model-catalog/index-shape.ts";
import { type ConfiguredModels, settingKey } from "./configured-models.ts";
import { routeThinking, thinkingSuffix } from "../render/route-thinking.ts";
import {
	MODEL_TIERS,
	type ModelRef,
	type Refused,
	routedModel,
	routeModel,
	subagentThinking,
	supportedThinking,
	type TierBilling,
} from "./model.ts";
import type { AgentProfile } from "./profiles.ts";

/** A route that runs below the thinking level asked: which setting or profile, the model, and both levels. */
export interface WeakTier {
	/** `subagents.models.small`, or `profile researcher` for a profile that pins its own model. */
	origin: string;
	model: string;
	/** Every level asked of this route, in the order found. */
	asked: string[];
	applied: string;
	/** Who asked for `asked`: profiles, or `tasks that name no level` / `the setting` for the purpose itself. */
	askedBy: string[];
	/** Why the model cannot run `asked`: `has no reasoning` or `does not support medium`. */
	why: string;
	/** What would fix it, as one phrase. */
	fix: string;
}

interface Routing {
	available: readonly ModelRef[];
	parent: ModelRef | undefined;
	catalog: Catalog | undefined;
	refused: Refused;
	configured: ConfiguredModels;
	billing?: TierBilling | undefined;
}

/**
 * The `subagents.models` settings and profiles whose route resolves to a model that cannot run the level asked (no
 * reasoning while a level above `off` is asked, a level its map lacks), from the clamp a child's session applies
 * (`supportedThinking`). Levels that agree give nothing.
 */
export function weakTiers(routing: Routing, profiles: Iterable<AgentProfile>): WeakTier[] {
	const { available, parent, catalog, refused, configured, billing } = routing;
	const thinking = subagentThinking();
	const found = new Map<string, WeakTier>();
	const add = (origin: string, askedBy: string, route: ReturnType<typeof routeModel>, tier?: string) => {
		if ("error" in route || !route.model) return;
		const asked = routeThinking(route.model);
		const applied = routeThinking(supportedThinking(route.model, available));
		if (!asked || !applied || asked === applied) return;
		const base = route.model.slice(0, route.model.length - thinkingSuffix(route.model).length);
		const model = routedModel(route.model, available);
		const key = `${origin}\0${base}\0${applied}`;
		const known = found.get(key);
		if (known) {
			if (!known.asked.includes(asked)) {
				known.asked.push(asked);
				if (model?.reasoning) known.why = `does not support ${known.asked.join(" or ")}`;
			}
			if (!known.askedBy.includes(askedBy)) known.askedBy.push(askedBy);
			return;
		}
		const pinned = tier ? thinkingSuffix(configured[tier as keyof ConfiguredModels]) : "";
		found.set(key, {
			origin,
			model: base,
			asked: [asked],
			applied,
			askedBy: [askedBy],
			why: model?.reasoning ? `does not support ${asked}` : "has no reasoning",
			fix: [
				...(model?.reasoning ? [] : [`set \`reasoning: true\` for it in models.json`]),
				...(pinned && model?.reasoning ? [`remove the \`${pinned}\` suffix`] : []),
				origin.startsWith("profile ") ? "pin another model in the profile" : "choose another model for the setting",
			]
				.join(", ")
				.replace(/, ([^,]*)$/, ", or $1"),
		});
	};
	for (const tier of MODEL_TIERS) {
		if (!configured[tier]) continue;
		const route = routeModel({ preferred: tier, available, parent, catalog, refused, thinking, configured, billing });
		const own = thinkingSuffix(configured[tier]) ? "the setting" : "tasks that name no level";
		if ("setting" in route && route.setting) add(settingKey(tier), own, route, tier);
	}
	for (const profile of profiles) {
		if (!profile.model) continue;
		const route = routeModel({
			preferred: profile.model,
			available,
			parent,
			catalog,
			refused,
			thinking,
			configured,
			billing,
			noReasoningUpgrade: true,
		});
		const setting = "setting" in route ? route.setting : undefined;
		const tier = MODEL_TIERS.find((candidate) => settingKey(candidate) === setting);
		add(setting ?? `profile ${profile.name}`, `profile ${profile.name}`, route, tier);
	}
	return [...found.values()];
}

/** One warning line per weak route, for the listings and the session notice. */
export function weakTierLines(weak: readonly WeakTier[]): string[] {
	return weak.map(
		({ origin, model, asked, applied, askedBy, why, fix }) =>
			`${origin} runs ${model} at ${applied}, not ${asked.join(" or ")} (asked by ${askedBy.join(", ")}): it ${why}. Fix: ${fix}.`,
	);
}
