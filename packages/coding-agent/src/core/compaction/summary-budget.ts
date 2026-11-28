import { CHARS_PER_TOKEN } from "@octocodeai/octocode-ai/utils/estimate";
import { summaryTargetTokens } from "./checkpoint.ts";
import { DEFAULT_SUMMARY_CHARS } from "./settings.ts";
import {
	CONSTRAINTS_HEADING,
	DECISIONS_HEADING,
	ERRORS_HEADING,
	GOAL_HEADING,
	STOPPED_HEADING,
	summarySizeTarget,
	TLDR_HEADING,
} from "./summary-format.ts";

/**
 * The sections cut to hold a summary to its budget, lowest priority first: what a later model can read back from the
 * files, then finished work, then resolved failures. The goal, standing rules, decisions, open work, where the work
 * stopped and the closing label are never cut (`ledger.ts` writes the rules and decisions back after every update).
 * A section is cut from its oldest line, whole subsections of Progress first (`### Done` before the rest).
 */
const CUT_ORDER: readonly string[] = ["## Critical Context", "### Done", ERRORS_HEADING];

const KEPT: readonly string[] = [GOAL_HEADING, CONSTRAINTS_HEADING, DECISIONS_HEADING, STOPPED_HEADING, TLDR_HEADING];

/** The line range of the section headed `heading`: to the next heading of its level or above, or a file-list tag. */
function range(lines: readonly string[], heading: string): { start: number; end: number } | undefined {
	const start = lines.findIndex((line) => line.trim() === heading);
	if (start < 0) return undefined;
	const level = /^#+/.exec(heading)?.[0].length ?? 2;
	const end = lines.findIndex(
		(line, index) => index > start && (/^<[a-z-]+>/.test(line) || new RegExp(`^#{1,${level}} `).test(line)),
	);
	return { start, end: end < 0 ? lines.length : end };
}

/**
 * `summary` held to `chars` characters by cutting the oldest lines of its lowest-priority sections; a summary that is
 * still over when only the kept sections remain is returned as it stands, never cut into them.
 */
export function boundSummary(summary: string, chars: number): string {
	if (summary.length <= chars) return summary;
	let lines = summary.split("\n");
	const over = () => lines.join("\n").length > chars;
	for (const heading of CUT_ORDER) {
		for (;;) {
			if (!over()) return lines.join("\n");
			const section = range(lines, heading);
			if (!section) break;
			const body = lines.findIndex(
				(line, index) => index > section.start && index < section.end && line.trim() !== "" && !/^#+ /.test(line),
			);
			if (body < 0) break;
			// A kept heading inside a cut section never occurs; the guard keeps the rule explicit.
			if (KEPT.includes(lines[body].trim())) break;
			lines = [...lines.slice(0, body), ...lines.slice(body + 1)];
		}
	}
	return lines.join("\n");
}

/** `prompt` asking for a summary of at most the share of `room` tokens that remains after `shrink` halvings. */
export function sizedPrompt(
	prompt: string,
	room: number,
	shrink: number,
	summaryChars = DEFAULT_SUMMARY_CHARS,
): string {
	const fits = summaryTargetTokens(room) * CHARS_PER_TOKEN;
	const target = summarySizeTarget(Math.floor(Math.min(fits, summaryChars) / shrink));
	return target ? `${prompt}\n\n${target}` : prompt;
}
