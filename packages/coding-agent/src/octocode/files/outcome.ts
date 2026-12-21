import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { plural } from "@octocodeai/octocode-common/clip";
import type { BashToolDetails } from "../../core/tools/index.ts";
import { formatDuration } from "../../utils/duration.ts";
import type { VerificationReceipt } from "./bash-jobs/types.ts";

/** What the files tools' results say, read without any terminal code, for every surface's display. */

/** What a bash result keeps: Octocode's truncation fields and the background job. */
export interface BashDetails extends BashToolDetails {
	verification?: VerificationReceipt;
	job?: string;
	pid?: number;
	log?: string;
	/** A foreground command that reached its deadline and went on as this job. */
	moved?: boolean;
}

/** The status line the core bash tool puts first: `[exit 1 · 0.4s]`, `[exit 1 · 0.4s · 12 lines · 3 KB · …]` when the output was cut, `[timed out after 5s · no output]`. */
const BASH_HEADER = /^\[(exit -?\d+|timed out after [^·\]]+|aborted|terminated \(no exit code\))(?: · [^\]]*)?\]$/;

const BASH_STATUS =
	/^Command (?:exited with code (-?\d+)|timed out after (\d+) seconds|aborted|(terminated without an exit code))\.?$/;
const TRUNCATION_NOTICE = /^\[Showing .*Full output: .+\]$/;
/** How the bash tool's hint after a timeout starts; the renderer drops it from the output lines. */
export const RERUN_HINT = "If it needs longer, rerun it";

/** The output's line count a core status line states (`12 lines`, `no output`); undefined when it states none. */
function headerLines(header: string): number | undefined {
	if (header.includes("· no output")) return 0;
	const count = / · ([\d,]+) lines? · /.exec(header)?.[1];
	return count === undefined ? undefined : Number(count.replace(/,/g, ""));
}

/** A line Octocode or the bash tool added around the output (status, truncation notice, rerun hint), not command output. */
function noticeLine(trimmed: string): boolean {
	return BASH_STATUS.test(trimmed) || TRUNCATION_NOTICE.test(trimmed) || trimmed.startsWith(RERUN_HINT);
}

const LINE_BREAK = /\r\n?|\n|[\u2028\u2029]/g;

/**
 * Where the last `keep` output lines start: the cut a collapsed preview needs, so a streaming update sanitizes and
 * splits only its tail. Returns 0 when the part before the cut is blank (it would be trimmed, not counted).
 */
function tailCut(text: string, keep: number, structured = false): number {
	let end = text.length;
	let kept = 0;
	while (end > 0 && kept < keep) {
		const start = text.lastIndexOf("\n", end - 1) + 1;
		for (const line of sanitizeTerminalText(text.slice(start, end)).split("\n")) {
			const trimmed = line.trim();
			if (trimmed && (structured || !noticeLine(trimmed))) kept += 1;
		}
		end = start === 0 ? 0 : start - 1;
		if (kept >= keep) return /\S/.test(text.slice(0, start)) ? start : 0;
	}
	return 0;
}

const VITEST_FILES = /^Test Files\s+(\d+)\s+passed\b(.*)$/;
const VITEST_TESTS = /^Tests\s+(\d+)\s+passed\b(.*)$/;
const CARGO_TEST = /^test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored\b/;
const OXLINT_RESULT = /^Found (\d+) warnings? and (\d+) errors?\.$/;
const OX_FINISHED = /^Finished in ([^\s]+) on (\d+) files?\b/;
const JEST_SUITES = /^Test Suites:\s+(\d+)\s+passed,\s+(\d+)\s+total$/;
const JEST_TESTS = /^Tests:\s+(\d+)\s+passed,\s+(\d+)\s+total$/;
const PYTEST_OK = /^=*\s*(\d+)\s+passed(?:,\s*(\d+)\s+skipped)?\s+in\s+([\d.]+s)\s*=*$/;
const HAS_FAILURE = /\b(?:failed|errors?)\b/i;

/**
 * Extract a crisp 1-line passing summary badge from a successful (`exit 0`) test or check runner's output lines.
 * Returns undefined when no passing runner summary is recognized or any failure/error count is present.
 */
