import { clip } from "@octocodeai/octocode-common/clip";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { hostRender } from "../host.ts";
import type { McpToolRenderers } from "../host/types.ts";

/** Keys whose text the call's purpose line shows, so the call row never repeats it. */
const PURPOSE_KEYS = ["reason", "mainGoal", "reasoning"] as const;
/** Characters of the title's argument summary. */
const SUMMARY_CHARS = 60;

function withoutPurpose(record: Record<string, unknown>): Record<string, unknown> {
	const copy = { ...record };
	for (const key of PURPOSE_KEYS) if (typeof copy[key] === "string" && copy[key].trim()) delete copy[key];
	return copy;
}

/** The call's arguments without its purpose text, top level and inside each query. */
function callArguments(args: unknown): unknown {
	if (!isRecord(args)) return args;
	const copy = withoutPurpose(args);
	if (Array.isArray(copy.queries))
		copy.queries = copy.queries.map((query: unknown) => (isRecord(query) ? withoutPurpose(query) : query));
	return copy;
}

const scalar = (value: unknown): string | undefined =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const count = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
const PATH_KEYS = ["path", "fullPath", "filePath", "file"] as const;

export interface PrimaryTarget {
	summary: string;
	locations?: Array<{ path: string; line?: number }>;
}

/** `text` on one line, cut to `SUMMARY_CHARS` with an ellipsis. */
const clipSummary = (value: string): string => clip(value.replace(/\s+/g, " "), SUMMARY_CHARS);

function recordPath(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	for (const key of PATH_KEYS) {
		const path = text(value[key]);
		if (path !== undefined) return path;
	}
	return undefined;
}

/** The file a call named: a path argument of its own or of its first query (`queries: [{ path }]`). */
export function firstQueryPath(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	return recordPath(args) ?? (Array.isArray(args.queries) ? recordPath(args.queries[0]) : undefined);
}

function lineRange(query: Record<string, unknown>): { suffix: string; line?: number } {
	const range = Array.isArray(query.ranges) && isRecord(query.ranges[0]) ? query.ranges[0] : query;
	const start = count(range.startLine);
	const end = count(range.endLine);
	if (start !== undefined) return { suffix: end !== undefined ? `:${start}-${end}` : `:${start}`, line: start };
	const line = count(query.line);
	return line === undefined ? { suffix: "" } : { suffix: `:${line}`, line };
}

function targetOf(query: Record<string, unknown>): PrimaryTarget | undefined {
	const owner = text(query.owner);
	const repo = text(query.repo);
	if (owner && repo) {
		const ref = text(query.ref);
		const inRepo = text(query.path);
		return { summary: clipSummary(`${owner}/${repo}${ref ? `@${ref}` : inRepo ? `:${inRepo}` : ""}`) };
	}
	const path = recordPath(query);
	if (path) {
		const { suffix, line } = lineRange(query);
		return { summary: clipSummary(`${path}${suffix}`), locations: [{ path, ...(line === undefined ? {} : { line }) }] };
	}
	const keywords = Array.isArray(query.keywords)
		? query.keywords.filter((word) => typeof word === "string").join(" ")
		: undefined;
	const packageName = text(query.packageName);
	const match = Array.isArray(query.matchString) ? text(query.matchString[0]) : undefined;
	const version = text(query.version);
	const summary =
		text(query.rgCommand) ??
		text(query.pattern) ??
		match ??
		text(keywords) ??
		text(query.query) ??
		text(query.url) ??
		(packageName ? `${packageName}${version ? `@${version}` : ""}` : undefined);
	return summary ? { summary: clipSummary(summary) } : undefined;
}

/**
 * What a call is about, for its header: the path with its line range, the repository, or the search term of the call
 * (or of its first query), without purpose text; a batch adds `+N more`. Else the first scalar arguments as `key=value`.
 */
export function primaryTarget(args: unknown): PrimaryTarget {
	if (!isRecord(args)) return { summary: "" };
	const top = withoutPurpose(args);
	const queries = Array.isArray(top.queries) ? top.queries : [];
	const first = queries.length > 0 && isRecord(queries[0]) ? withoutPurpose(queries[0]) : top;
	const found = targetOf(first);
	const more = queries.length > 1 ? ` +${queries.length - 1} more` : "";
	if (found) return { ...found, summary: `${found.summary}${more}` };
	const pairs = Object.entries(first)
		.flatMap(([key, value]) => {
			const shown = scalar(value);
			return shown === undefined ? [] : [`${key}=${shown}`];
		})
		.join(" ");
	return { summary: `${clipSummary(pairs)}${more}` };
}

const callSummary = (args: unknown): string => primaryTarget(args).summary;

/** A `server/tool` label as a row names it: the tool is the title, the server its metadata; another label is the title. */
export function labelParts(label: string): { title: string; server?: string } {
	const slash = label.lastIndexOf("/");
	if (slash <= 0 || slash === label.length - 1) return { title: label };
	return { title: label.slice(slash + 1), server: label.slice(0, slash) };
}

/**
 * The call row of an MCP tool labeled `server/tool`: the shared tool header, `localSearch(…) · octocode`, with the
 * arguments below it when expanded.
 */
export function renderMcpCall(label: string): NonNullable<McpToolRenderers["renderCall"]> {
	const { title, server } = labelParts(label);
	return (args, theme, context) => {
		const shown = callArguments(args);
		const detail = context.expanded
			? hostRender().formatToolCallWithArgs("", shown, theme, true).split("\n").slice(1)
			: [];
		return hostRender().toolHeader(theme, context, title, callSummary(shown), {
			lines: detail,
			...(server ? { meta: server } : {}),
		});
	};
}
