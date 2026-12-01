import { plural } from "../shared/text.ts";
import { type Sample, sampleAnchors } from "./errors-samples.ts";
import { paginate } from "./transcripts.ts";

/** Days shown in the trend, the latest ones. */
const TREND_DAYS = 14;

/** What the next call to the same tool, later in the same transcript, was. */
export interface Followed {
	/** It succeeded: the mistake was corrected, or the call changed. */
	ok: number;
	/** It failed too. */
	error: number;
	/** There was none: the session ended or moved on. */
	none: number;
}

export interface ErrorGroup {
	tool: string;
	signature: string;
	/** A bash command's own failure, not a refusal or a tool mistake. */
	command: boolean;
	followed: Followed;
	count: number;
	sessions: Set<string>;
	models: Map<string, number>;
	first: string;
	last: string;
	samples: Sample[];
}

export interface HistoryErrors {
	sessions: number;
	transcripts: number;
	/** Sessions whose record names no transcript this session may read. */
	unread: number;
	/** The ISO time results were counted from, when a window was asked for. */
	since?: string;
	results: number;
	errors: number;
	/** Tool results per tool, errors included. */
	resultsByTool: Map<string, number>;
	errorsByTool: Map<string, number>;
	errorsByModel: Map<string, number>;
	/** Tool results and errors per UTC day (`YYYY-MM-DD`). */
	byDay: Map<string, { results: number; errors: number }>;
	groups: ErrorGroup[];
}

const ranked = (counts: Map<string, number>): Array<[string, number]> => [...counts].sort((a, b) => b[1] - a[1]);
const percent = (part: number, whole: number): string => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "0%");
const dayOf = (iso: string): string => iso.slice(0, 10) || "?";

/** What the next call to the group's tool did after its errors: succeeded (the mistake was corrected), failed again, or never came. */
function followedLine({ tool, followed, count }: ErrorGroup): string {
	const part = (label: string, n: number) => `${label} ${n} (${percent(n, count)})`;
	return `next ${tool} call: ${part("ok", followed.ok)} · ${part("error again", followed.error)} · ${part("none", followed.none)}`;
}

/** The errors as text: totals, error rates by tool, model and day, then the groups ranked by count, paged. */
export function renderErrors(found: HistoryErrors, page = 1): { text: string; page: number; pages: number } {
	const { results, errors } = found;
	const commandErrors = found.groups.reduce((sum, group) => sum + (group.command ? group.count : 0), 0);
	const days = [...found.byDay].sort((a, b) => a[0].localeCompare(b[0])).slice(-TREND_DAYS);
	const summary = [
		`${plural(errors, "tool error")} in ${plural(results, "tool result")} (${percent(errors, results)})${found.since ? ` since ${found.since}` : ""}, from ${plural(found.transcripts, "transcript")} of ${plural(found.sessions, "session")}; ${plural(found.unread, "session")} without a readable transcript.`,
		`By tool: ${
			ranked(found.errorsByTool)
				.map(([tool, count]) => {
					const total = found.resultsByTool.get(tool) ?? count;
					return `${tool} ${count}/${total} (${percent(count, total)})`;
				})
				.join(" · ") || "none"
		}`,
		...(commandErrors
			? [
					`Of the ${plural(errors, "error")}, ${commandErrors} (${percent(commandErrors, errors)}) are a bash command's own failure (a test, linter or formatter exiting non-zero: the work, not a tool mistake); those groups come after the refusals and tool mistakes.`,
				]
			: []),
		`By model: ${
			ranked(found.errorsByModel)
				.map(([model, count]) => `${model} ${count}`)
				.join(" · ") || "none"
		}`,
		`By day (UTC, latest ${TREND_DAYS}): ${
			days
				.map(([day, count]) => `${day} ${count.errors}/${count.results} (${percent(count.errors, count.results)})`)
				.join(" · ") || "none"
		}`,
	];
	const blocks = found.groups.map((group, index) => ({
		heading: `## ${index + 1}. ${group.tool} · ${plural(group.count, "error")} · ${plural(group.sessions.size, "session")} · ${dayOf(group.first)} → ${dayOf(group.last)}${group.command ? " · command failure" : ""}`,
		lines: [
			group.signature,
			followedLine(group),
			`models: ${ranked(group.models)
				.map(([model, count]) => `${model} ${count}`)
				.join(" · ")}`,
			...group.samples.flatMap((sample) => [
				`- ${sample.session} · ${sample.at || "?"} · ${sample.call}: ${sample.text}`,
				...(sample.emitted ? [`  emitted: ${sample.emitted}`] : []),
				...sampleAnchors(sample),
			]),
			"",
		],
	}));
	const pages = paginate([{ lines: [...summary, ""] }, ...blocks]);
	const index = Math.min(Math.max(page, 1), pages.length);
	return { text: pages[index - 1] ?? "", page: index, pages: pages.length };
}
