import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { expect, it } from "vitest";
import { backlogStats, filterBoard, filterTable, indexBacklog, isReadyToStart } from "../src/app/model/backlog.ts";
import { snapshotItem } from "./helpers.ts";

const index = (items: Snapshot["items"]) =>
	indexBacklog({ repo: "repo", generatedAt: 100, idleMs: 1000, states: ["backlog", "todo", "ongoing", "done"], items });

it("finds multiple query words across fields in board and table", () => {
	const board = index([
		snapshotItem("B1", { title: "Symlink traversal guard", why: "Avoid escape" }),
		snapshotItem("B2", { title: "Unrelated guard" }),
	]);
	for (const q of ["symlink guard", "SYMLINK escape"])
		for (const filter of [filterBoard, filterTable])
			expect(filter(board, { q }).map((item) => item.ref)).toEqual(["B1"]);
});

it("counts closed work separately and omits it from completion cycle time", () => {
	const closed = snapshotItem("B1", {
		state: "done",
		startedAt: 1,
		doneAt: 91,
		closed: { kind: "wont_do", text: "Unneeded", at: 91, by: "user" },
	});
	const done = snapshotItem("B2", { state: "done", startedAt: 1, doneAt: 11 });
	expect(backlogStats(index([closed, done]))).toMatchObject({
		total: 2,
		closed: 1,
		byState: { done: 1 },
		cycles: 1,
		medianCycle: 10,
	});
	expect(filterTable(index([closed, done]), { state: "done" }).map((item) => item.ref)).toEqual(["B2"]);
});

it("does not offer epics as executable ready work", () => {
	const epic = snapshotItem("B1", { type: "epic", state: "todo", goal: "Group", why: "Organize" });
	expect(isReadyToStart(epic)).toBe(false);
});
