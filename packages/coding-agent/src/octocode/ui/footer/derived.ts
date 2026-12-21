import { CHIPS } from "../../permission/mode.ts";
import { cachedPercent } from "../../shared/format.ts";
import { totalTokens } from "../../shared/team-spend.ts";
import { alarmPercent, type SigmaRun, sigmaRuns } from "./parts.ts";
import type { FooterState } from "./state.ts";

/**
 * What the terminal client draws of the footer without computing it: the context alarm point, the cached share, the
 * `Σ` runs and the permission chip's short form and tone. The Node footer reads the same functions, so the two never
 * differ.
 */
export interface FooterDerived {
	contextAlarmAt?: number;
	cachedPercent?: number;
	sigma?: SigmaRun[];
	chip?: { short: string; tone: "accent" | "muted" | "warning" };
}

export function footerDerived(
	state: Pick<FooterState, "usage" | "context" | "planBilled" | "reported" | "live" | "chip">,
): FooterDerived {
	const totals = totalTokens(state.usage, state.live ?? [], state.reported ?? new Set());
	const rate = totals.cacheRead > 0 ? cachedPercent(totals.cacheRead, totals.input) : undefined;
	const sigma = sigmaRuns(state);
	return {
		...(state.context ? { contextAlarmAt: alarmPercent(state.context) } : {}),
		...(rate === undefined ? {} : { cachedPercent: rate }),
		...(sigma.length > 0 ? { sigma } : {}),
		...(state.chip ? { chip: { short: CHIPS[state.chip.mode].short, tone: CHIPS[state.chip.mode].color } } : {}),
	};
}
