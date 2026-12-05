/** Names supplied by the harness; inspect each agent's event stream separately. */
export interface LifecycleContract {
	start: string;
	end: string;
	/** Events that are only valid between start and end. Other metadata is ignored. */
	activeEvents: readonly string[];
}

export type LifecycleViolationCode =
	| "no-runs"
	| "nested-start"
	| "unexpected-end"
	| "event-outside-run"
	| "unfinished-run";

export interface LifecycleReport {
	starts: number;
	completed: number;
	/** Index into the supplied events; end-of-stream failures use events.length. */
	violations: { index: number; code: LifecycleViolationCode }[];
}

/** Check complete run lifecycles without importing a test runner or executing a harness. */
export function inspectLifecycle(events: readonly { type: string }[], contract: LifecycleContract): LifecycleReport {
	if (!contract.start || !contract.end || contract.start === contract.end) {
		throw new Error("Lifecycle start and end must be distinct, nonempty event names");
	}
	const activeEvents = new Set(contract.activeEvents);
	if (activeEvents.has(contract.start) || activeEvents.has(contract.end)) {
		throw new Error("Lifecycle activeEvents must exclude start and end");
	}
	const report: LifecycleReport = { starts: 0, completed: 0, violations: [] };
	let active = false;
	for (const [index, event] of events.entries()) {
		if (event.type === contract.start) {
			report.starts++;
			if (active) report.violations.push({ index, code: "nested-start" });
			active = true;
		} else if (event.type === contract.end) {
			if (!active) report.violations.push({ index, code: "unexpected-end" });
			else report.completed++;
			active = false;
		} else if (!active && activeEvents.has(event.type)) {
			report.violations.push({ index, code: "event-outside-run" });
		}
	}
	if (active) report.violations.push({ index: events.length, code: "unfinished-run" });
	if (report.starts === 0) report.violations.push({ index: events.length, code: "no-runs" });
	return report;
}
