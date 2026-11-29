import { QA_ROUND_CAP } from "@octocodeai/octocode-contracts/backlogs";
import type { ItemRun, ItemSpend, ItemStateSpan, SnapshotItem } from "@octocodeai/octocode-contracts/snapshot";
import { type BoardColumnKey, COLUMN_TITLES, cycleTime, inQa } from "./backlog.ts";
import { shownState } from "./hierarchy.ts";
import { ago, span } from "./format.ts";

/** How long an In progress card may sit before it is marked as aging. */
export const AGING_MS = 24 * 3_600_000;

/** A token count: `950`, `1.2k`, `12.3k`, `412k`, `1.3M`. */
export function compactTokens(count: number): string {
	const unit = (value: number, suffix: string) =>
		`${value < 100 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)}${suffix}`;
	if (count < 1_000) return String(Math.round(count));
	return count < 999_500 ? unit(count / 1_000, "k") : unit(count / 1_000_000, "M");
}

/** Dollars: `<$0.01` for a fraction of a cent, `$0.42`; `+` when a model without pricing added tokens counted as $0. */
export function money(cost: number, unpriced: boolean): string {
	return `${cost > 0 && cost < 0.005 ? "<$0.01" : `$${cost.toFixed(2)}`}${unpriced ? "+" : ""}`;
}

/** `12.3k tok · $0.42`. */
export const spendText = (spend: ItemSpend): string =>
	`${compactTokens(spend.fresh)} tok · ${money(spend.cost, spend.unpriced)}`;

const cachedShare = (spend: ItemSpend): number | undefined => {
	const read = spend.fresh + spend.cached;
	return read > 0 && spend.cached > 0 ? Math.round((spend.cached / read) * 100) : undefined;
};

/** `412k fresh tok (88% cached) · 63 req`. */
export function tokensText(spend: ItemSpend): string {
	const cached = cachedShare(spend);
	return `${compactTokens(spend.fresh)} fresh tok${cached ? ` (${cached}% cached)` : ""}${spend.requests ? ` · ${spend.requests} req` : ""}`;
}

/** What the compact figures mean, for a tooltip. */
export function spendTitle(spend: ItemSpend): string {
	const active = spend.activeMs > 0 ? ` About ${span(spend.activeMs)} of active work.` : "";
	const unpriced = spend.unpriced ? " Some requests used a model without a price; their tokens count as $0." : "";
	return `${tokensText(spend)}: fresh tokens are input, output and cache writes; cost at list prices.${active}${unpriced}`;
}

/** The column a card shows in: QA while its review runs, else its shown state. */
export function boardColumnOf(it: SnapshotItem, now: number): BoardColumnKey {
	return inQa(it, now) ? "qa" : shownState(it);
}

/** Steps done of those not dropped; undefined for an item without steps. */
export function stepProgress(it: SnapshotItem): { done: number; total: number } | undefined {
	if (it.progress) return it.progress.total > 0 ? it.progress : undefined;
	const steps = (it.tasks ?? []).filter((task) => task.state !== "dropped");
	return steps.length ? { done: steps.filter((task) => task.state === "done").length, total: steps.length } : undefined;
}

const IN_STATE: Record<BoardColumnKey, string> = {
	backlog: "in backlog",
	todo: "in to do",
	ongoing: "in progress",
	qa: "in QA",
	done: "done",
};

/** How long the card has been in its column: `2h in progress`, `6m in QA`, `done 3d ago`; aging past a day in progress. */
export function timeInState(it: SnapshotItem, now: number): { text: string; aging: boolean } | undefined {
	const column = boardColumnOf(it, now);
	const since =
		column === "qa"
			? it.review?.startedAt
			: (it.metrics?.since ?? (column === "ongoing" ? it.startedAt : column === "done" ? it.doneAt : undefined));
	if (since === undefined) return undefined;
	const text = column === "done" ? `done ${ago(now, since)}` : `${span(now - since)} ${IN_STATE[column]}`;
	return { text, aging: column === "ongoing" && now - since > AGING_MS };
}

/** `QA round 2/3` while a review runs; undefined before any. */
export const qaRoundText = (it: SnapshotItem): string | undefined =>
	it.review ? `QA round ${it.review.round}/${QA_ROUND_CAP}` : undefined;

/** Time spent in each column, from the state spans and the running review; a state never entered is absent. */
export function columnTimes(it: SnapshotItem, now: number): Map<BoardColumnKey, number> {
	const totals = new Map<BoardColumnKey, number>();
	for (const entry of it.metrics?.spans ?? []) {
		const state = entry.state as BoardColumnKey;
		if (!(state in COLUMN_TITLES)) continue;
		totals.set(state, (totals.get(state) ?? 0) + (entry.toAt ?? now) - entry.fromAt);
	}
	if (inQa(it, now) && it.review?.startedAt !== undefined) {
		// The review runs inside the open ongoing span: its time moves from ongoing to QA, never counted twice.
		const review = now - it.review.startedAt;
		totals.set("qa", review);
		const ongoing = totals.get("ongoing");
		if (ongoing !== undefined) totals.set("ongoing", Math.max(0, ongoing - review));
	}
	return totals;
}

/**
 * First claim to done, over every claim, with the number of claims; undefined before the item is done. Without recorded
 * state spans it falls back to the last claim's time (`startedAt` to `doneAt`), counted as one claim.
 */
export function leadTime(it: SnapshotItem): { ms: number; claims: number } | undefined {
	const spans: readonly ItemStateSpan[] = it.metrics?.spans ?? [];
	const claims = spans.filter((entry) => entry.state === "ongoing");
	const last = spans.at(-1);
	if (claims[0] && last?.state === "done" && last.fromAt >= claims[0].fromAt)
		return { ms: last.fromAt - claims[0].fromAt, claims: claims.length };
	const cycle = cycleTime(it);
	return cycle === undefined ? undefined : { ms: cycle, claims: 1 };
}

/** `running 14m` or `done 5m ago after 55m`. */
export function runStatus(run: ItemRun, now: number): string {
	return run.endedAt === undefined
		? `running ${span(now - run.startedAt)}`
		: `${run.endReason ?? "ended"} ${ago(now, run.endedAt)} after ${span(run.endedAt - run.startedAt)}`;
}
