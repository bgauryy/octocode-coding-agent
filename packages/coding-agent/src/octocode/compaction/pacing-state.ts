import type { CompactionPacingFacts, CompactionPacingPlan } from "@octocodeai/octocode-ai";
import { compactionTrigger, type TriggerSettings } from "../../core/compaction/settings.ts";

/**
 * The state of compaction pacing: the thrash breaker (compactions that keep refilling the context), the recovery band
 * and the compact tool's cooldown. The decisions are the Rust `compaction-trigger` plan's; this side counts turns,
 * keeps the state the plan returns and shows the notices.
 */

export interface PacingState {
	/** Turns since the last compaction; absent before the first. */
	turnsSinceCompaction?: number;
	streak: number;
	poorRecovery: boolean;
}

export type PacingEvent = NonNullable<CompactionPacingFacts["event"]>;

/** What the recovery band is measured against: the model's window and settings, and the context's size if known. */
export interface PacingMeasure {
	contextWindow: number;
	settings: TriggerSettings;
	contextTokens?: number;
}

/** Nothing measured: a plan of refusals only reads the state. */
const UNMEASURED: PacingMeasure = { contextWindow: 0, settings: { reserveTokens: 0 } };

/** The pacing facts of `state`, with `event` if one just happened. */
export function pacingFacts(state: PacingState, measured: boolean, event?: PacingEvent): CompactionPacingFacts {
	return {
		...(state.turnsSinceCompaction === undefined ? {} : { turnsSinceCompaction: state.turnsSinceCompaction }),
		streak: state.streak,
		poorRecovery: state.poorRecovery,
		measured,
		...(event === undefined ? {} : { event }),
	};
}

function planPacing(state: PacingState, measure: PacingMeasure, event?: PacingEvent): CompactionPacingPlan {
	const facts = pacingFacts(state, measure.contextTokens !== undefined, event);
	const plan = compactionTrigger(measure.contextTokens ?? 0, measure.contextWindow, measure.settings, undefined, facts);
	if (!plan.pacing) throw new Error("The compaction-trigger plan returned no pacing plan.");
	return plan.pacing;
}

/** Counts turns between compactions and keeps the pacing state the plan returns. */
export class CompactionPacing {
	#state: PacingState = { streak: 0, poorRecovery: false };
	#turnInRun = false;

	reset(): void {
		this.#state = { streak: 0, poorRecovery: false };
		this.#turnInRun = false;
	}

	turnEnded(): void {
		this.#turnInRun = true;
		const since = this.#state.turnsSinceCompaction;
		if (since !== undefined) this.#state = { ...this.#state, turnsSinceCompaction: since + 1 };
	}

	/** A run settled; one that ended without a turn (its prompt was stopped before the request) counts as one turn. */
	runSettled(): void {
		if (!this.#turnInRun) this.turnEnded();
		this.#turnInRun = false;
	}

	get turnsSinceCompaction(): number | undefined {
		return this.#state.turnsSinceCompaction;
	}

	/** What the state allows now: the refusals of automatic and forced compactions and of the compact tool. */
	plan(): CompactionPacingPlan {
		return planPacing(this.#state, UNMEASURED);
	}

	/** Records a finished compaction or a measured recovery, with the context measured now; returns the plan after it. */
	record(event: PacingEvent, measure: PacingMeasure): CompactionPacingPlan {
		const plan = planPacing(this.#state, measure, event);
		this.#state = {
			...(plan.turnsSinceCompaction === undefined ? {} : { turnsSinceCompaction: plan.turnsSinceCompaction }),
			streak: plan.streak,
			poorRecovery: plan.poorRecovery,
		};
		return plan;
	}
}

export const THRASH_MESSAGE =
	"Automatic compaction stopped: recent compaction left too little room, or the context repeatedly refilled. " +
	"Large file reads, tool output or attachments may be adding more than summaries free. " +
	"Start a new session, or reduce the large inputs before running /compact again.";
