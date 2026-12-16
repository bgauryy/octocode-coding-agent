import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import { needsYou } from "./attention.ts";
import type { Finished } from "./compact.ts";
import type { Moving } from "./motion.ts";
import { peers, roster } from "./roster.ts";
import { panelState } from "./state.ts";

/** The marks the team rows draw at `now`: each agent's, and while there are agents, this session's and its peers'. */
export function teamMarks(
	members: Member[],
	traffic: Traffic[],
	selfId: string | undefined,
	finished: Finished[],
	now: number,
): Moving[] {
	const { tree } = roster(members, selfId, now, finished, needsYou(members, traffic, selfId));
	if (tree.length === 0) return [];
	const self = members.filter((member) => member.id === selfId);
	return [
		...tree.map((entry): Moving => panelState(entry, now)),
		...[...self, ...peers(members, selfId, now)].map((member): Moving => panelState({ member, depth: 0 }, now)),
	];
}
