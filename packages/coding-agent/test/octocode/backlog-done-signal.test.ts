/** Tests for the done signal's epic progress, the done reply's epic line, and related()'s epic progress. */
import { describe, expect, it, vi } from "vitest";
import { announceDone } from "../../src/octocode/backlog/done-signal.ts";
import { doneReply, type EpicProgress } from "../../src/octocode/backlog/done-reply.ts";
import { related, type RelatedView } from "../../src/octocode/backlog/related.ts";
import { PeerNotifier } from "../../src/octocode/backlog/peer-notify.ts";
import type { BacklogChange } from "../../src/octocode/shared/backlog-change.ts";
import type { Item } from "../../src/octocode/backlog/item.ts";

// --- doneReply ---

describe("doneReply", () => {
	const completion = { summary: "Built the gallery", verification: "passed: 20 tests" };
	const qa = "QA: not required (p2 feature, check passed)";

	it("shows no epic line when the item has no epic", () => {
		const reply = doneReply(completion, qa);
		expect(reply).not.toContain("Epic");
	});

	it("shows epic progress when the item belongs to an epic", () => {
		const epic: EpicProgress = { epic: "B354", done: 3, total: 5 };
		const reply = doneReply(completion, qa, epic);
		expect(reply).toContain("Epic B354: 3 of 5 done");
		expect(reply).toContain("Next: 2 items of B354 still open");
	});

	it("shows 'epic complete' when all siblings are done", () => {
		const epic: EpicProgress = { epic: "B354", done: 5, total: 5 };
		const reply = doneReply(completion, qa, epic);
		expect(reply).toContain("Epic B354: epic complete");
		expect(reply).toContain("finish the epic with backlog done");
	});
});

// --- announceDone ---

describe("announceDone", () => {
	it("emits epic progress when provided", () => {
		const emit = vi.fn();
		const api = { channels: { emit } };
		const store = {
			list: vi.fn().mockReturnValue({ total: 0, items: [] }),
			get: vi.fn().mockReturnValue(undefined),
		};
		const backlog = { store, actor: { id: "test" } } as any;
		const epic: EpicProgress = { epic: "B354", done: 3, total: 5 };
		announceDone(api as any, backlog, "B356", { summary: "Done", verification: "passed: 1 test" }, epic);
		expect(emit).toHaveBeenCalledOnce();
		const [, signal] = emit.mock.calls[0];
		expect(signal.epic).toBe("B354");
		expect(signal.epicDone).toBe(3);
		expect(signal.epicTotal).toBe(5);
	});

	it("omits epic fields when no epic is given", () => {
		const emit = vi.fn();
		const api = { channels: { emit } };
		const store = {
			list: vi.fn().mockReturnValue({ total: 0, items: [] }),
			get: vi.fn().mockReturnValue(undefined),
		};
		const backlog = { store, actor: { id: "test" } } as any;
		announceDone(api as any, backlog, "B356", { summary: "Done", verification: "passed: 1 test" });
		const [, signal] = emit.mock.calls[0];
		expect(signal.epic).toBeUndefined();
		expect(signal.epicDone).toBeUndefined();
	});
});

// --- related() epic progress ---

const item = (ref: string, overrides: Partial<Item> = {}): Item =>
	({
		ref,
		title: `Item ${ref}`,
		state: "ongoing",
		assignee: `session-${ref}`,
		closed: false,
		type: "feature",
		...overrides,
	}) as Item;

const change = (overrides: Partial<BacklogChange> = {}): BacklogChange =>
	({
		id: 1,
		ref: "B356",
		kind: "done",
		by: "session-B356",
		state: "done",
		parent: "B354",
		paths: [],
		...overrides,
	}) as BacklogChange;

