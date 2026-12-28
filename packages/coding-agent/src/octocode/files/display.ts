import { diffStats } from "../shared/file-outcomes.ts";
import type { ToolDisplay, ToolDisplayBlock } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { ToolDisplayInput } from "../../core/features/types.ts";
import { formatDuration } from "../../utils/duration.ts";
import { plural } from "@octocodeai/octocode-common/clip";
import { contentText } from "../shared/util.ts";
import { endedOutcome, pathBlock } from "../render/display.ts";
import { fileChanges } from "../tool-input/file-input.ts";
import { isInformativeReason } from "../shared/reason.ts";
import { clip } from "../shared/text.ts";
import { parseJobMessage, readJobEnd } from "./bash-jobs/message.ts";
import { bashOutcome, querySize, type BashDetails, type QueryOutcome } from "./outcome.ts";

type BashArgs = { command?: string; timeout?: number; background?: boolean; type?: string };

const SHELL_PREAMBLE = /^set(?:\s+(?:[+-][efhkmnptuvxBCEHP]+|[+-][efhkmnptuvxBCEHP]*o\s+\w+))+$/;

/**
 * Single-line header summary for a shell script: skips comments and a leading `set -eu…` preamble when other commands
 * follow, joins line continuations with spaces and separate statements with `; `, and stops at a heredoc opener so the
 * heredoc body stays out of the header.
 */
export function commandSummary(command: string): string {
	const rawLines = command.split(/\r?\n/);
	const statements: string[] = [];
	let current = "";
	for (const raw of rawLines) {
		const trimmed = raw.trim();
		if (!trimmed || (!current && trimmed.startsWith("#"))) continue;
		if (trimmed.endsWith("\\") && !trimmed.endsWith("\\\\")) {
			current = `${current}${current ? " " : ""}${trimmed.slice(0, -1).trimEnd()}`;
			continue;
		}
		const full = `${current}${current ? " " : ""}${trimmed}`;
		current = "";
		statements.push(full);
		if (/(?:^|[^<])<<(?!<)/.test(full)) break;
	}
	if (current) statements.push(current);
	while (statements.length > 1 && SHELL_PREAMBLE.test(statements[0])) {
		statements.shift();
	}
	return statements.length > 0 ? statements.join("; ") : command;
}

/** `Bash(npm test) · background` / `⎿ exit 1 · 12 lines`, the command output, notices and the saved output path. */
export function bashDisplay({
	args,
	result,
	status,
}: ToolDisplayInput<BashArgs, BashDetails | undefined>): ToolDisplay {
	const asked = typeof args.timeout === "number" && args.timeout > 0 ? args.timeout : undefined;
	const meta = [args.background ? "background" : "", asked ? `timeout ${formatDuration(asked * 1000)}` : ""].filter(
		Boolean,
	);
	const command = typeof args.command === "string" ? args.command : "";
	const summary = command ? commandSummary(command) : "";
	const head: ToolDisplay = {
		title: args.type === "powershell" ? "PowerShell" : "Bash",
		...(summary ? { summary } : {}),
		...(meta.length ? { meta } : {}),
		kind: "execute",
		blocks: [],
	};
	if (!result) return head;
	const details: BashDetails = result.details ?? {};
	const failed = status === "failed";
	const notices: ToolDisplayBlock[] = (details.notices ?? []).map((notice) => ({
		type: "text",
		text: notice,
		tone: "muted",
	}));
	if (details.job && !failed)
		return {
			...head,
			outcome: {
				text: `job ${details.job} ${details.moved ? "moved to the background" : "started"} (pid ${details.pid ?? "?"})`,
			},
			blocks: [...notices, ...pathBlock(details.log, "log")],
		};
	const outcome = bashOutcome(contentText(result.content), failed, status === "running", undefined, details);
	const spill = details.fullOutputPath ?? outcome.spill;
	const stopped = details.termination === "aborted" || details.termination === "terminated";
	return {
		...head,
		outcome: {
			text: outcome.summary,
			...(failed ? { tone: "error" as const } : {}),
			...(failed && stopped ? { stopped: true as const } : {}),
		},
		blocks: [
			...(outcome.body
				? [
						{
							type: "output",
							text: outcome.body,
							...(command ? { command } : {}),
							...(typeof details.exitCode === "number" ? { exitCode: details.exitCode } : {}),
							...(details.termination === "timeout" ? { timedOut: true as const } : {}),
						},
					]
				: []),
			...notices,
			...pathBlock(spill),
		],
	};
}

/**
 * A finished background job: `Bash(bash-1: yarn build) · background`, `↳ <why>`, `⎿ finished after 3s`, its output tail;
 * the status header names its log. It reads the job's `details` (`bash-jobs/message.ts`); text alone shows the report's
 * first line as a failure.
 */
