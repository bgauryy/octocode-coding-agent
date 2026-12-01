import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_AUTHOR, closeSharedAgentDb } from "../../../db/src/api.ts";
import { restoreOwn } from "../../src/octocode/backlog/lifetime.ts";
import type { Item } from "../../src/octocode/backlog/item.ts";
import type { ItemMarks } from "../../src/octocode/backlog/marks.ts";
import { RELEASE_AFTER_MS, releasable } from "../../src/octocode/backlog/release.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let tmp: string;
let savedDb: string | undefined;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-backlog-release-")));
	savedDb = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});

afterEach(() => {
	closeSharedAgentDb();
	if (savedDb === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function setupStore() {
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const agent = sharedAgentDb();
	const now = { t: Date.now() };
	const store = new BacklogStore(
		() => agent,
		registeredWorkspace(cwd, agent).id,
		() => now.t,
	);
	return { store, now, agent };
}

function makeItem(ref: string, updatedAt: number): Item {
	return {
		ref,
		rowId: 1,
		seq: 1,
		type: "feature",
		title: ref,
		body: "",
		goal: "",
		why: "",
		evidence: [],
		plan: "",
		state: "ongoing",
		priority: 2,
		assignee: "dead-session",
		paths: [],
		dependsOn: [],
		links: [],
		tags: [],
		completions: [],
		createdBy: USER_AUTHOR,
		createdAt: 0,
		updatedAt,
		version: 1,
	};
}

describe("15-minute dead-holder stale claim release", () => {
	it("sets RELEASE_AFTER_MS to 15 minutes", () => {
		expect(RELEASE_AFTER_MS).toBe(15 * MINUTE);
	});

	it("keeps a dead holder's ongoing item at 10 min and releases it to todo at 16 min", () => {
		const { store, now } = setupStore();
		store.add({ title: "crashed work", goal: "g", why: "w", state: "todo", createdBy: USER_AUTHOR });
		store.update("B1", { state: "ongoing" }, { id: "dead-session" });

		now.t += 10 * MINUTE;
		expect(store.releaseEnded({ id: "fresh-session" })).toEqual([]);
		expect(store.get("B1")).toMatchObject({ state: "ongoing", assignee: "dead-session" });

		now.t += 6 * MINUTE;
		expect(store.releaseEnded({ id: "fresh-session" })).toEqual(["B1"]);
		expect(store.get("B1")?.state).toBe("todo");
		expect(store.get("B1")?.assignee).toBeUndefined();
	});

	it("never releases an ongoing item with a live holder or active worker even after days", () => {
		const base = 1_700_000_000_000;
		const now = base + 10 * DAY;
		const liveItem = makeItem("B1", base);
		const workerItem = makeItem("B2", base);
		const deadIdleItem = makeItem("B3", base);
		const marks = new Map<string, ItemMarks>([
			["B1", { stale: false }],
			["B2", { stale: true, workers: ["child-1"] }],
			["B3", { stale: true }],
		]);
		expect(releasable([liveItem, workerItem, deadIdleItem], marks, now).map((item) => item.ref)).toEqual(["B3"]);
	});

	it("restores a released dead-holder item to ongoing if the holder resumes before anyone touches it", () => {
		const { store, now } = setupStore();
		store.add({ title: "untouched after crash", goal: "g", why: "w", state: "todo", createdBy: USER_AUTHOR });
		store.add({ title: "touched after crash", goal: "g", why: "w", state: "todo", createdBy: USER_AUTHOR });
		store.update("B1", { state: "ongoing" }, { id: "crashed-session" });
		store.update("B2", { state: "ongoing" }, { id: "crashed-session" });

		now.t += 16 * MINUTE;
		expect(store.releaseEnded({ id: "fresh-session" }).toSorted()).toEqual(["B1", "B2"]);
		expect(store.get("B1")?.state).toBe("todo");
		expect(store.get("B2")?.state).toBe("todo");

		// Another session touches B2 before crashed-session resumes.
		now.t += 1_000;
		store.update("B2", { priority: 0 }, { id: "other-session" });

		now.t += 1_000;
		expect(restoreOwn(store, { id: "crashed-session" })).toEqual(["B1"]);
		expect(store.get("B1")).toMatchObject({ state: "ongoing", assignee: "crashed-session" });
		expect(store.get("B2")?.state).toBe("todo");
		expect(store.get("B2")?.assignee).toBeUndefined();
	});
});
