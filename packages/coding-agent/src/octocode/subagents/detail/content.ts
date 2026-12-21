import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { cutText } from "@octocodeai/octocode-common/text";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { labelValueRows } from "../../../theme/columns.ts";
import type { BadgeState } from "../../../theme/page-kit.ts";
import { shortPath } from "../../../utils/display-path.ts";
import { formatDuration } from "../../../utils/duration.ts";
import { cachedPercent, formatAgo, formatCost, formatTokenUsage } from "../../shared/format.ts";
import { firstLine } from "../../shared/util.ts";
import { formatContextShare, formatLiveDoing, formatModelBadge, formatRoleBadge } from "../../team/panel/telemetry.ts";
import type { MemberDetails } from "../../team/store/details.ts";
import { memberWorktree, worktreeLabel } from "../../worktree-paths/member-worktree.ts";
import { type RecentCall, type RecentThought, recentCallLines, type SessionInspection } from "./recent-calls.ts";

/** Messages to or from the agent shown on its page. */
const MESSAGES_SHOWN = 10;

export interface AgentDetailInput {
	member: Member;
	/** The viewing session's checkout: a worktree is named only when it differs. */
	here?: string;
	now: number;
	/** Its backlog item and transcript folder (`RunAudit.details`). */
	details?: MemberDetails;
	/** Recent team messages, newest first; those not to or from the agent are skipped. */
	traffic: readonly Traffic[];
	/** Where its finished report was written (`AgentRun.reportPath`). */
	reportPath?: string;
	/** Its last tool calls, newest first (`recent-calls.ts`). */
	calls?: readonly RecentCall[];
	/** Rich tail inspection of its session JSONL (thinking blocks, tool outputs, latest output, context tokens). */
	inspection?: SessionInspection;
	/** Known model context window in tokens, for `context %`. */
	contextWindow?: number;
}

export interface AgentDetail {
	state: BadgeState;
	/** One-line identity summary: `name · role · vendor/model:effort · worktree · item · spend · context % · cache %`. */
	summary: string;
	/** Label and value, in display order; a value may span lines. */
	facts: Array<[string, string]>;
}

const STATE: Record<Member["status"], BadgeState> = { working: "ready", idle: "off", settled: "off" };

/** `broken` for a failed run, `needs action` for one blocked, partial or waiting on the user. */
function stateOf(member: Member): BadgeState {
	if (member.outcome === "failed") return "broken";
	if (member.outcome === "blocked" || member.outcome === "partial" || member.waiting) return "attention";
	return STATE[member.status];
}

const clean = (text: string): string => visibleControls(text).trim();

function cleanMultilineFact(text: string): string {
	return text
		.split("\n")
		.map((line) => visibleControls(line).trimEnd())
		.join("\n")
		.trim();
}

function messageLine(message: Traffic, id: string, now: number): string {
	const arrow = message.from === id ? `to ${message.to.join(", ")}` : `from ${message.from}`;
	const urgent = message.state === "awaiting reply" ? "⚠ awaiting reply" : message.state;
	return `#${message.id} ${arrow} (${formatAgo(Math.max(0, now - message.at))}, ${urgent}): ${cutText(clean(firstLine(message.text)), 120, { chars: true })}`;
}

function formatThinkingFact(
	thoughts: readonly RecentThought[],
	liveActivity: string | undefined,
	now: number,
): string | undefined {
	const blocks: string[] = [];
	for (const thought of thoughts) {
		const age = thought.at !== undefined ? ` (${formatAgo(Math.max(0, now - thought.at))})` : "";
		const lines = thought.text.split("\n").filter(Boolean);
		if (lines.length === 0) continue;
		const formatted = lines.map((line, idx) => (idx === 0 ? `∴${age} ${line}` : `  ${line}`)).join("\n");
		blocks.push(formatted);
	}
	if (blocks.length > 0) return blocks.join("\n\n");
	if (liveActivity && /^Thinking:\s*(.+)/i.test(liveActivity.trim())) {
		return `∴ ${liveActivity.trim().replace(/^Thinking:\s*/i, "")}`;
	}
	return undefined;
}

function inspectHint(member: Member, details?: MemberDetails, sessionFile?: string, here?: string): string | undefined {
	const parts: string[] = [];
	if (member.sessionId) parts.push(`archive get sessionId="${member.sessionId}"`);
	if (sessionFile) parts.push(shortPath(sessionFile, here ?? member.checkout ?? member.cwd));
	else if (details?.transcripts) parts.push(shortPath(details.transcripts, here ?? member.checkout ?? member.cwd));
	parts.push("/messages");
	return parts.length > 1 ? parts.join(" · ") : undefined;
}