export function passingCheckSummary(lines: readonly string[]): string | undefined {
	let vitestFiles: number | undefined;
	let vitestTests: number | undefined;
	let cargoCount = 0;
	let cargoPassed = 0;
	let cargoIgnored = 0;
	let cargoFailed = false;
	let oxlintClean = false;
	let oxlintFailed = false;
	let oxFinished: { duration: string; files: number } | undefined;
	let jestSuites: number | undefined;
	let jestTests: number | undefined;
	let pytest: { passed: number; duration: string } | undefined;

	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;

		const vf = VITEST_FILES.exec(line);
		if (vf && !HAS_FAILURE.test(vf[2])) vitestFiles = Number(vf[1]);

		const vt = VITEST_TESTS.exec(line);
		if (vt && !HAS_FAILURE.test(vt[2])) vitestTests = Number(vt[1]);

		const cargo = CARGO_TEST.exec(line);
		if (cargo) {
			if (cargo[1] !== "ok" || Number(cargo[3]) > 0) {
				cargoFailed = true;
			} else {
				cargoCount++;
				cargoPassed += Number(cargo[2]);
				cargoIgnored += Number(cargo[4]);
			}
		}

		const oxlint = OXLINT_RESULT.exec(line);
		if (oxlint) {
			if (Number(oxlint[1]) === 0 && Number(oxlint[2]) === 0) oxlintClean = true;
			else oxlintFailed = true;
		}

		const ox = OX_FINISHED.exec(line);
		if (ox) oxFinished = { duration: ox[1], files: Number(ox[2]) };

		const js = JEST_SUITES.exec(line);
		if (js && js[1] === js[2]) jestSuites = Number(js[1]);

		const jt = JEST_TESTS.exec(line);
		if (jt && jt[1] === jt[2]) jestTests = Number(jt[1]);

		const py = PYTEST_OK.exec(line);
		if (py) pytest = { passed: Number(py[1]), duration: py[3] };
	}

	if (vitestFiles !== undefined && vitestTests !== undefined) {
		return `✓ ${plural(vitestFiles, "test file")}, ${plural(vitestTests, "test")} passed`;
	}
	if (vitestTests !== undefined) return `✓ ${plural(vitestTests, "test")} passed`;
	if (vitestFiles !== undefined) return `✓ ${plural(vitestFiles, "test file")} passed`;

	if (cargoCount > 0 && !cargoFailed) {
		return cargoIgnored > 0 ? `✓ ${cargoPassed} passed (${cargoIgnored} ignored)` : `✓ ${cargoPassed} passed`;
	}

	if (oxlintClean && !oxlintFailed) {
		return oxFinished
			? `✓ 0 errors, 0 warnings (${plural(oxFinished.files, "file")}, ${oxFinished.duration})`
			: "✓ 0 errors, 0 warnings";
	}
	if (oxFinished && !oxlintFailed) {
		return `✓ ${plural(oxFinished.files, "file")} (${oxFinished.duration})`;
	}

	if (jestSuites !== undefined && jestTests !== undefined) {
		return `✓ ${plural(jestSuites, "suite")}, ${plural(jestTests, "test")} passed`;
	}
	if (pytest) return `✓ ${pytest.passed} passed (${pytest.duration})`;

	return undefined;
}

/**
 * The `⎿` summary and body of a bash result: `exit 0 · 12 lines`, `exit 1 · 3 lines` (drawn as an error),
 * `timed out after 2m`. Octocode's status and truncation notices move into the summary; the body is the command output.
 * With `keep` (a collapsed preview), the body is only the tail holding the last `keep` output lines and `lines` counts
 * the whole body.
 */
