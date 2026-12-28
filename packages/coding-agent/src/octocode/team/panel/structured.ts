import { clip, firstLine } from "@octocodeai/octocode-common/clip";
import type { TerminalAgentRow, TerminalAgentsWidget } from "@octocodeai/octocode-contracts";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { shortPath } from "../../../utils/display-path.ts";
import {
	cachedPercent,
	formatAgo,
	formatCost,
	formatTokens,
	formatTokenUsage,
	newPromptTokens,
	toolCallCount,
} from "../../shared/format.ts";
import type { WorkRow } from "../../shared/running-work.ts";
import type { SessionInspection } from "../session-tail.ts";
import { worktreeLabel } from "../../worktree-paths/member-worktree.ts";
import type { MemberDetails } from "../store/details.ts";
import { activityText } from "./activity.ts";
import { needsYou } from "./attention.ts";
import { type Finished, safe } from "./compact.ts";
import { keepRows, peers as peerSessions, roster } from "./roster.ts";
import { type Need, panelState } from "./state.ts";
import {
	agentTraffic,
	formatContextShare,
	formatLiveDoing,
	formatModelBadge,
	formatRoleBadge,
	formatTaskTitle,
	formatTrafficLine,
	type PanelTelemetry,
	RAW_THINKING,
} from "./telemetry.ts";

function formatClosedRowDetail(options: {
	member: Member;
	headline?: string;
	isDone: boolean;
	isolatedFolder?: string;
	item?: MemberDetails["item"];
	latestThought?: string;
	need?: Need;
	pendingAskCount: number;
}): string | undefined {
	const { member, headline, isDone, isolatedFolder, item, latestThought, need, pendingAskCount } = options;
	const title = formatTaskTitle(member, item);
	const doing = isDone ? undefined : formatLiveDoing(member, latestThought);
	const parts: string[] = [];

	if (isDone) {
		if (title && headline && headline !== title) parts.push(`${clip(title, 44)} · ${clip(headline, 64)}`);
		else if (headline) parts.push(clip(headline, 96));
		else if (title) parts.push(clip(title, 96));
	} else if (title && doing) {
		parts.push(`${clip(title, 38)} · ${doing}`);
	} else if (title) {
		parts.push(clip(title, 96));
	} else if (doing) {
		parts.push(doing);
	}

	if (!isDone && isolatedFolder) parts.push(`⎇ ${clip(worktreeLabel(isolatedFolder), 20)}`);
	if (pendingAskCount > 0) parts.push(`✉ ${pendingAskCount} awaiting reply`);
	else if (need?.kind === "approval") parts.push("⚠ needs approval");
	else if ((member.pending ?? 0) > 0) parts.push(`✉ ${member.pending} unread`);

	const joined = parts.join(" · ").trim();
	return joined ? safe(joined, 160) : undefined;
}

function formatExpandedSublines(options: {
	member: Member;
	headline?: string;
	isDone: boolean;
	isolatedFolder?: string;
	now: number;
	details?: MemberDetails;
	latestThought?: string;
	inspection?: SessionInspection;
	contextWindow?: number;
	traffic: readonly Traffic[];
}): string[] {
	const { member, headline, isDone, isolatedFolder, now, details, latestThought, inspection, contextWindow, traffic } =
		options;
	const lines: string[] = [];

	const fullTitle = formatTaskTitle(member, details?.item);
	if (fullTitle) lines.push(safe(fullTitle, 160));
	if (headline && headline !== fullTitle) lines.push(safe(headline, 160));

	const metaParts: string[] = [];
	const badge = formatModelBadge(member);
	if (badge) metaParts.push(badge);
	if (isolatedFolder) metaParts.push(`worktree ${worktreeLabel(isolatedFolder)}`);
	const cost = formatCost(member);
	if (cost) metaParts.push(cost);
	const tok = formatTokenUsage(member);
	if (tok) metaParts.push(tok);
	const cachePct = cachedPercent(member.cacheRead, member.input);
	if (cachePct !== undefined && member.cacheRead > 0) metaParts.push(`${cachePct}% cached`);
	const ctxShare = formatContextShare(inspection?.contextTokens, contextWindow);
	if (ctxShare) metaParts.push(ctxShare);
	if (member.toolCalls > 0) metaParts.push(toolCallCount(member.toolCalls));
	if (metaParts.length > 0) lines.push(safe(`meta: ${metaParts.join(" · ")}`, 160));

	if (!isDone && member.locks && member.locks.length > 0) {
		const held = member.locks.slice(0, 3).map((p) => shortPath(p, member.checkout ?? member.cwd));
		lines.push(safe(`holds: ${held.join(", ")}${member.locks.length > 3 ? ` +${member.locks.length - 3}` : ""}`, 160));
	}

	const latestSessionThought = inspection?.thinking[0];
	const thoughtBlock = latestSessionThought?.text || latestThought;
	if (thoughtBlock) {
		const age = latestSessionThought?.at ? ` (${formatAgo(Math.max(0, now - latestSessionThought.at))})` : "";
		const rawLines = thoughtBlock.split("\n").filter(Boolean).slice(0, 3);
		rawLines.forEach((line, idx) => {
			lines.push(safe(idx === 0 ? `∴${age} ${clip(line, 130)}` : `∴ ${clip(line, 130)}`, 160));
		});
	}

	const activeClean =
		!isDone && member.activity && !RAW_THINKING.test(member.activity.trim())
			? activityText(member.activity, [member.cwd, member.checkout])
			: undefined;
	if (activeClean && activeClean.length > 64) lines.push(safe(`now: ${clip(activeClean, 140)}`, 160));

	if (inspection && inspection.recentCalls.length > 0) {
		for (const call of inspection.recentCalls.slice(0, 2)) {
			const age = call.at ? ` (${formatAgo(Math.max(0, now - call.at))})` : "";
			const head = `${call.name}${call.args ? ` ${call.args}` : ""}${age}`;
			const out = call.output ? ` → ${call.isError ? "✗ " : "✓ "}${clip(call.output, 72)}` : "";
			lines.push(safe(`↳ ${head}${out}`, 160));
		}
	}

	if (inspection?.lastOutput && !headline) {
		lines.push(safe(`out: ${clip(firstLine(inspection.lastOutput), 130)}`, 160));
	}

	for (const msg of agentTraffic(traffic, member.id, 2)) {
		lines.push(formatTrafficLine(msg, now, member.id, 72));
	}

	if (member.sessionId || details?.transcripts || inspection?.sessionFile) {
		const archiveRef = member.sessionId ? ` · archive session:${member.sessionId.slice(0, 8)}` : "";
		lines.push(safe(`inspect: /agents ${member.id}${archiveRef}`, 160));
	}

	return lines;
}