/** Everything the agent page shows about one agent: other processes' text, so control characters are escaped. */
export function agentDetail(input: AgentDetailInput): AgentDetail {
	const { member, now, details, traffic, inspection, contextWindow } = input;
	const calls = input.calls ?? inspection?.recentCalls;
	const cache = cachedPercent(member.cacheRead, member.input);
	const usage = formatTokenUsage(member);
	const cost = formatCost(member) || undefined;
	const folder = memberWorktree(member, input.here);
	const worktreeShort = folder ? worktreeLabel(folder) : member.branch;
	const place = [folder ? worktreeLabel(folder) : undefined, member.branch, member.cwd].filter(Boolean).join(" · ");
	const item = details?.item;
	const ctxShare = formatContextShare(inspection?.contextTokens, contextWindow);
	const modelBadge = formatModelBadge(member);

	const summaryParts = [
		member.id,
		formatRoleBadge(member),
		worktreeShort ? `worktree ${worktreeShort}` : undefined,
		item ? `B${item.seq}` : undefined,
		cost,
		ctxShare,
		cache !== undefined && member.cacheRead > 0 ? `${cache}% cached` : undefined,
	].filter(Boolean);
	const summary = clean(summaryParts.join(" · "));

	const messages = traffic
		.filter((message) => message.from === member.id || message.to.includes(member.id))
		.slice(0, MESSAGES_SHOWN)
		.map((message) => messageLine(message, member.id, now));

	const thinkingText = formatThinkingFact(inspection?.thinking ?? [], member.activity, now);
	const liveDoing = member.status === "working" ? formatLiveDoing(member) : undefined;
	const activityVal =
		member.status === "working"
			? (member.activity ?? liveDoing ?? "working")
			: member.waitingOn
				? `idle · waiting on ${member.waitingOn}`
				: "idle";

	const rows: Array<[string, string | undefined]> = [
		["name", member.id],
		["role", member.role + (member.parentId ? ` · parent ${member.parentId}` : "")],
		["model", member.model],
		["vendor / effort", modelBadge && modelBadge !== member.model ? modelBadge : undefined],
		[
			"status",
			[
				member.status,
				member.waiting ? `waiting on ${member.waiting === "approval" ? "an approval" : "a reply"}` : undefined,
				member.outcome ? `${member.outcome}${member.headline ? `: ${member.headline}` : ""}` : undefined,
			]
				.filter(Boolean)
				.join(" · "),
		],
		[
			"elapsed",
			`${formatDuration(Math.max(0, now - member.joinedAt))} · seen ${formatAgo(Math.max(0, now - member.updatedAt))}`,
		],
		[
			"tokens",
			usage
				? `${usage}${cache === undefined ? "" : ` · ${cache}% cached`}${ctxShare ? ` · ${ctxShare}` : ""} · ${member.toolCalls} tool calls`
				: ctxShare,
		],
		["cost", cost],
		["goal", member.goal],
		["item", item ? `B${item.seq} ${firstLine(item.title)}${item.more ? ` (+${item.more} more)` : ""}` : undefined],
		["activity", activityVal],
		["thinking", thinkingText],
		["recent calls", calls?.length ? recentCallLines(calls, now).join("\n") : undefined],
		["latest output", inspection?.lastOutput],
		["worktree", place || undefined],
		["holds", member.locks?.length ? member.locks.join(", ") : "no files reserved"],
		["messages", messages.length > 0 ? messages.join("\n") : "none in the last 10 minutes"],
		["transcripts", details?.transcripts],
		["report", input.reportPath],
		["inspect", inspectHint(member, details, inspection?.sessionFile, input.here)],
	];

	const multilineKeys = new Set(["goal", "thinking", "recent calls", "latest output", "messages"]);
	return {
		state: stateOf(member),
		summary,
		facts: rows
			.filter((row): row is [string, string] => Boolean(row[1]))
			.map(([label, value]) => [label, multilineKeys.has(label) ? cleanMultilineFact(value) : clean(value)]),
	};
}

/** The page as plain text, for sessions without a UI. */
export function agentDetailPageText(detail: AgentDetail): string {
	return labelValueRows(detail.facts).join("\n");
}
