import type { Team } from "../team/session.ts";
import { HEARTBEAT_MS } from "../team/session/activity.ts";
import { memberWorktree } from "../worktree-paths/member-worktree.ts";
import { descendants } from "../team/panel/roster.ts";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";

/** The team inputs a workspace runtime reads. */
export interface TeamOperations {
	members(): Member[];
	/** The coordinator's own team row (the session's agent, which `members()` leaves out). */
	self?(): Member | undefined;
	traffic(): Traffic[];
	/** Whether a message involves this session or its agents; the team's history is shared by every session. */
	involves?(): (message: Traffic) => boolean;
	/**
	 * Changes whenever time alone can change `members()` or `traffic()` (liveness and recent traffic expire without a
	 * database write). Without it the snapshot cannot be stamped and the server compares serialized snapshots.
	 */
	expiry?(): string;
}

/**
 * The team inputs of a workspace snapshot, with the expiry stamp the team's own view uses (it re-reads each heartbeat).
 * The team database is shared by every session in the workspace, so, like the terminal panel, the web view lists only
 * this session's descendants (`descendants`) and the messages that involve this session or them.
 */
export function teamView(team: Team, withSelf = false): TeamOperations {
	const involves = () => {
		const mine = new Set(descendants(team.snapshot().members, team.id).map((member) => member.id));
		if (team.id) mine.add(team.id);
		return (message: Traffic) => mine.has(message.from) || message.to.some((id) => mine.has(id));
	};
	return {
		...(withSelf ? { self: () => team.members().find((member) => member.id === team.id) } : {}),
		members: () => {
			const all = team.members();
			const home = all.find((member) => member.id === team.id)?.checkout;
			return descendants(all, team.id).map((member) => {
				const worktree = memberWorktree(member, home);
				return worktree ? { ...member, worktree } : member;
			});
		},
		traffic: () => {
			const { traffic } = team.snapshot();
			return traffic.filter(involves());
		},
		involves,
		expiry: () => String(Math.trunc(Date.now() / HEARTBEAT_MS)),
	};
}
