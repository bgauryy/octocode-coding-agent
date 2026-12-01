import type { Member } from "@octocodeai/octocode-contracts/team";
import { type MemberDetails, memberDetails } from "./details.ts";
import { STALLED_LISTED_MS } from "./limits.ts";
import { type ProcessIdentity, retireOwned, saveMember } from "./members.ts";
import {
	type AgentDb,
	type AgentRun,
	type ResolvedAgent,
	type RunOutcome,
	type RunStart,
	agentEvents,
	agentRuns,
	agents,
	type Db,
	resolveAgent,
} from "../../../../../db/src/api.ts";

export interface PooledMemberRetire {
	readonly id: string;
	readonly now: number;
	readonly owner?: ProcessIdentity;
	readonly reason?: agentEvents.EndReason;
}

/** The presence side of the agent database as the lifecycle needs it: the event cursor, this connection's own writes, and the parent's end hint. */
export class Presence {
	private readonly agent: AgentDb;
	private readonly db: Db;
	/** The team whose events this side reads (`teamScope`). */
	private readonly team: string;

	/** The machine file: session rows. */
	private readonly machine: Db;
	private readonly workspace: agents.MemberWorkspace | undefined;

	constructor(agent: AgentDb, team: string, machine: Db = agent.db, workspace?: agents.MemberWorkspace) {
		this.agent = agent;
		this.db = agent.db;
		this.team = team;
		this.machine = machine;
		this.workspace = workspace;
	}

	/**
	 * Coalesce all pooled subagent joins, heartbeats and retirements accumulated during one tick into a single
	 * `BEGIN IMMEDIATE` transaction (`PoolTeamMux`), eliminating N-way `SQLITE_BUSY` contention on `workspaces.db`.
	 */
	flushPooledBatch(
		upserts: readonly Member[],
		retirements: readonly PooledMemberRetire[],
		lifecycle?: agentEvents.LifecycleContext,
		afterRetire?: (retired: boolean, id: string) => void,
	): void {
		if (!this.workspace || (upserts.length === 0 && retirements.length === 0)) return;
		const workspace = this.workspace;
		this.agent.transaction(() => {
			for (const member of upserts) saveMember(this.db, this.team, workspace, member, lifecycle);
			for (const item of retirements) {
				const retired = retireOwned(this.db, item.id, item.now, item.owner, item.reason);
				afterRetire?.(retired, item.id);
			}
		});
	}

	/** The newest presence event now. */
	head = (): number => agentEvents.head(this.db);

	/** This team's presence events after `after`, oldest first. */
	since = (after: number): agentEvents.EventRow[] => agentEvents.since(this.db, after, { team: this.team });

	/** Calls `listener` with the sequences each transaction of this connection appended; the returned function stops it. */
	onWrite = (listener: (from: number, to: number) => void): (() => void) => this.agent.onEvents(listener);

	/** Leaves `hint` on the row of child `id`, in its own transaction: whoever retires the row names that reason; whether a row took it. */
	hint(id: string, hint: agentEvents.EndReason): boolean {
		return this.agent.transaction(() => agents.setEndHint(this.db, id, hint));
	}

	/**
	 * `stalled` update events for the members that run but have been silent for `STALLED_LISTED_MS`: one per episode, whichever
	 * process notices first (`agents.noteState` keys it by the heartbeat the silence began at), and none when nothing is silent.
	 */
	noteStalled(silent: readonly Member[], now: number): void {
		const long = silent.filter((member) => now - member.updatedAt >= STALLED_LISTED_MS);
		if (long.length > 0)
			this.agent.transaction(() => long.forEach((m) => agents.noteState(this.db, m.id, "stalled", now)));
	}

	/** The parent starts child `start.agentId`: its run opens in this workspace. Returns the run id. */
	beginRun = (start: Omit<RunStart, "workspaceId">, workspaceId: string): string =>
		this.agent.transaction(() => agentRuns.begin(this.db, { ...start, workspaceId }));

	/** The parent's word on the latest run of `agentId` (`agentRuns.finish`); whether a run took it. */
	finishRun = (agentId: string, outcome: RunOutcome): boolean =>
		this.agent.transaction(() => agentRuns.finish(this.db, agentId, outcome));

	/** The runs that began last, newest first. */
	runs = (filter: { workspaceId?: string; agentId?: string; limit?: number } = {}): AgentRun[] =>
		agentRuns.recent(this.db, filter);

	/** The runs started for backlog item `seq` of `workspaceId`, newest first. */
	runsForItem = (workspaceId: string, seq: number): AgentRun[] => agentRuns.forItem(this.db, workspaceId, seq);

	/** Each member's backlog item, transcript and shell-log folders (`details.ts`), read from `workspaceId`. */
	details = (members: readonly Member[], workspaceId: string): Map<string, MemberDetails> =>
		memberDetails(this.db, this.machine, workspaceId, members);

	/** The agent `ref` names, live or past (`resolveAgent`), read from `workspaceId`. */
	resolve = (ref: string, workspaceId: string): ResolvedAgent | undefined =>
		resolveAgent(this.db, ref, workspaceId, this.machine);
}