export function jobMessageDisplay(text: string, details?: unknown): ToolDisplay {
	const parsed = parseJobMessage(text);
	const end = readJobEnd(details);
	const facts = isRecord(details) ? details : {};
	const ok = end?.ok ?? false;
	const id = typeof facts.id === "string" ? facts.id : undefined;
	const command = typeof facts.command === "string" ? facts.command : undefined;
	const log = typeof facts.log === "string" ? facts.log : parsed.log;
	const summary = end ? `${end.how} after ${formatDuration(end.seconds * 1000)}` : parsed.head;
	const body = parsed.rest.join("\n").trim();
	return {
		title: "Bash",
		summary: id && command !== undefined ? `${id}: ${commandSummary(command)}` : parsed.head,
		meta: ["background"],
		kind: "execute",
		...(isInformativeReason(end?.why) ? { reason: clip(end?.why ?? "", 200) } : {}),
		outcome: endedOutcome(summary, ok, end?.interrupted === true),
		blocks: [
			...(body ? [{ type: "text" as const, text: body, preview: "tail" as const }] : []),
			...pathBlock(log, "log"),
		],
	};
}

type FileQuery = {
	type?: string;
	path?: string;
	movePath?: string;
	reason?: string;
	edits?: unknown[];
	content?: string;
};

/** `write a.ts`, `edit a.ts → b.ts`; under the title `Edit` an edit is its path alone. */
const target = (query: FileQuery | undefined, title: string) => {
	const verb = title === "Edit" && query?.type === "edit" ? "" : `${query?.type ?? "…"} `;
	return `${verb}${query?.path ?? ""}${query?.movePath ? ` → ${query.movePath}` : ""}`;
};

/**
 * `File(edit a.ts) · 2 edits`, `Edit(a.ts) · 2 edits` / per-file `+a -r` and the unified diff; failed changes listed with
 * their message.
 */
export function fileDisplay({
	toolName,
	args,
	result,
	status,
}: ToolDisplayInput<Record<string, unknown>, unknown>): ToolDisplay {
	const queries = fileChanges(args ?? {}) as FileQuery[];
	const locations = queries.flatMap((query) => (query.path ? [{ path: query.movePath ?? query.path }] : []));
	// As `renderFileCall` draws one change, its size is meta, not summary.
	const size = querySize(queries[0]).replace(/^ · /, "");
	const title = toolName === "edit" ? "Edit" : "File";
	const head: ToolDisplay = {
		title,
		...(queries.length === 1
			? { summary: target(queries[0], title), ...(size ? { meta: [size] } : {}) }
			: queries.length > 1
				? { summary: `${queries.length} changes` }
				: {}),
		...(queries.length > 1 ? { subjects: queries.map((query) => `${target(query, title)}${querySize(query)}`) } : {}),
		kind: "edit",
		...(locations.length ? { locations } : {}),
		blocks: [],
	};
	if (!result) return head;
	const outcomes = (
		isRecord(result.details) && Array.isArray(result.details.outcomes) ? result.details.outcomes : []
	) as QueryOutcome[];
	if (outcomes.length === 0) {
		// Every change failed: the tool threw with the numbered outcome list.
		const [summary = "", ...rest] = contentText(result.content)
			.split("\n")
			.map((line) => line.replace(/^\d+\. FAILED /, ""));
		return {
			...head,
			outcome: { text: summary, ...(status === "failed" ? { tone: "error" as const } : {}) },
			blocks: rest.join("\n").trim() ? [{ type: "text", text: rest.join("\n") }] : [],
		};
	}
	const files = outcomes
		.filter((outcome) => outcome.ok && outcome.diff)
		.map((outcome) => {
			const stats = diffStats(outcome.diff!);
			const operation =
				outcome.type === "delete"
					? ("delete" as const)
					: outcome.type === "write" && outcome.receipt?.beforeDigest === null
						? ("add" as const)
						: ("modify" as const);
			return { path: outcome.path, operation, additions: stats.added, removals: stats.removed, patch: outcome.diff! };
		});
	const failures = outcomes.filter((outcome) => !outcome.ok);
	const applied = outcomes.length - failures.length;
	const blocks: ToolDisplayBlock[] = [];
	if (files.length)
		blocks.push({
			type: "diff",
			text: files.map((file) => `${file.path} +${file.additions} -${file.removals}\n${file.patch}`).join("\n"),
			files,
		});
	if (failures.length)
		blocks.push({
			type: "list",
			text: failures.map((outcome) => `${outcome.type} ${outcome.path}: ${outcome.message}`).join("\n"),
			items: failures.map((outcome) => {
				const [first = "", ...rest] = outcome.message.split("\n");
				const detail = rest.join("\n").trim();
				return {
					text: `${outcome.type} ${outcome.path}: ${first}`,
					...(detail ? { detail } : {}),
					state: "failed" as const,
				};
			}),
		});
	return {
		...head,
		...(outcomes.length > 1
			? {
					outcome: {
						text:
							applied === outcomes.length
								? `Applied ${plural(applied, "change")}`
								: `Applied ${applied} of ${plural(outcomes.length, "change")}`,
						...(applied < outcomes.length ? { tone: "warning" as const } : {}),
					},
				}
			: outcomes[0] && !outcomes[0].ok
				? {
						outcome: {
							text: outcomes[0].message.split("\n")[0] || `${outcomes[0].type} ${outcomes[0].path} failed`,
							tone: "error" as const,
						},
					}
				: {}),
		blocks,
	};
}
