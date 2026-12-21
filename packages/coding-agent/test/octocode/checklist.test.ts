import type { BacklogTask } from "@octocodeai/octocode-contracts/backlogs";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { describe, expect, it, vi } from "vitest";
import type { FeatureContext } from "../../src/core/features/index.ts";
import { BridgeFooter } from "../../src/modes/rust-tui/footer.ts";
import {
	agentResult,
	createAgentTallyStore,
	mergeReadyNotice,
	noteAgentResult,
	setMergeReady,
	tallyCounts,
} from "../../src/octocode/shared/agent-tally.ts";
import {
	checklistItems,
	checklistOf,
	createChecklistStore,
	memberToChecklistItem,
	publishChecklistAgents,
	publishChecklistSteps,
	tasksToChecklistItems,
	taskToChecklistItem,
	workRowToChecklistItem,
} from "../../src/octocode/shared/checklist.ts";
import { RunningWork } from "../../src/octocode/shared/running-work.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import type { Team } from "../../src/octocode/team/session.ts";

function makeTask(overrides: Partial<BacklogTask> = {}): BacklogTask {
	return {
		ref: "T1",
		seq: 1,
		rowId: 1,
		owner: { kind: "item", ref: "B602" },
		position: 0,
		goal: "Wire checklist frames",
		reason: "Keep TUI working panel accurate",
		state: "todo",
		result: "",
		createdAt: 1_000,
		updatedAt: 2_000,
		version: 1,
		...overrides,
	};
}

function makeMember(overrides: Partial<Member> = {}): Member {
	return {
		id: "curious-osprey",
		pid: 4242,
		parentId: "main-1",
		role: "implementer",
		goal: "Fix Rust TUI design system",
		status: "working",
		joinedAt: 10_000,
		updatedAt: 12_000,
		toolCalls: 0,
		input: 0,
		cacheRead: 0,
		output: 0,
		cost: 0,
		unpriced: false,
		...overrides,
	};
}

