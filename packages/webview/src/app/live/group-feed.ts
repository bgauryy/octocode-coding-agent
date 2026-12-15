import { isReadOnlyToolDisplayKind } from "@octocodeai/octocode-contracts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import type { WorkspaceEvent } from "@octocodeai/octocode-contracts/workspace";
import type { FeedEvent } from "@octocodeai/octocode-projections";

const FAILED_STATUSES = ["failed", "error", "blocked"];

export const isToolEvent = (event: WorkspaceEvent): boolean => event.type.startsWith("tool.");
const isNotRun = (event: WorkspaceEvent) => asRecord(event.details).status === "not_run";
const isFailed = (event: WorkspaceEvent) =>
	event.outcome === "failed" || FAILED_STATUSES.includes(String(asRecord(event.details).status));

export type FeedEntry =
	| { kind: "event"; event: WorkspaceEvent }
	| { kind: "tools"; id: number; events: WorkspaceEvent[]; summary: ToolSummary };

interface ToolSummary {
	total: number;
	running: number;
	failed: number;
	done: number;
	notRun: number;
	/** Set on a run of read-only calls (read, search, fetch) shown as one exploration. */
	batchKind?: "explore";
	/** The summed duration of the calls that report one, on an exploration. */
	durationMs?: number;
}

/**
 * A completed or running call that only reads, by the kind its display states: no failure, no wait for the user,
 * not a call that never ran. Failures and waits stay out of a batch so they remain visible.
 */
function isReadOnlyBatchable(event: FeedEvent): boolean {
	if (!isToolEvent(event)) return false;
	const display = event.tool?.display;
	if (!isReadOnlyToolDisplayKind(display?.kind)) return false;
	if (isFailed(event) || isNotRun(event) || event.tool?.notRun || event.tool?.status === "failed") return false;
	return display.state !== "waiting" && display.state !== "failed" && display.state !== "stopped";
}

function summarize(run: readonly FeedEvent[]): ToolSummary {
	const running = run.filter((event) => event.type === "tool.start" || event.tool?.status === "running").length;
	return {
		total: run.length,
		running,
		failed: run.filter(isFailed).length,
		done: run.length - running,
		notRun: run.filter(isNotRun).length,
	};
}

function exploreSummary(run: readonly FeedEvent[]): ToolSummary {
	const durationMs = run.reduce((sum, event) => sum + (event.tool?.durationMs ?? 0), 0);
	return { ...summarize(run), batchKind: "explore", ...(durationMs > 0 && { durationMs }) };
}

/** Splits a run of tool events into runs of two or more read-only calls and the stretches between them. */
function splitExplorations(run: readonly FeedEvent[]): Array<{ explore: boolean; events: FeedEvent[] }> {
	const parts: Array<{ explore: boolean; events: FeedEvent[] }> = [];
	for (let i = 0; i < run.length;) {
		let end = i;
		if (isReadOnlyBatchable(run[i])) while (end < run.length && isReadOnlyBatchable(run[end])) end++;
		if (end - i >= 2) {
			parts.push({ explore: true, events: run.slice(i, end) });
			i = end;
			continue;
		}
		const last = parts.at(-1);
		if (last && !last.explore) last.events.push(run[i]);
		else parts.push({ explore: false, events: [run[i]] });
		i++;
	}
	return parts;
}

/**
 * Runs of two or more consecutive tool events collapse into one group, keyed by its first event. Within a run,
 * two or more read-only calls form an exploration of their own; edits, failures and waits stay outside it.
 */
export function groupFeed(source: readonly FeedEvent[], showEmbedded = false): FeedEntry[] {
	const events = showEmbedded ? source : source.filter((event) => !event.embedded);
	const entries: FeedEntry[] = [];
	const push = (run: readonly FeedEvent[], summary: ToolSummary) =>
		entries.push({ kind: "tools", id: run[0].id, events: [...run], summary });
	for (let i = 0; i < events.length;) {
		let end = i;
		while (end < events.length && isToolEvent(events[end])) end++;
		if (end - i >= 2) {
			for (const part of splitExplorations(events.slice(i, end))) {
				if (part.explore) push(part.events, exploreSummary(part.events));
				else if (part.events.length >= 2) push(part.events, summarize(part.events));
				else entries.push({ kind: "event", event: part.events[0] });
			}
			i = end;
		} else {
			entries.push({ kind: "event", event: events[i] });
			i++;
		}
	}
	return entries;
}
