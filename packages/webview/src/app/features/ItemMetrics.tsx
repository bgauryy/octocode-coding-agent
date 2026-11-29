import { type ItemSpend, type SnapshotItem, STATES } from "@octocodeai/octocode-contracts/snapshot";
import { useId } from "react";
import { type BoardColumnKey, boardColumns, COLUMN_TITLES, inQa } from "../model/backlog.ts";
import { span } from "../model/format.ts";
import {
	columnTimes,
	compactTokens,
	money,
	qaRoundText,
	runStatus,
	spendText,
	spendTitle,
	stepProgress,
	timeInState,
	tokensText,
} from "../model/metrics.ts";
import { Badge, cx, Section } from "../ui/primitives.tsx";

const FLOW: readonly BoardColumnKey[] = boardColumns(STATES);

/** The quick badge and the QA state: the running round with the last verdict, or the verdict that sent it back. */
export function ItemBadges({ item: it, now }: { item: SnapshotItem; now: number }) {
	const verdict = it.review?.verdict;
	const passed = verdict?.toLowerCase() === "ready";
	return (
		<>
			{it.size === "quick" && (
				<Badge tone="accent" title="Small work: done in one step, no claim needed">
					quick
				</Badge>
			)}
			{inQa(it, now) ? (
				<>
					<Badge tone="warning" title="An independent review runs now">
						{qaRoundText(it)}
					</Badge>
					{verdict && <span className="muted qa-verdict">Last verdict: {verdict}</span>}
				</>
			) : (
				verdict &&
				it.state === "ongoing" && (
					<Badge tone={passed ? "success" : "danger"} title={`${qaRoundText(it)}: ${verdict}`}>
						QA: {verdict.toLowerCase()}
					</Badge>
				)
			)}
		</>
	);
}

/** A thin bar and `3/5`: the steps done of those not dropped. */
export function StepProgress({ item }: { item: SnapshotItem }) {
	const steps = stepProgress(item);
	if (!steps) return null;
	return (
		<span className="step-progress" title={`${steps.done} of ${steps.total} steps done`}>
			<progress className="step-bar" aria-label="Steps done" max={steps.total} value={steps.done} />
			<span>
				{steps.done}/{steps.total}
			</span>
		</span>
	);
}

/** The card's footer: steps, time in its column and the spend booked to it; nothing when none is known. */
export function CardFigures({ item, now }: { item: SnapshotItem; now: number }) {
	const time = timeInState(item, now);
	const spend = item.metrics?.spend;
	if (!stepProgress(item) && !time && !spend) return null;
	return (
		<div className="card-figures">
			<StepProgress item={item} />
			{time && (
				<span
					className={cx("card-time", time.aging && "is-aging")}
					title={time.aging ? "In progress for over a day" : "Time in this column"}
				>
					{time.text}
				</span>
			)}
			{spend && (
				<span className="card-spend" title={spendTitle(spend)}>
					{spendText(spend)}
				</span>
			)}
		</div>
	);
}

function SpendTable({ label, rows }: { label: string; rows: readonly [string, ItemSpend][] }) {
	return (
		<table className="metrics-table" aria-label={label}>
			<thead>
				<tr>
					<th scope="col">Session</th>
					<th scope="col">Tokens</th>
					<th scope="col">Active</th>
					<th scope="col">Cost</th>
				</tr>
			</thead>
			<tbody>
				{rows.map(([key, spend]) => (
					<tr key={key}>
						<td>
							<code>{key}</code>
						</td>
						<td title={tokensText(spend)}>{compactTokens(spend.fresh)}</td>
						<td>{spend.activeMs > 0 ? span(spend.activeMs) : "–"}</td>
						<td>{money(spend.cost, spend.unpriced)}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** Time per state as a stacked bar and a list, the exact spend, the shared upper bound and the spend per session. */
export function TimeAndSpend({ item, now }: { item: SnapshotItem; now: number }) {
	const id = useId();
	const metrics = item.metrics;
	const times = columnTimes(item, now);
	const spend = metrics?.spend;
	if (!times.size && !spend && !metrics?.shared) return null;
	const total = [...times.values()].reduce((sum, ms) => sum + ms, 0);
	const order = FLOW.filter((state) => times.has(state));
	const sessions = Object.entries(metrics?.bySession ?? {}).sort((a, b) => b[1].cost - a[1].cost);
	return (
		<section className="section time-and-spend" aria-labelledby={id}>
			<h3 id={id} className="section-title">
				Time and spend
			</h3>
			{total > 0 && (
				<div className="span-bar" aria-hidden="true">
					{order.map((state) => (
						<span
							key={state}
							className={`state-${state}`}
							style={{ flexGrow: times.get(state)! / total }}
							title={`${COLUMN_TITLES[state]} ${span(times.get(state)!)}`}
						/>
					))}
				</div>
			)}
			{order.length > 0 && (
				<ul className="span-legend" aria-label="Time per state">
					{order.map((state) => (
						<li key={state} className={`state-${state}`}>
							<span className="span-swatch" aria-hidden="true" />
							<span>{COLUMN_TITLES[state]}</span> {span(times.get(state)!)}
							{state === "ongoing" && spend && spend.activeMs > 0 && (
								<span className="muted"> (active {span(spend.activeMs)})</span>
							)}
						</li>
					))}
				</ul>
			)}
			{(spend || metrics?.shared) && (
				<p className="spend-line">
					{spend ? (
						<span title={spendTitle(spend)}>
							{money(spend.cost, spend.unpriced)} · {tokensText(spend)}
						</span>
					) : (
						<span>$0 booked</span>
					)}
					{metrics?.shared ? (
						<>
							{" "}
							<span
								className="muted"
								title="Spend of sessions that held this item with others, not booked to any one of them: this item's share is between $0 and this amount."
							>
								{`+ up to ${money(metrics.shared, false)} shared`}
							</span>
						</>
					) : null}
				</p>
			)}
			{sessions.length > 0 && <SpendTable label="Spend per session" rows={sessions} />}
		</section>
	);
}

/** The agent runs that worked on the item, newest first: an open run's cost is its live counter. */
export function Runs({ item, now }: { item: SnapshotItem; now: number }) {
	const runs = item.metrics?.runs ?? [];
	if (!runs.length) return null;
	return (
		<Section title="Runs" count={runs.length}>
			<table className="metrics-table" aria-label="Runs">
				<thead>
					<tr>
						<th scope="col">Agent</th>
						<th scope="col">Profile</th>
						<th scope="col">Status</th>
						<th scope="col">Tokens</th>
						<th scope="col">Cost</th>
					</tr>
				</thead>
				<tbody>
					{runs.map((run) => (
						<tr key={`${run.agentId}:${run.startedAt}`}>
							<td>
								<code>{run.agentId}</code>
							</td>
							<td>{run.profile ?? "–"}</td>
							<td>
								{runStatus(run, now)}
								{run.outcome ? <span className="muted"> · {run.outcome}</span> : null}
							</td>
							<td>{compactTokens(run.fresh)}</td>
							<td>
								{money(run.cost, run.unpriced)}
								{run.live ? " live" : ""}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</Section>
	);
}

/** A task's active time, tokens and cost: `22m active · 22k tok · $0.31`. */
export function taskSpendText(spend: ItemSpend): string {
	const active = spend.activeMs > 0 ? `${span(spend.activeMs)} active · ` : "";
	return `${active}${spendText(spend)}`;
}