describe("related() epic progress", () => {
	it("attaches epic progress to sibling relations on done", () => {
		const siblings = [
			item("B355", { state: "done" }),
			item("B356", { state: "done" }),
			item("B357", { state: "ongoing" }),
			item("B358", { state: "todo" }),
		];
		const view: RelatedView = {
			item: () => item("B356", { parentId: "B354" }),
			dependents: () => [],
			children: () => siblings.filter((s) => s.state !== "done"),
			childrenAll: () => siblings,
			ongoing: () => [],
			watchers: () => [],
			reservations: () => [],
		};
		const result = related(change(), view);
		const siblingResults = result.filter((r) => r.relation === "sibling");
		expect(siblingResults.length).toBeGreaterThan(0);
		for (const s of siblingResults) {
			expect(s.epicProgress).toBeDefined();
			expect(s.epicProgress!.epic).toBe("B354");
			expect(s.epicProgress!.done).toBe(2);
			expect(s.epicProgress!.total).toBe(4);
		}
	});

	it("does not attach epic progress on claim (only on done/close)", () => {
		const view: RelatedView = {
			item: () => item("B356", { parentId: "B354" }),
			dependents: () => [],
			children: () => [item("B357")],
			childrenAll: () => [item("B355"), item("B356"), item("B357")],
			ongoing: () => [],
			watchers: () => [],
			reservations: () => [],
		};
		const result = related(change({ kind: "claimed" }), view);
		const siblingResults = result.filter((r) => r.relation === "sibling");
		for (const s of siblingResults) {
			expect(s.epicProgress).toBeUndefined();
		}
	});

	it("does not leak epic progress onto a watcher pushed after siblings", () => {
		// Regression test for the found[last] bug: when a watcher is pushed after siblings,
		// the old code attached progress to found[last] which was the watcher, not the sibling.
		const view: RelatedView = {
			item: () => item("B356", { parentId: "B354" }),
			dependents: () => [],
			children: () => [item("B357")], // one valid sibling
			childrenAll: () => [item("B355", { state: "done" }), item("B356", { state: "done" }), item("B357")],
			ongoing: () => [],
			watchers: () => [{ session: "watcher-session", ref: "B356", state: "done" } as any],
			reservations: () => [],
		};
		const result = related(change(), view);
		const sibling = result.find((r) => r.relation === "sibling");
		const watcher = result.find((r) => r.relation === "watcher");
		expect(sibling).toBeDefined();
		expect(sibling!.epicProgress).toBeDefined();
		expect(sibling!.epicProgress!.epic).toBe("B354");
		// The watcher must NOT have epic progress (it was the bug's target)
		expect(watcher).toBeDefined();
		expect(watcher!.epicProgress).toBeUndefined();
	});

	it("does not attach progress to skipped siblings (unassigned or closed)", () => {
		const view: RelatedView = {
			item: () => item("B356", { parentId: "B354" }),
			dependents: () => [],
			children: () => [
				item("B357", { assignee: undefined }), // unassigned: skipped
				item("B358", { closed: { kind: "obsolete", text: "test", by: "test", at: 0 } }), // closed: skipped
				item("B359"), // valid sibling
			],
			childrenAll: () => [
				item("B355", { state: "done" }),
				item("B356", { state: "done" }),
				item("B357"),
				item("B358"),
				item("B359"),
			],
			ongoing: () => [],
			watchers: () => [],
			reservations: () => [],
		};
		const result = related(change(), view);
		const siblingResults = result.filter((r) => r.relation === "sibling");
		// Only B359 should appear (B357 unassigned, B358 closed)
		expect(siblingResults).toHaveLength(1);
		expect(siblingResults[0].ref).toBe("B359");
		expect(siblingResults[0].epicProgress).toBeDefined();
	});
});

// --- PeerNotifier fact() epic suffix ---

describe("PeerNotifier epic suffix", () => {
	it("appends [epic: done/total done] to sibling FYI lines", () => {
		const notifier = new PeerNotifier({
			me: () => ({ session: "session-B357" }),
			view: () => ({
				item: () => item("B356", { parentId: "B354" }),
				dependents: () => [],
				children: () => [item("B357")],
				childrenAll: () => [item("B355", { state: "done" }), item("B356", { state: "done" }), item("B357")],
				ongoing: () => [],
				watchers: () => [],
				reservations: () => [],
			}),
			overlapWake: () => false,
			acted: () => false,
			wake: () => undefined,
			now: Date.now,
		});
		// Simulate a change event from another session
		notifier.handle({
			type: "change",
			own: false,
			change: change({ by: "session-B356" }),
		});
		const fyi = notifier.fyi();
		expect(fyi).toBeDefined();
		expect(fyi).toContain("B354");
		expect(fyi).toContain("2/3 done");
	});
});

describe("peer notice prompts", () => {
	const vars = { ref: "B356", kind: "done", by: "s1", other: "B357", paths: "" };

	it("tells a sibling holder to check whether it unblocks the next step", async () => {
		const { renderPrompt } = await import("../../src/core/prompt-template.ts");
		const text = renderPrompt("notices/peer/sibling.md", vars);
		expect(text).toContain("epic sibling of B357");
		expect(text).toContain("unblocks your next step");
	});

	it("tells a dependent holder it can start now", async () => {
		const { renderPrompt } = await import("../../src/core/prompt-template.ts");
		expect(renderPrompt("notices/peer/dependent.md", vars)).toContain("Check B357's other dependencies");
	});
});

describe("epic counts", () => {
	it("related() counts an item closed as obsolete (done underneath) as done", () => {
		const closed = item("B2", { state: "done", closed: { kind: "obsolete", text: "x", by: "t", at: 0 } });
		const all = [item("B1", { state: "done" }), closed, item("B3")];
		const view: RelatedView = {
			item: () => item("B1", { parentId: "E" }),
			dependents: () => [],
			children: () => [item("B3")],
			childrenAll: () => all,
			ongoing: () => [],
			watchers: () => [],
			reservations: () => [],
		};
		const sibling = related(change({ ref: "B1", parent: "E" }), view).find((r) => r.relation === "sibling");
		expect(sibling?.epicProgress).toEqual({ epic: "E", done: 2, total: 3 });
	});
});
