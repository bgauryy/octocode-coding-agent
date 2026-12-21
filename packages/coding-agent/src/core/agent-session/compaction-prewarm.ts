/**
 * The summary of the coming threshold compaction, requested ahead while the run goes on.
 *
 * A compaction holds the turn while the model writes its summary. Shortly before the threshold the session fixes the
 * compaction's plan (its cut point) and tells features (`session_compact_prewarm`), which may request the summary
 * then. The threshold compaction that follows runs the same plan, so a summary that is ready is used at once and one
 * still being written is waited for only for what is left of it. Everything after the planned cut stays in the context
 * word for word, including what the run added in between.
 */

import type { Model } from "@octocodeai/octocode-ai/compat";
import {
	type CompactionPreparation,
	type CompactionSettings,
	compactionStopTokens,
	fitCompactionToWindow,
	prepareCompaction,
	type SummaryRequestPolicy,
} from "../compaction/index.ts";
import { DEFAULT_SUMMARY_CHARS } from "../compaction/settings.ts";
import { estimateTokens } from "../compaction/tokens.ts";
import type { FeatureHost } from "../features/index.ts";
import { providerCooldowns } from "../model-runtime/provider-cooldown.ts";
import type { SessionEntry, SessionManager } from "../session-manager.ts";
import { ancestors, hasUnchangedContextPrefix, newestFirst } from "../session-manager/ancestors.ts";

/** How far below the compaction threshold the plan is made: about the context a run adds while a summary is written. */
export function prewarmLeadTokens(contextWindow: number): number {
	return Math.min(32_000, Math.max(8_000, Math.floor(contextWindow / 10)));
}

interface Plan {
	preparation: CompactionPreparation;
	sessionId: string;
	/** The branch's last entry when the plan was made: the plan holds while the branch only grew past it. */
	leafId: string;
	target: string;
	controller: AbortController;
}

const targetOf = (model: Model<any>, settings: CompactionSettings, forced?: string, thinking?: string): string =>
	JSON.stringify([
		model.provider,
		model.id,
		model.api,
		model.contextWindow,
		model.maxTokens,
		model.inputLimits?.maxInputTokens,
		settings.enabled,
		settings.summaryChars ?? DEFAULT_SUMMARY_CHARS,
		settings.reserveTokens,
		settings.maxInputTokens,
		settings.triggerTokens,
		settings.keepRecentTokens,
		forced,
		thinking ?? "off",
	]);

/** Whether `plan` still fits `branchEntries`: same session, model and settings, grown past its leaf with the planned input intact. */
function holds(
	plan: Plan,
	branchEntries: readonly SessionEntry[],
	sessionId: string,
	model: Model<any>,
	settings: CompactionSettings,
	forcedSystemPrompt?: string,
	thinkingLevel?: string,
): boolean {
	return (
		plan.sessionId === sessionId &&
		plan.target === targetOf(model, settings, forcedSystemPrompt, thinkingLevel) &&
		!plan.controller.signal.aborted &&
		branchEntries.some((entry) => entry.id === plan.preparation.firstKeptEntryId) &&
		hasUnchangedContextPrefix(newestFirst(branchEntries), plan.leafId)
	);
}

/**
 * Whether what the branch keeps from the plan's cut on is still about what a fresh cut would keep: the plan's tail
 * grows with the run, and one that outgrew the lead before the threshold several times over would leave a context that compacts again at once.
 */
function tailIsBoundedFromNewest(
	entries: Iterable<SessionEntry>,
	firstKeptEntryId: string,
	model: Model<any>,
	settings: CompactionSettings,
): boolean {
	const bound = settings.keepRecentTokens + 3 * prewarmLeadTokens(model.contextWindow);
	let tokens = 0;
	for (const entry of entries) {
		if (entry.type === "message") tokens += estimateTokens(entry.message, model);
		if (tokens > bound) return false;
		if (entry.id === firstKeptEntryId) return true;
	}
	return false;
}

/** A plan taken out for a manual compaction (`detach`): its summary request runs on until `release`. */
export interface DetachedPlan {
	/** The plan's preparation when it still fits the branch (as `take` checks), else undefined. */
	preparationFor(
		branchEntries: readonly SessionEntry[],
		sessionId: string,
		model: Model<any>,
		settings: CompactionSettings,
		forcedSystemPrompt?: string,
		thinkingLevel?: string,
	): CompactionPreparation | undefined;
	/** Ends the plan and its request: the compaction is done with it, or did not use it. */
	release(): void;
}

export class CompactionPrewarm {
	/** The plan in force: one is made, then kept until it is used, dropped or a compaction succeeds. */
	private plan: Plan | undefined;

	/** Whether `tokens` is inside the lead before the threshold of `model`'s window. */
	due(tokens: number, model: Model<any>, settings: CompactionSettings): boolean {
		const window = model.contextWindow;
		if (this.plan || !settings.enabled || !(window > 0)) return false;
		const firstCompaction = compactionStopTokens(window, settings);
		return tokens >= firstCompaction - prewarmLeadTokens(window) && tokens < firstCompaction;
	}

