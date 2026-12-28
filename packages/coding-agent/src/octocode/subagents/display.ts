import type { ToolDisplay, ToolDisplayBlock } from "@octocodeai/octocode-contracts";
import type { ToolDisplayInput } from "../../core/features/types.ts";
import { displayText, pathBlock, textResultDisplay } from "../render/display.ts";
import { fencedParts, withoutSourceHeader } from "../shared/fence.ts";
import { withoutProvider } from "./model.ts";
import type { SetupPick } from "../../core/features/index.ts";
import { doneSummary, finishedStats, runStats, usageTotals } from "./render.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { formatDuration } from "../shared/format.ts";
import { clip, plural } from "../shared/text.ts";
import { displayReport } from "./report-display.ts";
import { AGENT_RESULT_TYPE } from "../shared/messages.ts";
import { contentText } from "../shared/util.ts";
import { itemTitle, withItemTitlesIn } from "../render/item-titles.ts";
import { presentAgentReport, taskReport } from "./presentation.ts";
import { fullReportText } from "./report-full.ts";
import { childCacheLabel } from "./cache-monitor.ts";
import { agentState, headerOverride, runPhase } from "./render-state.ts";
import type { ResultDetails, RunDetails } from "./run-types.ts";

interface AgentArgs {
	task?: string;
	goal?: string;
	model?: string;
	background?: boolean;
	isolate?: string | boolean;
}

/**
 * `Agent(goal · model · isolated) · background`, the prompt one expand away; while it runs its stats and latest steps,
 * then its outcome, stats and Markdown report.
 */
export function agentTaskDisplay(input: ToolDisplayInput<AgentArgs, RunDetails | undefined>): ToolDisplay {
	const { args, result, status } = input;
	const details = result?.details;
	const model = withoutProvider(details?.model) ?? args.model;
	const summary = [
		args.goal,
		model,
		args.isolate ? (details?.id ? `isolated · worktree ${details.id}` : "isolated") : "",
	]
		.filter(Boolean)
		.join(" · ");
	const head: ToolDisplay = {
		title: "Agent",
		...(summary ? { summary } : {}),
		...(args.background ? { meta: ["background"] } : {}),
		kind: "agent",
		...(args.task ? { preface: [{ type: "markdown", text: args.task }] } : {}),
		blocks: [],
	};
	if (!result) return head;
	const raw = displayText(result);
	const report = taskReport(raw, details);
	if (!details && status !== "failed")
		return report === undefined
			? textResultDisplay(head, input)
			: { ...head, blocks: [{ type: "markdown", text: report }] };
	if (status === "failed" || !details) {
		if (report === undefined) return textResultDisplay(head, input);
		return {
			...head,
			state: "failed",
			outcome: { text: details?.id ? `Failed · ${details.id}` : "Failed", tone: "error" },
			blocks: [{ type: "markdown", text: report }],
		};
	}
	const body = report ?? raw;
	const state = headerOverride(agentState(details));
	const marked = state ? { ...head, state } : head;
	if (status === "running" && details.status === "waiting")
		return { ...marked, outcome: { text: body, tone: "muted" } };
	if (status === "running") {
		const steps: ToolDisplayBlock[] = [
			...(details.cache
				? [
						{
							type: "text" as const,
							text: `Last request cache: ${childCacheLabel(details.cache.latest)}`,
							tone: "muted" as const,
						},
					]
				: []),
			...details.activity.slice(-3).map((line) => ({ type: "text" as const, text: line, tone: "muted" as const })),
			...(details.thinking ? [{ type: "text" as const, text: `✻ ${details.thinking}…`, tone: "muted" as const }] : []),
			...pathBlock(details.shot, "screenshot"),
		];
		const what = runPhase(details);
		return {
			...marked,
			outcome: {
				text: what ? `${what} (${runStats(details)})` : runStats(details),
				...(details.stopping || details.waiting ? { tone: "warning" as const } : {}),
			},
			blocks: steps,
		};
	}
	if (details.status === "background") {
		const note = body.split("\n").slice(1).join("\n").trim();
		return {
			...marked,
			outcome: {
				text: `${details.queued ? "Queued in the background" : "Running in the background"} as ${details.id}`,
			},
			blocks: note ? [{ type: "text", text: note }] : [],
		};
	}
	const stats = finishedStats(details, details);
	return {
		...marked,
		outcome: { text: doneSummary(details, true), ...(state === "failed" ? { tone: "error" as const } : {}) },
		blocks: [
			...(body.trim() ? [{ type: "markdown" as const, text: body }] : []),
			...(stats ? [{ type: "text" as const, text: stats, tone: "muted" as const }] : []),
		],
	};
}

/** Characters of the goal a report's summary shows. */
const GOAL_ROW_CHARS = 60;

/**
 * A background subagent's report as a card, like the tool row it came from: `Agent(id · goal)`, its outcome and the report
 * as Markdown; the prompt is one expand away.
 */
export function agentMessageDisplay(message: { content?: unknown; details?: unknown }): ToolDisplay {
	const details = asRecord(message.details) as Partial<ResultDetails>;
	const presentation = presentAgentReport(message.content, details);
	const footer =
		fencedParts(withoutSourceHeader(contentText(message.content)).split("\n").slice(1).join("\n"))?.footer ?? "";
	// The model reads the head of a long report; the user reads all of it from the saved version.
	const everything = withItemTitlesIn(fullReportText(details) ?? presentation.body, footer, itemTitle);
	// Collapsed, the latest report leads without its outcome word; the older ones come with the prompt, one expand away.
	const latest = displayReport(everything, false);
	const report = latest.text;
	const earlier = latest.earlier > 0 ? displayReport(everything, true).text : "";
	const stopped = details.status === "stopped";
	const state = headerOverride(agentState(details));
	const stats = finishedStats(usageTotals(details), details);
	const failed = details.status === "failed" || stopped;
	return {
		title: "Agent",
		summary: [details.id ?? "background", details.goal && clip(details.goal, GOAL_ROW_CHARS)]
			.filter(Boolean)
			.join(" · "),
		meta: [
			"background",
			...(details.durationMs === undefined || details.durationMs < 1_000
				? []
				: [formatDuration(details.durationMs, true)]),
		],
		kind: "agent",
		...(state ? { state } : stopped ? { state: "stopped" as const } : {}),
		...(details.task?.trim() || earlier
			? {
					preface: [
						...(details.task?.trim() ? [{ type: "markdown" as const, text: details.task }] : []),
						...(earlier ? [{ type: "markdown" as const, text: earlier }] : []),
					],
				}
			: {}),
		outcome: {
			text: presentation.summary,
			...(failed ? { tone: "error" as const } : {}),
			...(stopped ? { stopped: true as const } : {}),
		},
		blocks: [
			...(latest.earlier > 0
				? [{ type: "text" as const, text: `+${plural(latest.earlier, "earlier report")}`, tone: "muted" as const }]
				: []),
			...(report.trim() ? [{ type: "markdown" as const, text: report }] : []),
			...(stats ? [{ type: "text" as const, text: stats, tone: "muted" as const }] : []),
		],
	};
}

/** Describes background subagent reports (`AGENT_RESULT_TYPE` custom messages) in the transcript. */
export function registerAgentMessageRenderer(api: SetupPick<"renderers", "message">): void {
	api.renderers.message(AGENT_RESULT_TYPE, agentMessageDisplay);
}
