import { REPORT_STATUSES, type ReportStatus } from "../native/prompts/report.ts";

/** One label a report may put before its outcome word: `Report: partial`, `**Status:** done`, `Outcome: blocked`. */
export const OUTCOME_LABEL = /^[^\p{L}\p{N}]*(?:report|status|outcome)[^\p{L}\p{N}:]*:[^\p{L}\p{N}]*/iu;

const statusWord = (token: string): ReportStatus | undefined => {
	const word = token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "").toLowerCase();
	return REPORT_STATUSES.find((status) => status === word);
};

/** Leading markdown heading, bullet, or blockquote markers (never numbered lists like `1. done`). */
const MARKDOWN_LEAD = /^(?:(?:#{1,6}|>|[-*+•])[ \t]+)+/u;
/** Clause break or contrast conjunction introducing a conflicting non-done outcome on a prose `Done ...` line. */
const CLAUSE_CONFLICT =
	/(?:[,;:]|--|\u2013|\u2014|\b(?:but|however|though|although|yet|except|still|while|whereas))\s+(?:[^\p{L}\n]*\s+)*?(?:partial|blocked|failed)\b/iu;

/**
 * `Done with the audit, but blocked by X`: an outcome word that is plain prose (no punctuation after it) and whose line
 * introduces a conflicting outcome in another clause. Describing what was fixed (`Done fixing failed login`) is not a conflict.
 */
function contradicted(token: string, rest: string): boolean {
	const withoutTrailingMarkup = token.replace(/[*_`~]+$/u, "");
	if (/[^\p{L}]$/u.test(withoutTrailingMarkup) || !/^[ \t]*[\p{L}\p{N}]/u.test(rest)) return false;
	const line = rest.split("\n", 1)[0] ?? "";
	return CLAUSE_CONFLICT.test(line);
}

/** What may follow a delimited outcome word: the end of the line, punctuation, `(`, or a spaced dash. */
const DELIMITED = /^(?:[ \t]*(?:\n|$)|[ \t]*[.:,;!?(]|[ \t]*[-\u2013\u2014](?:[ \t]|$))/u;

/**
 * Whether the first word is the report's outcome rather than the start of a sentence (`Failed login attempts now lock…`).
 * It counts when delimited, with markup around the word allowed (`**Blocked**:`) but not alone (`**Blocked** requests
 * are logged`). `done` also counts as plain prose (`Done with the audit`) unless its line names another outcome.
 */
function leadsOutcome(status: ReportStatus, token: string, rest: string, prose: boolean): boolean {
	const word = token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
	const trailing = token.slice(token.lastIndexOf(word) + word.length);
	const after = (trailing + rest).replace(/^[*_`~]+/, "");
	if (DELIMITED.test(after)) return true;
	return prose && status === "done" && !contradicted(token, rest);
}

/** The outcome `text` opens with; `prose`: whether an undelimited `Done with …` counts. */
function leadingOutcome(text: string, prose: boolean): ReportStatus | undefined {
	const lead = text.trim().replace(MARKDOWN_LEAD, "").replace(OUTCOME_LABEL, "");
	const token = lead.split(/\s/, 1)[0] ?? "";
	const status = statusWord(token);
	return status && leadsOutcome(status, token, lead.slice(token.length), prose) ? status : undefined;
}

/**
 * Where a report named its outcome: its first word (the preferred form), a labelled last line, or the first word after
 * one lead-in paragraph.
 */
export type OutcomeSource = "first" | "last" | "lead-in";

/**
 * A report's outcome and where it stands, or undefined when it names none (an unknown outcome, never a failure). The
 * first word counts first: case and light markup around it (`**Blocked**:`, `done.`) do not matter, and one `Report:`,
 * `Status:` or `Outcome:` label may come before it (`**Report: partial.**`). Otherwise the last non-empty line counts
 * when it is exactly such a label and one outcome word (`outcome: done`), so trailing prose never matches. Last, the
 * second paragraph counts when it opens with a delimited outcome word: a model often puts one remark before its report.
 */
export function reportOutcome(text: string | undefined): { status: ReportStatus; source: OutcomeSource } | undefined {
	const body = (text ?? "").trim();
	const first = leadingOutcome(body, true);
	if (first) return { status: first, source: "first" };
	const last = (body.split("\n").at(-1)?.trim() ?? "").replace(MARKDOWN_LEAD, "");
	if (OUTCOME_LABEL.test(last)) {
		const rest = last.replace(OUTCOME_LABEL, "").trim();
		const status = /\s/.test(rest) ? undefined : statusWord(rest);
		if (status) return { status, source: "last" };
	}
	const second = leadingOutcome(body.split(/\n\s*\n/, 2)[1] ?? "", false);
	return second ? { status: second, source: "lead-in" } : undefined;
}

/** The outcome a report names (`reportOutcome`), without where it stands. */
export function reportStatus(text: string | undefined): ReportStatus | undefined {
	return reportOutcome(text)?.status;
}

/** A line that heads a section: a markdown heading, a bold label, or a short label (`Files:`, `Open questions: none`). */
const HEADING = /^(?:#{1,6}\s+\S|\*\*[^*\n]{1,40}\*\*:?\s*$|[\p{Lu}][\p{L}]{0,24}(?: [\p{L}]{1,24})?:(?:\s|$))/u;
/** A heading that opens the verification section; with `:`, the same line may carry the whole of it (`Verified: ran X`). */
const VERIFICATION = /^[^\p{L}\p{N}]*(?:verification|verified|checks?)\b[^\p{L}\p{N}:]*(?::\s*(.*))?$/iu;
/** What a list line puts before its entry: a bullet, a number, a checkbox. */
const LIST_MARK = /^(?:[-*+•]|\d+[.)])\s*(?:\[[ xX]\]\s*)?/;

/**
 * The checks a report names in its verification section (the contract asks for the result, verification and open
 * questions after the outcome word): the entries under a `Verification`, `Verified` or `Checks` heading, up to the next
 * heading, or the one line `Verified: ran X` names. Undefined when the report has no such section; empty when it is
 * there with nothing under it.
 */
export function reportChecks(text: string | undefined): string[] | undefined {
	const lines = (text ?? "").split("\n");
	const start = lines.findIndex((line) => VERIFICATION.test(line.trim()));
	if (start < 0) return undefined;
	const inline = VERIFICATION.exec(lines[start].trim())?.[1]?.trim() ?? "";
	if (/[\p{L}\p{N}]/u.test(inline)) return [inline];
	const checks: string[] = [];
	for (const line of lines.slice(start + 1)) {
		const trimmed = line.trim();
		if (HEADING.test(trimmed)) break;
		const entry = trimmed.replace(LIST_MARK, "").trim();
		if (entry) checks.push(entry);
	}
	return checks;
}
