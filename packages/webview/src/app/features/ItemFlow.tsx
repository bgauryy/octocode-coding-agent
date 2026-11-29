import { type SnapshotItem, STATES } from "@octocodeai/octocode-contracts/snapshot";
import { boardColumns, COLUMN_TITLES } from "../model/backlog.ts";
import { span } from "../model/format.ts";
import { boardColumnOf, columnTimes } from "../model/metrics.ts";

const STAGES = boardColumns(STATES);

/**
 * Current stage from the snapshot, not a claim that every preceding stage was visited; under each stage the time the item
 * spent in it, when recorded.
 */
export function ItemFlow({ item, now = item.updatedAt }: { item: SnapshotItem; now?: number }) {
	const state = boardColumnOf(item, now);
	const times = columnTimes(item, now);
	return (
		<section className="item-flow" aria-label="Work flow">
			<ol>
				{STAGES.map((stage, index) => (
					<li key={stage} aria-current={!item.closed && stage === state ? "step" : undefined}>
						<span aria-hidden="true">{index + 1}</span>
						{COLUMN_TITLES[stage]}
						{times.has(stage) && stage !== "done" && (
							<small className="item-flow-time">{span(times.get(stage)!)}</small>
						)}
					</li>
				))}
			</ol>
			{item.closed ? (
				<p>Closed: {item.closed.text}</p>
			) : (
				<p>
					Current: {COLUMN_TITLES[state]}.{" "}
					{item.blockedBy?.length
						? `Waiting for ${item.blockedBy.join(", ")}.`
						: item.assignee
							? `Owner: ${item.assignee}.`
							: "No owner assigned."}
				</p>
			)}
			{item.queuedBy && !item.closed && (
				<p className="item-flow-pending" data-pending="true">
					{item.blockedBy?.length ? `${item.blockedBy.join(", ")} → ${item.ref}` : item.ref} (pending): queued for{" "}
					{item.queuedBy}
				</p>
			)}
		</section>
	);
}
