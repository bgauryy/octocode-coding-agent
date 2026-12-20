import { beforeEach, describe, expect, it, vi } from "vitest";

const refs = vi.hoisted(() => ({ current: [] as string[] }));
vi.mock("../../src/octocode/subagents/worktree.ts", () => ({ pendingRefs: async () => refs.current }));

import { createAgentTallyStore, tallyCounts } from "../../src/octocode/shared/agent-tally.ts";
import { MergeReady } from "../../src/octocode/subagents/merge-ready.ts";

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
	});

	it("announces a finished isolated child once and keeps the count until it is merged", async () => {
		const { notices, store, ready } = setup();
		await ready.start();
		refs.current = ["ab12"];
		await ready.ended("ab12", "done");
		await ready.ended("ab12", "done");
		expect(notices).toEqual([["◈ ab12 finished · ready to merge (/agents merge ab12)", "info"]]);
		expect(tallyCounts(store.getState())).toEqual({ done: 1, stopped: 0, failed: 0, mergeReady: 1 });
		refs.current = [];
		await ready.refresh();
		expect(tallyCounts(store.getState()).mergeReady).toBe(0);
	});

	it("says nothing for a child with no saved result, or one waiting before the session began", async () => {
		const { notices, store, ready } = setup();
		refs.current = ["old1"];
		await ready.start();
		await ready.ended("old1", "done");
		await ready.ended("plain", "done");
		expect(notices).toEqual([]);
		expect(tallyCounts(store.getState())).toEqual({ done: 2, stopped: 0, failed: 0, mergeReady: 1 });
	});

	it("warns for a failed child whose ref is kept", async () => {
		const { notices, ready } = setup();
		await ready.start();
		refs.current = ["bad1"];
		await ready.ended("bad1", "failed");
		expect(notices[0]?.[1]).toBe("warning");
		expect(notices[0]?.[0]).toContain("✗ bad1 failed · ref kept");
	});
});