export function bashOutcome(
	output: string,
	isError: boolean,
	running = false,
	keep?: number,
	facts?: BashToolDetails,
): { summary: string; body: string; lines?: number; spill?: string } {
	const structured = typeof facts?.output === "string";
	const firstBreak = output.indexOf("\n");
	const header = structured
		? null
		: BASH_HEADER.exec(output.slice(0, firstBreak === -1 ? undefined : firstBreak).trim());
	const text = structured
		? facts.output!
		: header
			? output.slice(firstBreak === -1 ? output.length : firstBreak + 1)
			: output;
	let status =
		facts?.termination === "timeout"
			? `timed out after ${formatDuration((facts.timeoutSeconds ?? 0) * 1000)}`
			: facts?.termination === "aborted"
				? "aborted"
				: facts?.termination === "terminated"
					? "terminated (no exit code)"
					: facts?.exitCode !== undefined && facts.exitCode !== null
						? `exit ${facts.exitCode}`
						: undefined;
	if (header) status ??= header[1].trim();
	let total = facts?.truncation?.totalLines ?? (header ? headerLines(header[0]) : undefined);
	let spill = facts?.fullOutputPath;
	// An error's message is its first line, so only a status-bearing result is read from its tail.
	const cut = keep !== undefined && (!isError || structured) ? tailCut(text, keep, structured) : 0;
	const head = text.slice(0, cut);
	// Lines before the cut, less the leading blank ones the body trims (`tailCut` keeps a cut only after output).
	const headLines =
		cut === 0 ? 0 : (head.match(LINE_BREAK)?.length ?? 0) - (/^\s*/.exec(head)![0].match(LINE_BREAK)?.length ?? 0);
	const body: string[] = [];
	for (const line of sanitizeTerminalText(cut === 0 ? text : text.slice(cut)).split("\n")) {
		const trimmed = line.trim();
		// Old session entries predate structured Bash facts; parse their host notices only.
		const match = structured ? null : BASH_STATUS.exec(trimmed);
		if (match) {
			status =
				match[1] !== undefined
					? `exit ${match[1]}`
					: match[2] !== undefined
						? `timed out after ${formatDuration(Number(match[2]) * 1000)}`
						: match[3] !== undefined
							? "terminated (no exit code)"
							: "aborted";
			continue;
		}
		if (!structured && TRUNCATION_NOTICE.test(trimmed)) {
			const of = /\bof (\d+)\b/.exec(trimmed);
			if (of) total = Number(of[1]);
			spill = /Full output: (.+?)\]$/.exec(trimmed)?.[1];
			continue;
		}
		if (!structured && trimmed.startsWith(RERUN_HINT)) continue;
		body.push(line);
	}
	while (body.length > 0 && body.at(-1)!.trim() === "") body.pop();
	while (cut === 0 && body.length > 0 && body[0].trim() === "") body.shift();
	if (!structured && body.length === 1 && body[0] === "(no output)") body.length = 0;
	if (isError && !status) {
		// Not a command status (a missing directory, a refused command): the message is the summary.
		return { summary: body.shift() ?? "failed", body: body.join("\n"), ...(spill ? { spill } : {}) };
	}
	const lines = headLines + body.length;
	const count = total ?? lines;
	const size = count === 0 ? "no output" : plural(count, "line");
	const passSummary =
		!isError && !running && (!status || status === "exit 0") && (facts?.exitCode === undefined || facts.exitCode === 0)
			? passingCheckSummary(body)
			: undefined;
	return {
		summary: running
			? `running · ${size}`
			: passSummary
				? `${status ?? "exit 0"} · ${passSummary} · ${size}`
				: `${status ?? "exit 0"} · ${size}`,
		body: body.join("\n"),
		...(cut > 0 ? { lines } : {}),
		...(spill ? { spill } : {}),
	};
}

export interface QueryOutcome {
	type: "edit" | "write" | "delete";
	path: string;
	reason: string;
	ok: boolean;
	message: string;
	diff?: string;
	/** An applied edit: the change in the file's line count. */
	lineDelta?: number;
	/** The new content's digest, when the agent knows the whole file: a following anchored edit names it. */
	sourceSha256?: string;
	/** A filesystem commit, even if a later step made this query fail. */
	receipt?: MutationReceipt;
}

export interface MutationReceipt {
	canonicalPath: string;
	toolCallId: string;
	operation: "edit" | "write" | "delete";
	digest: string | null;
	/** Digest of bytes this query checked before committing, null for new files. */
	beforeDigest: string | null;
	sessionId: string;
	epoch: string;
	revision: number;
}

/** Size hint for a query in the call line: how many replacements, or how long the new content is. */
export function querySize(query: { type?: string; edits?: unknown[]; content?: string } | undefined): string {
	if (query?.type === "edit" && Array.isArray(query.edits) && query.edits.length > 0)
		return ` · ${plural(query.edits.length, "edit")}`;
	if (query?.type === "write" && typeof query.content === "string") {
		// A final newline ends the last line rather than starting another, as editors and `wc -l` count.
		const content = query.content.endsWith("\n") ? query.content.slice(0, -1) : query.content;
		return ` · ${plural(content === "" ? 0 : content.split("\n").length, "line")}`;
	}
	return "";
}