/** A message nobody has to act on or wait for: `/messages` still lists it. */
const settled = (msg: Traffic) => msg.state === "delivered" || msg.state === "answered";

function formatWidgetFooter(
	peers: readonly Member[],
	traffic: readonly Traffic[],
	selfId: string | undefined,
	shownIds: ReadonlySet<string>,
	now: number,
): string | undefined {
	const parts: string[] = [];
	const relevant = traffic.filter(
		(msg) =>
			(selfId !== undefined && (msg.from === selfId || msg.to.includes(selfId))) ||
			shownIds.has(msg.from) ||
			msg.to.some((t) => shownIds.has(t)),
	);
	const unanswered = relevant.filter((msg) => msg.state === "awaiting reply");
	const firstUnanswered = unanswered[0];
	const firstRelevant = relevant[0];
	if (firstUnanswered) {
		parts.push(
			unanswered.length === 1
				? formatTrafficLine(firstUnanswered, now, undefined, 52)
				: `${unanswered.length} awaiting reply · ${formatTrafficLine(firstUnanswered, now, undefined, 40)}`,
		);
	} else if (firstRelevant && !settled(firstRelevant)) {
		parts.push(formatTrafficLine(firstRelevant, now, undefined, 52));
	}
	if (peers.length > 0) {
		parts.push(
			`${peers.length} peer${peers.length === 1 ? "" : "s"}: ${peers
				.slice(0, 2)
				.map((p) => safe(p.id, 32))
				.join(", ")}`,
		);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Builds structured `host.widgets` payload so Rust renders spinners and elapsed clocks natively without Node
 * `animationClock` IPC. Agent rows are clickable: a click reports the row's `lineIndex` (its index in `rows`), and an
 * agent in `expanded` shows deep-down identity, `∴` thinking, recent tool calls + outputs, and inter-agent messages.
 */
export function buildStructuredWidget(
	members: Member[],
	work: readonly WorkRow[],
	selfId: string | undefined,
	traffic: Traffic[],
	finished: Finished[],
	now: number,
	expanded: ReadonlySet<string> = new Set(),
	telemetry?: PanelTelemetry,
): TerminalAgentsWidget | null {
	const needs = needsYou(members, traffic, selfId);
	const { others, tree, doneAt } = roster(members, selfId, now, finished, needs);
	const rows: TerminalAgentRow[] = [];
	let header: string | undefined;
	let totals: string | undefined;
	let more: number | undefined;
	let footer: string | undefined;
	const shownIds = new Set<string>();

	if (others.length > 0 && selfId) {
		const liveCount = others.filter((member) => !doneAt.has(member.id)).length;
		const doneCount = others.length - liveCount;
		const rowLimit = liveCount >= 4 ? Math.min(8, liveCount + 2) : 8;
		const shown = keepRows(tree, rowLimit, now);
		if (tree.length > shown.length) more = tree.length - shown.length;
		// One agent's own row says all a head would, except that its cost has no price.
		const headed = others.length > 1 || others.some((member) => member.unpriced);

		for (const entry of shown) {
			shownIds.add(entry.member.id);
			const st = panelState(entry, now);
			const isDone = entry.doneAt !== undefined;
			// Tree lines only where an agent hangs under another agent.
			const prefix = entry.depth > 0 ? `${"  ".repeat(entry.depth - 1)}└─ ` : undefined;

			const details = telemetry?.details?.get(entry.member.id);
			const latestThought = telemetry?.thoughts?.get(entry.member.id);
			const inspection = telemetry?.inspections?.get(entry.member.id);
			const contextWindow = telemetry?.contextWindows?.get(entry.member.id);
			const agentMsgs = agentTraffic(traffic, entry.member.id, 4);
			const unanswered = isDone ? [] : agentMsgs.filter((msg) => msg.state === "awaiting reply");

			const detail = formatClosedRowDetail({
				member: entry.member,
				headline: entry.end?.headline,
				isDone,
				isolatedFolder: entry.isolated?.folder,
				item: details?.item,
				latestThought,
				need: entry.need,
				pendingAskCount: unanswered.length,
			});

			const startedAt = st.state === "running" ? entry.member.joinedAt : undefined;
			const durationMs =
				entry.doneAt !== undefined && entry.member.joinedAt > 0
					? Math.max(0, entry.doneAt - entry.member.joinedAt)
					: undefined;

			const modelBadge = formatModelBadge(entry.member);
			const roleBadge = formatRoleBadge(entry.member);
			const memberTokens = newPromptTokens(entry.member) + entry.member.output;
			const memberCost = entry.member.cost > 0 ? entry.member.cost : undefined;
			const sublines = expanded.has(entry.member.id)
				? formatExpandedSublines({
						member: entry.member,
						headline: entry.end?.headline,
						isDone,
						isolatedFolder: entry.isolated?.folder,
						now,
						details,
						latestThought,
						inspection,
						contextWindow,
						traffic,
					})
				: unanswered[0]
					? [formatTrafficLine(unanswered[0], now, entry.member.id, 84)]
					: [];

			rows.push({
				id: entry.member.id,
				...(prefix ? { prefix } : {}),
				name: safe(entry.member.id, 48),
				...(roleBadge ? { role: safe(roleBadge, 56) } : {}),
				...(modelBadge ? { model: safe(modelBadge, 40) } : {}),
				state: st.state,
				...(detail ? { detail: safe(detail, 160) } : {}),
				...(memberTokens > 0 ? { tokens: Math.round(memberTokens) } : {}),
				...(memberCost !== undefined ? { cost: memberCost } : {}),
				...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
				...(sublines.length > 0 ? { sublines } : {}),
				clickable: true,
				lineIndex: rows.length,
			});
		}

		const openAsks = traffic.filter(
			(msg) => msg.state === "awaiting reply" && (msg.to.includes(selfId) || shownIds.has(msg.from)),
		).length;
		let waveTokens = 0;
		let waveCost = 0;
		let waveUnpriced = false;
		for (const member of others) {
			waveTokens += newPromptTokens(member) + member.output;
			if (member.cost > 0) waveCost += member.cost;
			if (member.unpriced) waveUnpriced = true;
		}
		if (headed) {
			const counts: string[] = [];
			if (liveCount > 0) counts.push(`${liveCount} active`);
			if (doneCount > 0) counts.push(`${doneCount} done`);
			if (openAsks > 0) counts.push(`✉ ${openAsks} ask${openAsks === 1 ? "" : "s"}`);
			header = `Agents ${counts.join(" · ")}`;
			const spend: string[] = [];
			if (waveTokens > 0) spend.push(`${formatTokens(waveTokens)} tok`);
			const waveSpend = formatCost({ cost: waveCost, unpriced: waveUnpriced });
			if (waveSpend) spend.push(waveSpend);
			if (spend.length > 0) totals = spend.join(" · ");
		}

		const peerMembers = peerSessions(members, selfId, now);
		footer = formatWidgetFooter(peerMembers, traffic, selfId, shownIds, now);
	}

	for (const item of work) {
		const state =
			item.mark === "queued" || item.mark === "held" ? "pending" : item.kind === "timer" ? "waiting" : "running";
		// Why it runs, then what runs: `/jobs` cuts a long command, so the row keeps it.
		const detail = [item.title, item.detail]
			.map((part) => safe(part?.trim(), 120))
			.filter(Boolean)
			.join(" · ");
		rows.push({
			id: `${item.kind}:${item.id}`,
			name: safe(item.id, 48),
			state,
			...(detail ? { detail } : {}),
			...(item.startedAt !== undefined && item.startedAt >= 0 ? { startedAt: item.startedAt } : {}),
		});
	}

	if (!header && rows.length === 0 && !footer) return null;
	return {
		...(header ? { header } : {}),
		rows,
		...(totals ? { totals } : {}),
		...(more ? { more } : {}),
		...(footer ? { footer } : {}),
	};
}

/** Maps each clickable structured row's `lineIndex` back to its agent id. */
export function indexStructuredRows(agents: TerminalAgentsWidget | null | undefined): Map<number, string> {
	const index = new Map<number, string>();
	if (!agents) return index;
	for (const row of agents.rows) {
		if (row.clickable && row.lineIndex !== undefined) index.set(row.lineIndex, row.id);
	}
	return index;
}
