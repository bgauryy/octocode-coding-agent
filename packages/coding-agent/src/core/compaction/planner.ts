import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { CompactionEntry, ProjectedSessionEntry, SessionEntry } from "../session-manager.ts";
import { buildPathProjection } from "../session-manager/context.ts";
import { archivedSummary } from "./checkpoint.ts";
import { type CutPointResult, cutFactEntries, cutPointFromFacts, recentMessageTokens } from "./cut-point.ts";
import { estimateProjectedContextTokens } from "./tokens.ts";
import { createFileOps, extractFileOpsFromMessage, type FileOperations } from "./utils.ts";

/** Details stored in CompactionEntry.details for file tracking */
interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns empty for entries that don't contribute conversation messages to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter((message) => message.role !== "system");
}

/** The messages of `entries` as `getMessagesFromProjectedEntryForCompaction` yields them, each with its session entry's id. */
function messagesWithEntryIds(entries: ProjectedSessionEntry[]): { messages: AgentMessage[]; entryIds: string[] } {
	const picked = entries.flatMap((entry) =>
		getMessagesFromProjectedEntryForCompaction(entry).map((message) => ({ message, id: entry.sourceEntry.id })),
	);
	return { messages: picked.map((item) => item.message), entryIds: picked.map((item) => item.id) };
}

export interface CompactionSettings {
	maxInputTokens?: number;
	/** `limits.compaction.trigger` in tokens: compaction starts here when it is below the reserve's own point. */
	triggerTokens?: number;
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
	/** `limits.compaction.summaryChars`: the characters a summary is asked to stay under and held to. */
	summaryChars?: number;
}

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** The persisted session entry id of each of `messagesToSummarize`, index for index. */
	messageEntryIds?: string[];
	/** The persisted session entry id of each of `turnPrefixMessages`, index for index. */
	turnPrefixEntryIds?: string[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settings from settings.json */
	settings: CompactionSettings;
}

export interface PrepareOptions {
	/** Summarize every message and keep only the branch's last entry (a turn that already failed, kept whole by nothing). */
	summarizeAll?: boolean;
}

export interface CompactionPlanner {
	readonly projection: ReturnType<typeof buildPathProjection>;
	/** Find a candidate cut point without rebuilding the projection or materializing summary message lists. */
	findCut(
		keepRecentTokens: number,
		options?: PrepareOptions,
	): { cutPoint: CutPointResult; firstKeptEntryId: string } | undefined;
	/** Materialize the full `CompactionPreparation` for a chosen cut point. */
	materialize(cutPoint: CutPointResult, settings: CompactionSettings): CompactionPreparation | undefined;
}

export function createCompactionPlanner(
	pathEntries: SessionEntry[],
	knownTokensBefore?: number,
): CompactionPlanner | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	// The branch as `getBranch` returns it: projected once and reused across fit steps.
	const projection = buildPathProjection(pathEntries);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const previous = projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry;
		// A checkpoint too long to stay inline was replaced by a reference to its saved text; the update builds on that text.
		previousSummary = archivedSummary(previous.details) ?? previous.summary;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	let cachedTokensBefore = knownTokensBefore;
	let entryRecentTokens: number[] | undefined;
	let cutEntryFacts: ReturnType<typeof cutFactEntries> | undefined;
	const nonSystemPrefixCounts = new Int32Array(boundaryEnd + 1);
	for (let i = 0; i < boundaryEnd; i++) {
		nonSystemPrefixCounts[i + 1] =
			nonSystemPrefixCounts[i] + getMessagesFromProjectedEntryForCompaction(projectedEntries[i]).length;
	}

	return {
		projection,
		findCut(keepRecentTokens: number, options: PrepareOptions = {}) {
			if (!options.summarizeAll) entryRecentTokens ??= projectedEntries.map(recentMessageTokens);
			// The facts do not depend on the budget: fit steps that shrink it reuse them.
			if (!options.summarizeAll)
				cutEntryFacts ??= cutFactEntries(projectedEntries, boundaryStart, boundaryEnd, entryRecentTokens);
			const cutPoint = options.summarizeAll
				? { firstKeptEntryIndex: boundaryEnd - 1, turnStartIndex: -1, isSplitTurn: false }
				: cutPointFromFacts(cutEntryFacts!, boundaryStart, keepRecentTokens);
			const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
			if (!firstKeptEntry?.id) return undefined;
			const summarizedCount =
				cutPoint.firstKeptEntryIndex > boundaryStart
					? nonSystemPrefixCounts[cutPoint.firstKeptEntryIndex] - nonSystemPrefixCounts[boundaryStart]
					: 0;
			const prefixCount =
				cutPoint.isSplitTurn && cutPoint.firstKeptEntryIndex > cutPoint.turnStartIndex
					? nonSystemPrefixCounts[cutPoint.firstKeptEntryIndex] - nonSystemPrefixCounts[cutPoint.turnStartIndex]
					: 0;
			if (summarizedCount === 0 && prefixCount === 0) return undefined;
			return { cutPoint, firstKeptEntryId: firstKeptEntry.id };
		},
		materialize(cutPoint: CutPointResult, settings: CompactionSettings) {
			const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
			if (!firstKeptEntry?.id) return undefined;
			const firstKeptEntryId = firstKeptEntry.id;
			const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

			const { messages: messagesToSummarize, entryIds: messageEntryIds } = messagesWithEntryIds(
				projectedEntries.slice(boundaryStart, historyEnd),
			);
			const { messages: turnPrefixMessages, entryIds: turnPrefixEntryIds } = messagesWithEntryIds(
				cutPoint.isSplitTurn ? projectedEntries.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex) : [],
			);

			if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

			// Extract file operations from edited model-visible messages and the previous compaction.
			const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);

			// Also extract file ops from turn prefix if splitting
			if (cutPoint.isSplitTurn) {
				for (const msg of turnPrefixMessages) {
					extractFileOpsFromMessage(msg, fileOps);
				}
			}

			cachedTokensBefore ??= estimateProjectedContextTokens(projection, pathEntries).tokens;
			return {
				firstKeptEntryId,
				messagesToSummarize,
				turnPrefixMessages,
				messageEntryIds,
				turnPrefixEntryIds,
				isSplitTurn: cutPoint.isSplitTurn,
				tokensBefore: cachedTokensBefore,
				previousSummary,
				fileOps,
				settings,
			};
		},
	};
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	options: PrepareOptions = {},
): CompactionPreparation | undefined {
	const planner = createCompactionPlanner(pathEntries);
	const candidate = planner?.findCut(settings.keepRecentTokens, options);
	return candidate ? planner!.materialize(candidate.cutPoint, settings) : undefined;
}