	/**
	 * Fixes the plan for the branch as it is now and tells features; does nothing when nothing can be summarized, or while
	 * the model's provider cools down from a rate limit: the early request would run beside the turn
	 * into the same throttle. The next request past the cool-down plans then, and the compaction requests its own summary.
	 */
	start(
		sessionManager: SessionManager,
		runner: FeatureHost,
		model: Model<any>,
		settings: CompactionSettings,
		summaryRequest: SummaryRequestPolicy,
		thinkingLevel?: string,
	): void {
		if (!settings.enabled || this.plan || !runner.hasHandlers("session_compact_prewarm")) return;
		if (providerCooldowns.remainingMs(model.provider) > 0) return;
		const branchEntries = sessionManager.getBranch();
		const leaf = branchEntries[branchEntries.length - 1];
		let preparation: CompactionPreparation | undefined;
		try {
			const prepared = prepareCompaction(branchEntries, settings);
			preparation = prepared && fitCompactionToWindow(branchEntries, prepared, model.contextWindow, { model });
		} catch {
			// The kept part does not fit the window: the compaction itself reports that.
		}
		if (!preparation || !leaf) return;
		const controller = new AbortController();
		this.plan = {
			preparation,
			sessionId: sessionManager.getSessionId(),
			leafId: leaf.id,
			target: targetOf(model, settings, summaryRequest.forceSystemPrompt, thinkingLevel),
			controller,
		};
		// Not awaited: the request it starts runs beside the turn. A failing handler leaves the plan without a summary,
		// and the compaction then requests one as it always did.
		void runner
			.emit({ type: "session_compact_prewarm", preparation, branchEntries, signal: controller.signal, summaryRequest })
			.catch(() => undefined);
	}

	/**
	 * The plan's preparation when it still fits `branchEntries` (same session, model and settings, the branch grew past
	 * the plan's leaf without changing the planned input); otherwise the plan is dropped and undefined returned.
	 */
	take(
		branchEntries: readonly SessionEntry[],
		sessionId: string,
		model: Model<any>,
		settings: CompactionSettings,
		forcedSystemPrompt?: string,
		thinkingLevel?: string,
	): CompactionPreparation | undefined {
		const plan = this.plan;
		if (!plan) return undefined;
		if (!holds(plan, branchEntries, sessionId, model, settings, forcedSystemPrompt, thinkingLevel)) {
			this.drop("the branch, model or settings changed");
			return undefined;
		}
		if (!tailIsBoundedFromNewest(newestFirst(branchEntries), plan.preparation.firstKeptEntryId, model, settings)) {
			this.drop("the context grew past the prewarm plan's tail bound");
			return undefined;
		}
		return plan.preparation;
	}

	/**
	 * Takes the plan out, so the abort a manual compaction starts with does not end its request: the agent's own
	 * compaction at a task boundary then runs the plan and uses the summary already requested for it.
	 */
	detach(): DetachedPlan | undefined {
		const plan = this.plan;
		if (!plan) return undefined;
		this.plan = undefined;
		return {
			preparationFor: (branchEntries, sessionId, model, settings, forcedSystemPrompt, thinkingLevel) =>
				holds(plan, branchEntries, sessionId, model, settings, forcedSystemPrompt, thinkingLevel)
					? plan.preparation
					: undefined,
			release: () => plan.controller.abort(),
		};
	}

	/** Ends the plan and its request. The next approach to the threshold plans again. */
	drop(reason?: string): void {
		this.plan?.controller.abort(reason);
		this.plan = undefined;
	}

	/** A compaction succeeded: its plan is over. */
	reset(): void {
		this.drop();
	}

	/**
	 * Ends a plan made for another model or other settings, or for a branch the session left (a `/tree` jump or a rewind
	 * since: the plan's last entry is not on the branch now), or whose tail outgrew the prewarm bound, so its request stops
	 * and the request that follows plans for the model, settings and branch in use. The branch is walked from its leaf back
	 * only until the plan's entry.
	 */
	dropIfStale(
		model: Model<any>,
		settings: CompactionSettings,
		forcedSystemPrompt?: string,
		sessionManager?: Pick<SessionManager, "getSessionId" | "getLeafEntry" | "getEntry">,
		thinkingLevel?: string,
	): void {
		const plan = this.plan;
		if (!plan) return;
		if (plan.target !== targetOf(model, settings, forcedSystemPrompt, thinkingLevel)) {
			return this.drop("the model or settings changed");
		}
		if (!sessionManager) return;
		if (plan.sessionId !== sessionManager.getSessionId()) return this.drop("the session changed");
		const leaf = sessionManager.getLeafEntry();
		const lookup = (id: string) => sessionManager.getEntry(id);
		if (!hasUnchangedContextPrefix(ancestors(leaf, lookup), plan.leafId)) return this.drop("the branch changed");
		if (!tailIsBoundedFromNewest(ancestors(leaf, lookup), plan.preparation.firstKeptEntryId, model, settings)) {
			this.drop("the context grew past the prewarm plan's tail bound");
		}
	}
}
