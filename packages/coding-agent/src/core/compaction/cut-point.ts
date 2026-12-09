/**
 * Cut point detection: where compaction stops summarizing and starts keeping entries. The decision is Rust's
 * (`compaction-cut`, `crates/octocode-core-ai/src/policy/context.rs`); this side reads each entry into facts.
 */

import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { type CompactionCutFacts, planModel } from "@octocodeai/octocode-ai";
import { type ProjectedSessionEntry, sessionEntryToContextMessages } from "../session-manager.ts";
import { estimateTokens } from "./tokens.ts";

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		// Kept context never starts at a tool result (it answers the assistant call before it) or at a system update.
		case "toolResult":
		case "system":
			return false;
	}
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
		case "system":
			return false;
	}
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * The tokens an entry adds to the recent-messages budget (`keepRecentTokens`): its conversation messages. The system
 * prompt and its later updates are not counted: they are never summarized (the compaction entry replays the prompt in
 * force), so counting them would only push conversation out of the kept tail, and a prompt update alone could fill it.
 */
export function recentMessageTokens(entry: ProjectedSessionEntry): number {
	let tokens = 0;
	for (const message of entry.messages) if (message.role !== "system") tokens += estimateTokens(message);
	return tokens;
}

/**
 * The per-entry facts for `entries[startIndex..endIndex)`. They do not depend on the token budget, so a caller that
 * tries several budgets builds them once and passes them to `cutPointFromFacts`.
 */
export function cutFactEntries(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	precomputedRecentTokens?: readonly number[],
): CompactionCutFacts["entries"] {
	const facts: CompactionCutFacts["entries"] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		const source = entry.sourceEntry;
		const roles = new Set(entry.messages.map((message) => message.role));
		const row: CompactionCutFacts["entries"][number] = {
			id: source.id,
			messages: entry.messages.length,
			recentTokens: precomputedRecentTokens ? precomputedRecentTokens[i] : recentMessageTokens(entry),
		};
		if (source.type === "compaction") row.compaction = true;
		if (entry.messages.some(isCutPointMessage)) row.cutPoint = true;
		if (entry.messages.some(isTurnStartMessage)) row.turnStart = true;
		if (roles.has("user")) row.hasUser = true;
		if (roles.has("assistant")) row.hasAssistant = true;
		if (source.type !== "context_edit" && sessionEntryToContextMessages(source).length > 0) row.visible = true;
		if (source.type === "message" && source.message.role === "assistant") row.assistantEntry = true;
		if (source.type === "context_edit") {
			row.contextEdit = true;
			if (source.replacement !== null) row.replaces = source.targetId;
		}
		facts.push(row);
	}
	return facts;
}

/** The cut's facts for `entries[startIndex..endIndex)`: the plan's indices are into that slice. */
export function cutFacts(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	precomputedRecentTokens?: readonly number[],
): CompactionCutFacts {
	return { entries: cutFactEntries(entries, startIndex, endIndex, precomputedRecentTokens), keepRecentTokens };
}

/** The cut for one budget from facts built by `cutFactEntries` over `entries[startIndex..)`. */
export function cutPointFromFacts(
	facts: CompactionCutFacts["entries"],
	startIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const plan = planModel("compaction-cut", { entries: facts, keepRecentTokens });
	return {
		firstKeptEntryIndex: startIndex + plan.firstKeptEntryIndex,
		turnStartIndex: plan.turnStartIndex === -1 ? -1 : startIndex + plan.turnStartIndex,
		isSplitTurn: plan.isSplitTurn,
	};
}

/**
 * Find the cut point in projected session entries that keeps approximately `keepRecentTokens`.
 *
 * Walks backwards from the newest entry, accumulating estimated conversation sizes (`recentMessageTokens`), and cuts
 * once the budget is reached. A cut can fall at a user or assistant message, never at a tool result (an assistant
 * message's tool results come after it and are kept); a budget spent inside the newest tool exchange keeps the call; a
 * closed suffix of omitted recovery attempts is passed over. Only entries between `startIndex` and `endIndex`
 * (exclusive) count.
 *
 * Returns the entry index to keep from (`firstKeptEntryIndex`), the user message that began a split turn
 * (`turnStartIndex`, -1 when the cut is not mid-turn) and whether the cut splits a turn (`isSplitTurn`).
 */
export function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	precomputedRecentTokens?: readonly number[],
): CutPointResult {
	return cutPointFromFacts(
		cutFactEntries(entries, startIndex, endIndex, precomputedRecentTokens),
		startIndex,
		keepRecentTokens,
	);
}
