import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import type { AgentRun, ItemUsageFigures, StateSpan } from "../../../../db/src/api.ts";
import { cachedPercent, formatAgo, formatCost, formatSpan, formatTokens } from "../shared/format.ts";
import type { ItemMetrics } from "./metrics.ts";
import { stepsCell } from "./progress-bar.ts";

/** `$0.296` under a dollar, `$1.24` above; `+` when part of it came from a model without pricing. */
export const runMoney = (cost: number, unpriced: boolean): string =>
	`$${cost.toFixed(cost < 1 ? 3 : 2)}${unpriced ? "+" : ""}`;

/** Time in each state, current first then the flow's order, with the claim-to-done lead time. */
export function timeLine(
	spans: readonly StateSpan[],
	now: number,
	activeMs: number,
	qaSince?: number,
): string | undefined {
	if (spans.length === 0) return undefined;
	const totals = new Map<string, number>();
	for (const span of spans) totals.set(span.state, (totals.get(span.state) ?? 0) + (span.toAt ?? now) - span.fromAt);
	const current = spans.at(-1)!.state;
	const order = [current, ...["ongoing", "todo", "backlog", "done"].filter((state) => state !== current)];
	const parts = order
		.filter((state) => totals.has(state) && (state !== "done" || state === current))
		.map((state) => {
			const active = state === "ongoing" && activeMs > 0 ? ` (active ${formatSpan(activeMs)})` : "";
			const label = state === "done" ? "done for" : state;
			return `${label} ${formatSpan(totals.get(state)!)}${active}`;
		});
	if (qaSince !== undefined) parts.push(`QA ${formatSpan(now - qaSince)}`);
	const ongoing = spans.filter((span) => span.state === "ongoing");
	const done = current === "done" ? spans.at(-1) : undefined;
	if (ongoing[0] && done && done.fromAt >= ongoing[0].fromAt) {
		const claims = ongoing.length > 1 ? ` (${ongoing.length} claims)` : "";
		parts.push(`lead ${formatSpan(done.fromAt - ongoing[0].fromAt)}${claims}`);
	}
	return `Time: ${parts.join(" · ")}`;
}

/** `412k fresh tok (88% cached) · 63 req`: fresh tokens (input, output, cache writes) and the share read from cache. */
export function tokensText(usage: ItemUsageFigures): string {
	const fresh = usage.input + usage.output + usage.cacheWrite;
	const cached = cachedPercent(usage.cacheRead, usage.input + usage.cacheRead + usage.cacheWrite);
	const req = usage.requests ? ` · ${usage.requests} req` : "";
	return `${formatTokens(fresh)} fresh tok${cached ? ` (${cached}% cached)` : ""}${req}`;
}

/** Exact spend booked to the item, then the shared upper bound: `Spend: ≈$1.24 · 412k fresh tok … · + up to ≈$0.40 shared`. */
export function spendLine(metrics: Pick<ItemMetrics, "usage" | "shared">): string | undefined {
	const { usage, shared } = metrics;
	if (!usage && !shared) return undefined;
	const parts = usage
		? [formatCost({ cost: usage.cost, unpriced: usage.unpriced > 0 }) || "$0", tokensText(usage)]
		: ["$0 booked"];
	if (shared) parts.push(`+ up to ${formatCost({ cost: shared, unpriced: false })} shared`);
	return `Spend: ${parts.join(" · ")}`;
}

/** The detail's metric lines: time, spend and steps; none for an item with nothing recorded. */
export function metricsLines(metrics: ItemMetrics, now: number, qaSince?: number): string[] {
	const steps = stepsCell(metrics.tally);
	return [
		timeLine(metrics.spans, now, metrics.usage?.activeMs ?? 0, qaSince),
		spendLine(metrics),
		steps ? `Steps: ${steps}` : undefined,
	].filter((line): line is string => line !== undefined);
}

/**
 * One run: who, how long (`running 14m`, `done 5m ago after 22m`), its outcome and cost (`live` while open), and when it
 * also worked on other items, the part booked to this one (`$0.120 here`).
 */
export function runLine(run: AgentRun, now: number, here?: ItemUsageFigures): string {
	const state =
		run.endedAt === undefined
			? `running ${formatSpan(now - run.startedAt)}`
			: `${run.endReason ?? "ended"} ${formatAgo(now - run.endedAt)} after ${formatSpan(run.endedAt - run.startedAt)}`;
	const outcome = run.outcome ? ` · ${run.outcome}` : "";
	const cost = `${runMoney(run.cost, run.unpriced)}${run.live ? " live" : ""}`;
	const share =
		here && Math.abs(here.cost - run.cost) > 0.0005 ? ` (${runMoney(here.cost, here.unpriced > 0)} here)` : "";
	return `- ${visibleControls(run.agentId)} (${run.profile ?? run.kind}) ${state}${outcome} · ${cost}${share}`;
}
