/** Scoring helpers: rank of the first gold id per query, hit@k, MRR and latency, grouped, printed and checked against floors. */

export interface Outcome {
	query: string;
	class: string;
	store: string;
	/** 1-based rank of the first gold id in the store's reply; null when none was returned. */
	rank: number | null;
	ms: number;
}

export interface Metrics {
	n: number;
	hit1: number;
	hit5: number;
	hit10: number;
	mrr: number;
	p50ms: number;
	p95ms: number;
}

/** Quality numbers a floor may bound; latency is reported, not gated. */
export const QUALITY = ["hit1", "hit5", "hit10", "mrr"] as const;
export type Floors = Record<string, Partial<Record<(typeof QUALITY)[number], number>>>;

/** The 1-based position of the first of `gold` in `returned`, or null. */
export function rankOf(returned: readonly string[], gold: readonly string[]): number | null {
	const at = returned.findIndex((id) => gold.includes(id));
	return at < 0 ? null : at + 1;
}

/** The 1-based position by which every one of `gold` has been returned, or null when any is missing (cross-store recall). */
export function coverRank(returned: readonly string[], gold: readonly string[]): number | null {
	const at = gold.map((id) => returned.indexOf(id));
	return at.length === 0 || at.some((position) => position < 0) ? null : Math.max(...at) + 1;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;
const percentile = (sorted: number[], p: number): number =>
	sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

export function metricsOf(outcomes: readonly Outcome[]): Metrics {
	const n = outcomes.length;
	const share = (test: (rank: number) => boolean): number =>
		n === 0 ? 0 : round(outcomes.filter((o) => o.rank !== null && test(o.rank)).length / n);
	const ms = outcomes.map((o) => o.ms).sort((a, b) => a - b);
	return {
		n,
		hit1: share((rank) => rank <= 1),
		hit5: share((rank) => rank <= 5),
		hit10: share((rank) => rank <= 10),
		mrr: n === 0 ? 0 : round(outcomes.reduce((sum, o) => sum + (o.rank ? 1 / o.rank : 0), 0) / n),
		p50ms: round(percentile(ms, 0.5)),
		p95ms: round(percentile(ms, 0.95)),
	};
}

/** Metrics for each store (`store`) and each store and query class (`store/class`). */
export function groupMetrics(outcomes: readonly Outcome[]): Record<string, Metrics> {
	const groups = new Map<string, Outcome[]>();
	const add = (key: string, outcome: Outcome) => groups.set(key, [...(groups.get(key) ?? []), outcome]);
	for (const outcome of outcomes) {
		add(outcome.store, outcome);
		add(`${outcome.store}/${outcome.class}`, outcome);
	}
	return Object.fromEntries(
		[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, list]) => [key, metricsOf(list)]),
	);
}

export function formatTable(metrics: Record<string, Metrics>): string {
	const head = ["group", "n", "hit@1", "hit@5", "hit@10", "MRR", "p50ms", "p95ms"];
	const rows = Object.entries(metrics).map(([key, m]) =>
		[key, m.n, m.hit1, m.hit5, m.hit10, m.mrr, m.p50ms, m.p95ms].map(String),
	);
	const widths = head.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i].length)));
	const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
	return [line(head), ...rows.map(line)].join("\n");
}

/** Floors that `metrics` falls below, or whose group no longer exists. Empty when every floor holds. */
export function belowFloors(metrics: Record<string, Metrics>, floors: Floors): string[] {
	const failures: string[] = [];
	for (const [key, floor] of Object.entries(floors)) {
		const got = metrics[key];
		if (!got) {
			failures.push(`${key}: no queries ran for a group with a floor`);
			continue;
		}
		for (const name of QUALITY) {
			const min = floor[name];
			if (min !== undefined && got[name] + 1e-9 < min) failures.push(`${key} ${name}: ${got[name]} < floor ${min}`);
		}
	}
	return failures;
}

/** Floors equal to the current quality numbers (the baseline later phases must not drop below). */
export function floorsFrom(metrics: Record<string, Metrics>): Floors {
	return Object.fromEntries(
		Object.entries(metrics).map(([key, m]) => [key, Object.fromEntries(QUALITY.map((name) => [name, m[name]]))]),
	);
}
