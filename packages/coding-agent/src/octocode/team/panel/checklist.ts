import type { Member } from "@octocodeai/octocode-contracts/team";
import type { FeatureContext } from "../../../core/features/index.ts";
import { billingFacts, runBilling } from "../../../core/usage-totals.ts";
import {
	type ChecklistStore,
	memberToChecklistItem,
	publishChecklistAgents,
	workRowToChecklistItem,
} from "../../shared/checklist.ts";
import type { RunningWork, WorkRow } from "../../shared/running-work.ts";
import { type LiveAgentsStore, publishLiveAgents } from "../../shared/team-spend.ts";
import { FINISHED_MS } from "./compact.ts";
import type { AgentEnd, FinishedTracker } from "./finished.ts";
import { descendants, liveMembers } from "./roster.ts";

/** Background and foreground subagents with no live team row yet. */
export function unlistedSubagents(
	work: RunningWork,
	liveIds: ReadonlySet<string>,
	finished: FinishedTracker,
): WorkRow[] {
	const gone = new Set(finished.finished.map((entry) => entry.member.id));
	const queued = new Map(work.queued().map((row) => [row.id, row]));
	const foreground = work.foreground().filter((name) => !work.background().includes(name));
	return [...work.background(), ...foreground]
		.filter((name) => !liveIds.has(name) && !gone.has(name))
		.map((id): WorkRow => {
			const wait = queued.get(id);
			return wait
				? { kind: "agent", id, title: wait.title, mark: wait.held ? "held" : "queued" }
				: { kind: "agent", id, title: foreground.includes(id) ? "running" : "running in the background" };
		});
}

/** Computes this session's live descendants (bridging through recently finished parents) and updates `finished` + `live`. */
export function refreshLiveMembers(
	members: Member[],
	self: string | undefined,
	finished: FinishedTracker,
	liveStore: LiveAgentsStore,
	ctx: FeatureContext | undefined,
	error: unknown,
	now: number,
): Member[] {
	const compute = (): Member[] => {
		const known = new Set(members.map((member) => member.id));
		const left = finished.finished
			.filter((entry) => now - entry.at <= FINISHED_MS && !known.has(entry.member.id))
			.map((entry) => entry.member);
		const leftIds = new Set(left.map((member) => member.id));
		return liveMembers(
			descendants([...members, ...left], self).filter((member) => !leftIds.has(member.id)),
			now,
		);
	};
	let live = compute();
	if (!error) {
		finished.update(self, members, live, now);
		live = compute();
		finished.update(self, members, live, now);
		const facts = ctx ? billingFacts(ctx) : undefined;
		publishLiveAgents(
			liveStore,
			facts ? live.map((member) => ({ ...member, billing: runBilling(member, facts) })) : live,
		);
	}
	return live;
}

/** Tracks wave-retained finished subagents and publishes live, unlisted and finished rows to `ChecklistStore`. */
export class WaveChecklist {
	private readonly store: ChecklistStore;
	private readonly finished: FinishedTracker;
	private readonly endOf: (id: string) => AgentEnd | undefined;
	private readonly waveFinished = new Map<string, { member: Member; at: number; end?: AgentEnd }>();
	private turnActive = false;

	constructor(store: ChecklistStore, finished: FinishedTracker, endOf: (id: string) => AgentEnd | undefined) {
		this.store = store;
		this.finished = finished;
		this.endOf = endOf;
	}

	/** Clears finished subagents from a completed prior wave when a new turn starts with no active subagents. */
	noteTurnStart(hasActiveSubagents: boolean, selfId: string | undefined, publish: () => void): void {
		this.turnActive = true;
		if (!hasActiveSubagents && (this.waveFinished.size > 0 || this.finished.finished.length > 0)) {
			this.waveFinished.clear();
			this.finished.clear(selfId);
			publish();
		}
	}

	/** Marks the end of a foreground turn and refreshes wave retention. */
	noteTurnEnd(publish: () => void): void {
		if (!this.turnActive) return;
		this.turnActive = false;
		publish();
	}

	forget(ids: readonly string[]): void {
		for (const id of ids) this.waveFinished.delete(id);
	}

	restore(ended: ReadonlyArray<{ member: Member; end?: AgentEnd }>, now: number): void {
		for (const { member, end } of ended) {
			this.waveFinished.set(member.id, { member, at: now, ...(end ? { end } : {}) });
		}
	}

	reset(): void {
		this.waveFinished.clear();
		this.turnActive = false;
		publishChecklistAgents(this.store, []);
	}

	publish(live: readonly Member[], unlisted: readonly WorkRow[], now: number): void {
		const liveById = new Set(live.map((member) => member.id));
		this.syncFinished(liveById);
		const unlistedIds = new Set(unlisted.map((row) => row.id));
		const waveActive = this.turnActive || live.length > 0 || unlisted.length > 0;
		const finishedRows = [...this.waveFinished.values()]
			.filter(
				(entry) =>
					!liveById.has(entry.member.id) &&
					!unlistedIds.has(entry.member.id) &&
					(waveActive || now - entry.at <= FINISHED_MS),
			)
			.map((entry) =>
				memberToChecklistItem(entry.member, {
					ended: true,
					outcome: entry.end?.outcome ?? entry.member.outcome,
					headline: entry.end?.headline ?? entry.member.headline,
				}),
			);
		publishChecklistAgents(this.store, [
			...live.map((member) => memberToChecklistItem(member)),
			...unlisted.map((row) => workRowToChecklistItem(row, now)),
			...finishedRows,
		]);
	}

	private syncFinished(liveById: ReadonlySet<string>): void {
		for (const id of liveById) this.waveFinished.delete(id);
		for (const entry of this.finished.finished) {
			if (liveById.has(entry.member.id)) continue;
			const prev = this.waveFinished.get(entry.member.id);
			const end = this.endOf(entry.member.id) ?? entry.end ?? prev?.end;
			this.waveFinished.set(entry.member.id, {
				member: entry.member,
				at: prev?.at ?? entry.at,
				...(end ? { end } : {}),
			});
		}
		for (const [id, entry] of this.waveFinished) {
			const latestEnd = this.endOf(id);
			if (latestEnd && latestEnd !== entry.end) {
				this.waveFinished.set(id, { ...entry, end: latestEnd });
			}
		}
	}
}
