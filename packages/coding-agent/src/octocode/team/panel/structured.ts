import type { TerminalAgentRow, TerminalAgentsWidget } from "@octocodeai/octocode-contracts";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { terminalMainMark } from "../../shared/entity.ts";
import type { WorkRow } from "../../shared/running-work.ts";
import { needsYou } from "./attention.ts";
import { safe } from "./compact.ts";
import type { Finished } from "./compact.ts";
import { keepRows, peers as peerSessions, roster } from "./roster.ts";
import { panelState } from "./state.ts";

/** Builds structured `host.widgets` payload so Rust renders spinners and elapsed clocks natively without Node `animationClock` IPC. */
export function buildStructuredWidget(
	members: Member[],
	work: readonly WorkRow[],
	selfId: string | undefined,
	traffic: Traffic[],
	finished: Finished[],
	now: number,
): TerminalAgentsWidget | null {
	const needs = needsYou(members, traffic, selfId);
	const { others, tree, doneAt } = roster(members, selfId, now, finished, needs);
	const rows: TerminalAgentRow[] = [];
	let header: string | undefined;
	let more: number | undefined;
	let footer: string | undefined;

	if (others.length > 0 && selfId) {
		const liveCount = others.filter((member) => !doneAt.has(member.id)).length;
		header = `${terminalMainMark()} ${safe(selfId, 64)}${liveCount > 0 ? ` · ${liveCount} agent${liveCount === 1 ? "" : "s"}` : ""}`;
		const shown = keepRows(tree, 6, now);
		if (tree.length > shown.length) more = tree.length - shown.length;
		for (const [idx, entry] of shown.entries()) {
			const st = panelState(entry, now);
			const prefix =
				entry.depth <= 1 ? (idx === shown.length - 1 ? "└─ " : "├─ ") : `${"  ".repeat(entry.depth - 1)}└─ `;
			const detail = entry.member.activity?.trim() || entry.member.goal?.trim() || entry.end?.headline?.trim();
			const startedAt = st.state === "running" ? entry.member.joinedAt : undefined;
			const durationMs =
				entry.doneAt !== undefined && entry.member.joinedAt > 0
					? Math.max(0, entry.doneAt - entry.member.joinedAt)
					: undefined;
			rows.push({
				id: entry.member.id,
				prefix,
				name: safe(entry.member.id, 48),
				...(entry.member.role ? { role: safe(entry.member.role, 32) } : {}),
				state: st.state,
				...(detail ? { detail: safe(detail, 120) } : {}),
				...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
			});
		}
		const peerMembers = peerSessions(members, selfId, now);
		if (peerMembers.length > 0) {
			footer = `${peerMembers.length} peer${peerMembers.length === 1 ? "" : "s"}: ${peerMembers
				.slice(0, 2)
				.map((p) => safe(p.id, 32))
				.join(", ")}`;
		}
	}

	for (const item of work) {
		const state =
			item.mark === "queued" || item.mark === "held" ? "pending" : item.kind === "timer" ? "waiting" : "running";
		const detail = item.detail?.trim() || item.title.trim();
		rows.push({
			id: `${item.kind}:${item.id}`,
			name: safe(item.id, 48),
			state,
			...(detail ? { detail: safe(detail, 120) } : {}),
			...(item.startedAt !== undefined && item.startedAt >= 0 ? { startedAt: item.startedAt } : {}),
		});
	}

	if (!header && rows.length === 0 && !footer) return null;
	return {
		...(header ? { header } : {}),
		rows,
		...(more ? { more } : {}),
		...(footer ? { footer } : {}),
	};
}
