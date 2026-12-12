import { inputRoomTokens } from "../../core/compaction/settings.ts";
import { inlineSummaryTokens, spillFileLists } from "../../core/compaction/index.ts";
import type { SetupPick, FeatureContext, SessionBeforeCompactEvent } from "../../core/features/index.ts";
import { clearedResults } from "../files/reads.ts";
import { CHARS_PER_TOKEN } from "@octocodeai/octocode-ai/utils/estimate";
import { archivePointer } from "./archive.ts";
import { USER_MESSAGE_CHARS, USER_MESSAGES_CHARS, userMessagesSection } from "./checkpoint-text.ts";
import { keptWordsOf } from "./kept-words.ts";
import { carriedLoadedSkills, loadedSkills, loadedSkillsLines } from "./loaded-skills.ts";
import { carriedSavedResults, savedResultPaths, savedResultsBlock, withoutModelSavedResults } from "./saved-results.ts";
import { transcriptNote, userText } from "./summary-text.ts";
import { toolEvidence } from "./tool-evidence.ts";
import { noGainReason } from "./summary-gain.ts";

/**
 * Characters a compaction add-on may take of the window it lands in: `share` of what is left after Octocode's reserve, never
 * above `max`. Zero when the window is unknown-small, so a small model is not refilled to its threshold by what
 * compaction itself adds.
 */
export function windowBudget(
	contextWindow: number | undefined,
	reserveTokens: number,
	share: number,
	max: number,
	maxInputTokens?: number,
): number {
	if (!contextWindow) return max;
	return Math.max(
		0,
		Math.min(max, Math.floor(inputRoomTokens(contextWindow, reserveTokens, maxInputTokens) * CHARS_PER_TOKEN * share)),
	);
}

/** Of the room after the reserve, the kept user messages take at most this share (a tenth: the summary and restored files need the rest). */
export const USER_MESSAGES_SHARE = 0.1;
/** The least room the user-message section gets: enough for the reference to their complete saved text. */
const USER_REFERENCE_CHARS = 1_000;

/**
 * What code appends after `summary` (the model's text): the saved-results block, the user's messages word for word
 * (the previous checkpoint's, then the summarized ones, within the budget) and the Recovery note. Sized for the window
 * the summary lands in (this session's model; after a downshift, the smaller one), and for what the inline summary has
 * left: messages that do not fit are saved whole behind a reference, so the summary itself stays inline instead of the
 * whole checkpoint becoming a file reference. A subagent's task, its oldest message, is the last to go.
 */
export function codeSections(
	api: SetupPick<"tools", "getActive">,
	event: SessionBeforeCompactEvent,
	ctx: Pick<FeatureContext, "model" | "sessionManager">,
	summary: string,
	previous: { messages: string[]; omitted: number },
	segment: number,
	saveText: ((text: string) => string | undefined) | null,
	parentId: string | undefined,
	liveState: (() => readonly string[]) | undefined,
): { saved: string[]; skills: ReturnType<typeof loadedSkills>; body: string; messages: string; note: string } {
	const summarized = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
	// The user's messages, their askUser answers and, in a subagent, its parent's mail, each labeled by source.
	const added = summarized.flatMap((message) => userText(message) ?? keptWordsOf(message, parentId));
	const skills = loadedSkills(summarized, carriedLoadedSkills(event.branchEntries));
	const note = transcriptNote(
		ctx.sessionManager.getSessionFile(),
		api.tools.getActive().includes("backlogPlan"),
		archivePointer(segment),
		// The backlog and running work as the tools state them now, ahead of the skills line.
		[...(liveState?.() ?? []), ...loadedSkillsLines(skills)],
	);
	// Every file saved from the summarized results (and by earlier summaries), named once, like the file lists.
	const saved = savedResultPaths(
		summarized,
		clearedResults(event.branchEntries),
		carriedSavedResults(event.branchEntries),
	);
	const lists = saveText ? spillFileLists(summary, saveText) : summary;
	const body = `${withoutModelSavedResults(lists)}${savedResultsBlock(saved)}`;
	const reserveTokens = event.preparation.settings.reserveTokens;
	const inlineRoom = inlineSummaryTokens(reserveTokens) * CHARS_PER_TOKEN - body.length - note.length;
	const total = Math.min(
		windowBudget(
			ctx.model?.contextWindow,
			reserveTokens,
			USER_MESSAGES_SHARE,
			USER_MESSAGES_CHARS,
			ctx.model?.inputLimits?.maxInputTokens,
		),
		Math.max(USER_REFERENCE_CHARS, inlineRoom),
	);
	const perMessage = Math.min(USER_MESSAGE_CHARS, Math.max(500, Math.floor(total / 4)));
	const messages = userMessagesSection(
		previous.messages,
		previous.omitted,
		added,
		// A subagent's task is its whole assignment and often runs past a user's message: half the section may hold it.
		parentId === undefined
			? { total, perMessage }
			: { total, perMessage: Math.max(perMessage, Math.floor(total / 2)), keepOldest: true },
		segment,
		saveText,
	);
	// User words, recovery and a net reduction take precedence over optional evidence.
	const room = Math.min(
		inlineRoom - messages.length,
		windowBudget(ctx.model?.contextWindow, reserveTokens, 0.005, 1800, ctx.model?.inputLimits?.maxInputTokens),
	);
	const evidence =
		(summary || saveText) && room > 0
			? toolEvidence(
					event.preparation,
					ctx.sessionManager.getSessionFile() ? ctx.sessionManager.getSessionId() : undefined,
					room,
				)
			: "";
	const automatic = event.reason === "threshold" || event.reason === "overflow";
	const include = evidence && !(automatic && noGainReason(event.preparation, body + evidence + messages + note));
	return { saved, skills, body: include ? body + evidence : body, messages, note };
}