describe("live checklist store and mappers", () => {
	it("combines steps before subagents, skips no-op publishes, and scopes stores per owner", () => {
		const ownerA = {};
		const ownerB = {};
		expect(checklistOf(ownerA)).toBe(checklistOf(ownerA));
		expect(checklistOf(ownerA)).not.toBe(checklistOf(ownerB));

		const store = createChecklistStore();
		const listener = vi.fn();
		store.subscribe(listener);

		publishChecklistSteps(store, [{ id: "T1", label: "Step 1", state: "running", kind: "step", startedAt: 500 }]);
		publishChecklistSteps(store, [{ id: "T1", label: "Step 1", state: "running", kind: "step", startedAt: 999 }]);
		// `startedAt` is preserved at 500, so the second publish is a no-op!
		expect(listener).toHaveBeenCalledTimes(1);

		publishChecklistAgents(store, [
			{ id: "a1", label: "a1: Subagent", state: "running", kind: "subagent", startedAt: 700 },
		]);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(checklistItems(store.getState()).map((row) => [row.id, row.kind, row.startedAt])).toEqual([
			["T1", "step", 500],
			["a1", "subagent", 700],
		]);
	});

	it("keeps task.owner.ref out of detail, prefixes refs only across multiple items, omits dropped tasks, and reflects pending callbacks", () => {
		const ongoing = makeTask({ ref: "T1", state: "ongoing", updatedAt: 4_200 });
		expect(taskToChecklistItem(ongoing)).toEqual({
			id: "T1",
			label: "Wire checklist frames",
			state: "running",
			kind: "step",
			startedAt: 4_200,
		});

		const callbackPending = makeTask({
			ref: "T2",
			state: "done",
			updatedAt: 6_000,
			callbacks: {
				before: [{ prompt: "Check snapshot", completed: { at: 5_000, by: "main", result: "ok" } }],
				after: [{ prompt: "Verify tests" }],
			},
		});
		expect(taskToChecklistItem(callbackPending)).toEqual({
			id: "T2",
			label: "Wire checklist frames",
			state: "running",
			kind: "step",
			detail: "before 1/1 · after 0/1",
			startedAt: 6_000,
		});

		const callbackSettled = makeTask({
			ref: "T3",
			state: "done",
			callbacks: {
				before: [],
				after: [{ prompt: "Verify tests", completed: { at: 7_000, by: "main", result: "passed" } }],
			},
		});
		expect(taskToChecklistItem(callbackSettled)).toEqual({
			id: "T3",
			label: "Wire checklist frames",
			state: "done",
			kind: "step",
		});

		const singleItemRows = tasksToChecklistItems([
			makeTask({ ref: "T1", state: "done", goal: "First" }),
			makeTask({ ref: "T2", state: "dropped", goal: "Dropped" }),
			makeTask({ ref: "T3", state: "todo", goal: "Third" }),
		]);
		expect(singleItemRows.map((row) => [row.id, row.label, row.state])).toEqual([
			["T1", "First", "done"],
			["T3", "Third", "pending"],
		]);

		const multiItemRows = tasksToChecklistItems([
			makeTask({ ref: "T1", owner: { kind: "item", ref: "B602" }, goal: "Host wiring" }),
			makeTask({ ref: "T2", owner: { kind: "item", ref: "B603" }, goal: "Theme parity" }),
		]);
		expect(multiItemRows.map((row) => row.label)).toEqual(["B602 · Host wiring", "B603 · Theme parity"]);
	});

	it("preserves running startedAt across step/subagent edits and strips startedAt once settled", () => {
		const store = createChecklistStore();
		publishChecklistSteps(store, [taskToChecklistItem(makeTask({ ref: "T1", state: "ongoing", updatedAt: 1_500 }))]);
		publishChecklistSteps(store, [
			taskToChecklistItem(makeTask({ ref: "T1", state: "ongoing", goal: "Edited goal", updatedAt: 9_000 })),
		]);
		expect(store.getState().steps[0]).toMatchObject({ id: "T1", label: "Edited goal", startedAt: 1_500 });

		publishChecklistSteps(store, [taskToChecklistItem(makeTask({ ref: "T1", state: "done", updatedAt: 12_000 }))]);
		expect(store.getState().steps[0]?.startedAt).toBeUndefined();
	});

	it("maps member outcomes, headlines, finished-without-outcome, live idle, and unlisted work rows accurately", () => {
		expect(
			memberToChecklistItem(makeMember({ status: "working" }), {
				ended: true,
				outcome: "failed",
				headline: "Cargo test failed on tree.rs",
			}),
		).toEqual({
			id: "curious-osprey",
			label: "curious-osprey: Fix Rust TUI design system",
			state: "failed",
			kind: "subagent",
			detail: "Cargo test failed on tree.rs",
		});

		expect(
			memberToChecklistItem(makeMember({ status: "working" }), {
				ended: true,
				outcome: "stopped",
				headline: "Interrupted by user",
			}),
		).toEqual({
			id: "curious-osprey",
			label: "curious-osprey: Fix Rust TUI design system",
			state: "stopped",
			kind: "subagent",
			detail: "Interrupted by user",
		});

		// Finished entry whose DB row disappeared before explicit outcome was written must never remain "running".
		expect(memberToChecklistItem(makeMember({ status: "working", outcome: undefined }), { ended: true }).state).toBe(
			"done",
		);

		// Live idle subagent without outcome maps to "waiting", never "pending".
		expect(memberToChecklistItem(makeMember({ status: "idle", waiting: undefined, outcome: undefined })).state).toBe(
			"waiting",
		);
		expect(memberToChecklistItem(makeMember({ status: "settled", outcome: undefined })).state).toBe("done");

		expect(
			workRowToChecklistItem({ kind: "agent", id: "queued-1", title: "Audit CSS", mark: "queued" }, 5_000),
		).toEqual({
			id: "queued-1",
			label: "queued-1: Audit CSS",
			state: "pending",
			kind: "subagent",
			detail: "queued",
		});
		expect(
			workRowToChecklistItem({ kind: "agent", id: "held-1", title: "Wait for B602", mark: "held" }, 5_000),
		).toEqual({
			id: "held-1",
			label: "held-1: Wait for B602",
			state: "waiting",
			kind: "subagent",
			detail: "held",
			startedAt: 5_000,
		});
		expect(workRowToChecklistItem({ kind: "agent", id: "bg-1", title: "running in the background" }, 5_000)).toEqual({
			id: "bg-1",
			label: "bg-1",
			state: "running",
			kind: "subagent",
			detail: "running in the background",
			startedAt: 5_000,
		});
	});

	it("publishes unlisted subagents in !drawsWidget mode, retains finished subagents across a wave, and resets on next turn after idle", () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
		try {
			let members: Member[] = [];
			const ends = new Map<string, { outcome: Member["outcome"]; headline?: string }>();
			const listeners = new Set<() => void>();
			const fakeTeam = {
				id: "main-1",
				get view() {
					return { members, traffic: [], error: undefined, retrying: false };
				},
				approvals: {
					endOf: (id: string) => ends.get(id),
				},
				watch(fn: () => void) {
					listeners.add(fn);
					fn();
					return () => listeners.delete(fn);
				},
				poll: () => {
					for (const fn of listeners) fn();
				},
			} as unknown as Team;

			const work = new RunningWork();
			const checklist = createChecklistStore();
			const panel = new AgentsView(fakeTeam, work, undefined, checklist);
			const ctx = {
				hasUI: true,
				mode: "rpc",
				ui: {
					setStatus: () => {},
					setWidget: () => {},
				},
			} as unknown as FeatureContext;

			panel.start(ctx);
			panel.noteTurnStart();

			// 1. Unlisted background subagent before DB row appears publishes immediately in `!drawsWidget` mode.
			panel.setBackground(["alpha", "beta"]);
			expect(checklist.getState().agents.map((a) => [a.id, a.state])).toEqual([
				["alpha", "running"],
				["beta", "running"],
			]);

			// 2. Both join team DB; alpha then finishes with `failed` via `approvals.endOf` while beta stays running past FINISHED_MS.
			members = [
				{ id: "main-1", role: "main", status: "working", joinedAt: 90_000, updatedAt: 100_000 } as Member,
				makeMember({ id: "alpha", goal: "Task A", joinedAt: 100_100, updatedAt: 100_100 }),
				makeMember({ id: "beta", goal: "Task B", joinedAt: 100_200, updatedAt: 100_200 }),
			];
			fakeTeam.poll();
			ends.set("alpha", { outcome: "failed", headline: "Assertion failed" });
			panel.setBackground(["beta"]);
			members = [
				{ id: "main-1", role: "main", status: "working", joinedAt: 90_000, updatedAt: 101_000 } as Member,
				makeMember({ id: "beta", goal: "Task B", joinedAt: 100_200, updatedAt: 101_000 }),
			];
			fakeTeam.poll();

			// Advance 60 seconds (well past FINISHED_MS): alpha stays in checklist with `failed` + headline while wave is active!
			vi.setSystemTime(165_000);
			fakeTeam.poll();
			expect(checklist.getState().agents).toEqual([
				expect.objectContaining({ id: "beta", state: "running" }),
				expect.objectContaining({ id: "alpha", state: "failed", detail: "Assertion failed" }),
			]);

			// 3. Beta finishes (`stopped`), foreground turn ends, then a new turn starts after idle -> previous wave clears!
			ends.set("beta", { outcome: "stopped", headline: "Cancelled" });
			panel.setBackground([]);
			members = [{ id: "main-1", role: "main", status: "idle", joinedAt: 90_000, updatedAt: 166_000 } as Member];
			fakeTeam.poll();
			panel.noteTurnEnd();

			panel.noteTurnStart();
			expect(checklist.getState().agents).toEqual([]);
			panel.stop(ctx);
		} finally {
			vi.useRealTimers();
		}
	});

	it("clamps negative or fractional checklist startedAt in BridgeFooter", () => {
		const frames: unknown[] = [];
		const footer = new BridgeFooter("/tmp", (frame) => frames.push(frame));
		footer.setState({
			usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
			checklist: [{ id: "T1", label: "Step", state: "running", kind: "step", startedAt: -42.9 }],
		});
		const last = frames.at(-1) as { state: { checklist?: Array<{ startedAt?: number }> } };
		expect(last.state.checklist?.[0]?.startedAt).toBe(0);
	});
});

describe("agent-tally stopped counts", () => {
	it("tracks done, stopped, failed and mergeReady separately", () => {
		const store = createAgentTallyStore();
		expect(agentResult("done")).toBe("done");
		expect(agentResult("partial")).toBe("done");
		expect(agentResult("blocked")).toBe("done");
		expect(agentResult("stopped")).toBe("stopped");
		expect(agentResult("failed")).toBe("failed");

		noteAgentResult(store, "a", "done");
		noteAgentResult(store, "b", "stopped");
		noteAgentResult(store, "c", "failed");
		noteAgentResult(store, "d", "partial");
		setMergeReady(store, ["c", "a"]);
		expect(tallyCounts(store.getState())).toEqual({
			done: 2,
			stopped: 1,
			failed: 1,
			mergeReady: 2,
		});
		expect(mergeReadyNotice("b", "stopped")).toContain("▲ b stopped · partial commits saved");
	});
});
