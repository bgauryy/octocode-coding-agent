import { beforeEach, describe, expect, it, vi } from "vitest";

const refs = vi.hoisted(() => ({
	current: [] as string[],
	applied: new Set<string>(),
	fail: false,
}));
vi.mock("../../src/octocode/subagents/worktree.ts", () => ({
	pendingRefs: async () => {
		if (refs.fail) throw new Error("git busy");
		return refs.current;
	},
}));
vi.mock("../../src/octocode/subagents/worktree-merge.ts", () => ({
	changesInTree: async (_cwd: string, id: string) => refs.applied.has(id),
}));

import { createAgentTallyStore, tallyCounts } from "../../src/octocode/shared/agent-tally.ts";
import { MergeReady } from "../../src/octocode/subagents/merge-ready.ts";
import { endpointLabel, endpointName } from "../../src/octocode/team/endpoint.ts";
import { feedHeader, feedRow } from "../../src/octocode/team/messages/row.ts";
import { activityText } from "../../src/octocode/team/panel/activity.ts";
import { RESERVED_PATHS_ENV } from "../../src/octocode/team/store/env.ts";
import { pathsBeyondBrief } from "../../src/octocode/team/tools/beyond-brief.ts";

function setup() {
	const notices: Array<[string, string]> = [];
	const ctx = {
		cwd: "/repo",
		hasUI: true,
		ui: { notify: (text: string, level: string) => notices.push([text, level]) },
	};
	const store = createAgentTallyStore();
	return { notices, store, ready: new MergeReady(store, () => ctx as never) };
}

describe("merge-ready notices", () => {
	beforeEach(() => {
		refs.current = [];
		refs.applied.clear();
		refs.fail = false;
	});

	it("announces a finished isolated child once and keeps the count until it is merged", async () => {
		const { notices, store, ready } = setup();
		await ready.start();
		refs.current = ["ab12"];
		await ready.ended("ab12", "done");
		await ready.ended("ab12", "done");
		expect(notices).toEqual([
			["◈ ab12 finished · unmerged branch (/agents merge ab12 · /agents discard ab12)", "info"],
		]);
		expect(tallyCounts(store.getState())).toEqual({ done: 1, stopped: 0, failed: 0, mergeReady: 1 });
		refs.current = [];
		await ready.refresh();
		expect(tallyCounts(store.getState()).mergeReady).toBe(0);
	});

	it("never preloads orphan refs from prior sessions into mergeReady and skips already-applied refs", async () => {
		const { notices, store, ready } = setup();
		refs.current = ["old1", "old2"];
		await ready.start();
		expect(tallyCounts(store.getState())).toEqual({ done: 0, stopped: 0, failed: 0, mergeReady: 0 });
		await ready.ended("plain", "done");
		expect(notices).toEqual([]);
		expect(tallyCounts(store.getState())).toEqual({ done: 1, stopped: 0, failed: 0, mergeReady: 0 });
		refs.current = ["old1", "new1"];
		refs.applied.add("new1");
		await ready.ended("new1", "done");
		expect(tallyCounts(store.getState()).mergeReady).toBe(0);
	});

	it("warns for failed or stopped children without counting them as ready to merge", async () => {
		const { notices, store, ready } = setup();
		await ready.start();
		refs.current = ["bad1", "stop1"];
		await ready.ended("bad1", "failed");
		await ready.ended("stop1", "stopped");
		expect(notices).toEqual([
			["▲ bad1 failed · partial commits saved (/agents discard bad1 · /agents merge bad1)", "warning"],
			["▲ stop1 stopped · partial commits saved (/agents discard stop1 · /agents merge stop1)", "warning"],
		]);
		expect(tallyCounts(store.getState())).toEqual({ done: 0, stopped: 1, failed: 1, mergeReady: 0 });
	});

	it("guards start, ended, and refresh against transient errors without rejecting", async () => {
		const { ready } = setup();
		refs.fail = true;
		await expect(ready.start()).resolves.toBeUndefined();
		await expect(ready.ended("x1", "done")).resolves.toBeUndefined();
		await expect(ready.refresh()).resolves.toBeUndefined();
	});
});

describe("B636 team mail & activity formatting", () => {
	it("omits self-repeating roles in endpointName and endpointLabel", () => {
		expect(endpointName({ id: "team", role: "team" })).toBe("team");
		expect(endpointName({ id: "user", role: "user" })).toBe("user");
		expect(endpointName({ id: "external", role: "external" })).toBe("external");
		expect(endpointName({ id: "team", role: "team", departed: true })).toBe("team (left)");
		expect(endpointName({ id: "inky-kraken", role: "implementer" })).toBe("inky-kraken(implementer)");
		expect(endpointLabel({ id: "team", role: "team" })).toBe("team");
		expect(endpointLabel({ id: "team", role: "team", departed: true })).toBe("team (left)");
	});

	it("omits redundant [main, branch] marks when endpoints share checkout and branch", () => {
		const base = {
			key: "m:1",
			id: 1,
			at: Date.now(),
			text: "hi",
			state: "delivered" as const,
		};
		const shared = {
			...base,
			from: { id: "nimble-lemur", role: "main", worktree: "main", branch: "20.1.0" },
			to: [{ id: "dandy-deer", role: "implementer", worktree: "main", branch: "20.1.0" }],
		};
		expect(feedHeader(shared)).toMatch(/^nimble-lemur\(main\) → dandy-deer\(implementer\) · #1 · FYI · /);
		expect(feedRow(shared, {}).detail).toMatch(/^nimble-lemur\(main\) → dandy-deer\(implementer\) · FYI · /);
		const distinct = {
			...base,
			from: { id: "nimble-lemur", role: "main", worktree: "main", branch: "20.1.0" },
			to: [{ id: "dandy-deer", role: "implementer", worktree: "worktree iso", branch: "20.1.0" }],
		};
		expect(feedHeader(distinct)).toMatch(
			/^nimble-lemur\(main\) \[main, 20\.1\.0\] → dandy-deer\(implementer\) \[worktree iso\] · #1 · FYI · /,
		);
	});

	it("formats beyond-brief paths relative to checkout root", () => {
		const env = { [RESERVED_PATHS_ENV]: JSON.stringify(["src/a.ts"]) };
		expect(pathsBeyondBrief(env, "/Users/me/repo", ["/Users/me/repo/src/b.ts", "/tmp/outside.ts"])).toEqual([
			"src/b.ts",
			"/tmp/outside.ts",
		]);
	});

	it("strips leading KEY=VALUE env assignments from shell activity previews", () => {
		expect(activityText("shell: OCTOCODE_LANE=wily-porpoise FOO='a b' yarn workspace test", [])).toBe(
			"shell: yarn workspace test",
		);
		expect(activityText('shell: cd /a/repo && OCTOCODE_LANE=wily-porpoise BAR="x y" yarn test', [])).toBe(
			"shell: yarn test",
		);
		expect(activityText("Thinking: x=1 is fine", [])).toBe("Thinking: x=1 is fine");
	});
});
