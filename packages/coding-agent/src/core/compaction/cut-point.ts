/**
 * Cut point detection: where compaction stops summarizing and starts keeping entries.
 */

import type { AgentMessage } from "@octocodeai/octocode-agent-core";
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

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(entries: ProjectedSessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

/**
 * Find the cut point in projected session entries that keeps approximately `keepRecentTokens`.
 *
 * Walk backwards from the newest entry, accumulating estimated conversation sizes (`recentMessageTokens`), and cut once
 * the budget is reached.
 * A cut can fall at a user or assistant message, never at a tool result (an assistant message's tool results come
 * after it and are kept). Only entries between `startIndex` and `endIndex` (exclusive) count.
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
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = precomputedRecentTokens ? precomputedRecentTokens[i] : recentMessageTokens(entries[i]);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			// The budget ran out inside the newest tool exchange (a result larger than the tail), and only session notices
			// follow it: cutting there would summarize away the call and the result the model is about to read. Keep
			// from the call instead; a later user or assistant message still moves the cut past an older exchange.
			const spoken = (entry: ProjectedSessionEntry) =>
				entry.messages.some((message) => message.role === "user" || message.role === "assistant");
			if (cutIndex > i && !entries.slice(cutIndex, endIndex).some(spoken)) {
				const call = cutPoints.findLast((candidate) => candidate <= i);
				if (call !== undefined) cutIndex = call;
			}
			break;
		}
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every(
			(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	// The unanswered prompt stays kept while older entries remain to summarize; with nothing before it, the cut
	// must advance past it or the compaction would have nothing to remove.
	const keepsUnansweredPrompt =
		cutIndex > cutPoints[0] && entries[cutIndex].messages.some((message) => message.role === "user");
	if (isRecoveryOmissionSuffix && !keepsUnansweredPrompt) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}
