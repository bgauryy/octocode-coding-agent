import type { AgentToolResult } from "@octocodeai/octocode-agent-core";
import type { SubagentOutcome } from "./process/outcome.ts";
import type { RunDetails } from "./run-types.ts";

/** What a foreground run does when it outlasts the foreground budget: the run goes on as a background child. */
export interface HandOver {
	/** How long the call waits for the child's report (milliseconds). */
	afterMs: number;
	/** Resolves early when the foreground child sends a blocking question (`replyRequired: true`) to its waiting parent. */
	early?: Promise<void>;
	/** Releases any team watcher once the foreground wait ends. */
	dispose?: () => void;
	/**
	 * The call returns with the child's id and the run becomes a background run of this session: its report arrives as a
	 * message, `/agents kill` stops it, and the controller that already runs it keeps working.
	 */
	takeOver(running: Promise<SubagentOutcome>, controller: AbortController): AgentToolResult<RunDetails>;
}

export const SPENT = Symbol("spent");

/** Settles with `work`, or with `SPENT` once `ms` passed first (or `early` resolved). */
export async function untilBudget<T>(work: Promise<T>, ms: number, early?: Promise<void>): Promise<T | typeof SPENT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const budget = new Promise<typeof SPENT>((resolve) => {
			timer = setTimeout(() => resolve(SPENT), ms);
		});
		return await Promise.race(early ? [work, budget, early.then((): typeof SPENT => SPENT)] : [work, budget]);
	} finally {
		clearTimeout(timer);
	}
}
