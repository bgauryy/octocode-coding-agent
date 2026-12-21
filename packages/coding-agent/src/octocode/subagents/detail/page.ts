import { clip } from "@octocodeai/octocode-common/clip";
import type { ActivityTone } from "@octocodeai/octocode-contracts";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { CommandContext } from "../../../core/features/index.ts";
import { activityBadge, badge } from "../../../theme/page-kit.ts";
import { say } from "../../shared/commands.ts";
import { formatAgo, formatCost } from "../../shared/format.ts";
import { type PageSection, showCommandPage } from "../../shared/page.ts";
import { firstLine } from "../../shared/util.ts";
import { agentTraffic, formatLiveDoing, formatRoleBadge, formatTaskTitle } from "../../team/panel/telemetry.ts";
import type { Team } from "../../team/session.ts";
import { routedModel } from "../model.ts";
import { type AgentDetail, agentDetail, agentDetailPageText } from "./content.ts";
import { findMember } from "./lookup.ts";
import { inspectTranscript } from "./recent-calls.ts";

const MSG_ROW_PREFIX = "msg:";

/** A live agent's activity tone, as the agents panel draws it: what waits on someone first. */
export function memberTone(
	member: Pick<Member, "outcome" | "waiting" | "status">,
	hasPendingAsk = false,
): ActivityTone {
	if (member.outcome === "failed") return "error";
	if (member.waiting || hasPendingAsk) return "waiting";
	return member.status === "working" ? "working" : "idle";
}

/** The page of one live agent, read fresh from the team and its session transcript tail. */
function read(team: Team, member: Member, ctx: CommandContext): AgentDetail {
	const { members, traffic } = team.snapshot();
	const live = members.find((candidate) => candidate.id === member.id) ?? member;
	const self = members.find((candidate) => candidate.id === team.id);
	const details = team.audit.details([live]).get(live.id);
	const inspection =
		details?.transcripts && live.sessionId
			? inspectTranscript(details.transcripts, live.sessionId, { callLimit: 6, thoughtLimit: 3 })
			: undefined;
	const allModels = ctx.modelRegistry?.getAll?.();
	const contextWindow = live.model && allModels ? routedModel(live.model, allModels)?.contextWindow : undefined;

	return agentDetail({
		member: live,
		here: self?.checkout,
		now: Date.now(),
		details,
		traffic,
		reportPath: team.audit.recent(1, live.id)[0]?.reportPath,
		inspection,
		contextWindow,
	});
}

/** Shows the page (Escape goes back) or, without a UI, prints it. Returns after the user leaves. */
async function show(team: Team, member: Member, ctx: CommandContext, nested: boolean): Promise<void> {
	const detail = read(team, member, ctx);
	if (!ctx.hasUI) return say(ctx, agentDetailPageText(detail));
	const state = badge(detail.state);
	await showCommandPage(ctx.ui, {
		title: `Agent ${member.id} · ${state.text}`,
		facts: [{ label: "identity", value: detail.summary }, ...detail.facts.map(([label, value]) => ({ label, value }))],
		sections: [],
		nested,
	});
}

/** `/agents <name>`: the page of the live agent the name picks, or the reason none is. */
export async function openAgent(team: Team, name: string, ctx: CommandContext): Promise<void> {
	const found = findMember(team.members(), name);
	if ("error" in found) return say(ctx, found.error, "warning");
	await show(team, found.member, ctx, false);
}

function pickerRowDetail(
	member: Member,
	item: { seq: number; title: string } | undefined,
	traffic: readonly Traffic[],
): { detail: string; pendingAsks: number } {
	const roleBadge = formatRoleBadge(member);
	const title = formatTaskTitle(member, item ? { ...item, why: "", more: 0 } : undefined);
	const doing = member.status === "working" ? formatLiveDoing(member) : undefined;
	const cost = formatCost(member);
	const pendingAsks = agentTraffic(traffic, member.id, 4).filter((m) => m.state === "awaiting reply").length;

	const parts = [
		roleBadge,
		title ? clip(title, 48) : undefined,
		doing ? clip(doing, 52) : undefined,
		cost || undefined,
		pendingAsks > 0 ? `✉ ${pendingAsks} ask` : undefined,
	].filter(Boolean);
	return { detail: parts.join(" · "), pendingAsks };
}

function messageSection(
	traffic: readonly Traffic[],
	members: readonly Member[],
	selfId: string | undefined,
	now: number,
): PageSection | undefined {
	if (traffic.length === 0) return undefined;
	const memberIds = new Set(members.map((m) => m.id));
	const shown = traffic.slice(0, 6);
	return {
		heading: "Recent inter-agent messages (Enter opens agent)",
		rows: shown.map((msg) => {
			const targetAgent =
				msg.from !== selfId && memberIds.has(msg.from)
					? msg.from
					: (msg.to.find((id) => id !== selfId && memberIds.has(id)) ?? msg.from);
			const age = formatAgo(Math.max(0, now - msg.at));
			const urgent = msg.state === "awaiting reply";
			return {
				id: `${MSG_ROW_PREFIX}${msg.id}:${targetAgent}`,
				name: `#${msg.id} ${msg.from} → ${msg.to.join(", ")}`,
				detail: `${age} · "${clip(firstLine(msg.text).trim(), 72)}"`,
				badge: msg.state,
				tone: urgent ? "warning" : "muted",
			};
		}),
	};
}

/** `/agents` in a session with a UI: a list to pick an agent from, plus live inter-agent messages; Escape returns here. */
export async function pickAgent(team: Team, ctx: CommandContext): Promise<void> {
	let initialId: string | undefined;
	for (;;) {
		const { members, traffic } = team.snapshot();
		if (members.length === 0) return say(ctx, "No agents have joined in this repository.");
		const now = Date.now();
		const detailsMap = team.audit.details(members);
		const sections: PageSection[] = [
			{
				heading: "Pick an agent for deep-down thinking, tool outputs & messages",
				rows: members.map((member) => {
					const det = detailsMap.get(member.id);
					const { detail, pendingAsks } = pickerRowDetail(member, det?.item, traffic);
					const shown = activityBadge(memberTone(member, pendingAsks > 0));
					return {
						id: member.id,
						name: member.id,
						detail,
						badge: shown.text,
						tone: shown.tone,
					};
				}),
			},
		];
		const msgs = messageSection(traffic, members, team.id, now);
		if (msgs) sections.push(msgs);

		const choice = await showCommandPage(ctx.ui, {
			title: "Agents",
			sections,
			...(initialId ? { initialId } : {}),
		});
		if (!choice) return;
		initialId = choice.id;
		const targetId = choice.id.startsWith(MSG_ROW_PREFIX)
			? choice.id.slice(choice.id.indexOf(":", MSG_ROW_PREFIX.length) + 1)
			: choice.id;
		const member = members.find((candidate) => candidate.id === targetId);
		if (member) await show(team, member, ctx, true);
	}
}
