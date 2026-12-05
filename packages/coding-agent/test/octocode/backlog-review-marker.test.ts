import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_AUTHOR, closeSharedAgentDb } from "../../../db/src/api.ts";
import { heldOngoingItems } from "../../src/octocode/backlog/held.ts";
import { releaseOwn } from "../../src/octocode/backlog/lifetime.ts";
import { REVIEW_MARKER_MS, isUnderReview } from "../../src/octocode/backlog/review-marker.ts";
import { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";

const DAY = 24 * 60 * 60 * 1000;
const SRC = path.join(import.meta.dirname, "../../src/octocode");
let tmp: string;
let saved: string | undefined;
beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-review-marker-")));
	saved = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});
afterEach(() => {
	closeSharedAgentDb();
	if (saved === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = saved;
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** B1 ongoing for `holder`, idle for over a day. */
function setup(holder: string) {
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const agent = sharedAgentDb();
	const now = { t: Date.now() };
	const store = new BacklogStore(
		() => agent,
		registeredWorkspace(cwd, agent).id,
		() => now.t,
	);
	store.add({ title: "under review", goal: "g", why: "w", state: "todo", createdBy: USER_AUTHOR });
	store.update("B1", { state: "ongoing" }, { id: holder });
	now.t += DAY + 1;
	return { store, now };
}

describe("an item under QA review", () => {
	it("finds all owned work even beyond other sessions' first page", () => {
		const { store, now } = setup("holder");
		for (let index = 0; index < 55; index++)
			store.add({ title: `Other ${index}`, goal: "g", why: "w", state: "ongoing", createdBy: `peer-${index}` });
		expect(heldOngoingItems({ store, session: "holder" }, now.t).map((item) => item.ref)).toEqual(["B1"]);
		for (let index = 0; index < 55; index++)
			store.add({ title: `Own ${index}`, goal: "g", why: "w", state: "ongoing", createdBy: "holder" });
		expect(heldOngoingItems({ store, session: "holder" }, now.t)).toHaveLength(56);
	});

	it("carries the marker without a new version, and loses it on the verdict", async () => {
		const { store, now } = setup("holder");
		const version = store.get("B1")!.version;
		expect(await store.startReview(store.get("B1")!)).toBe(1);
		const item = store.get("B1")!;
		expect(item).toMatchObject({ state: "ongoing", version, review: { startedAt: now.t, round: 1 } });
		expect(isUnderReview(item, now.t)).toBe(true);
		await store.endReview(item, "Ready");
		expect(store.get("B1")!.review).toEqual({ round: 1, verdict: "Ready" });
		expect(isUnderReview(store.get("B1")!, now.t)).toBe(false);
	});

	it("is not released when its holder looks ended, nor at its holder's exit, nor named by the idle monitor", async () => {
		const { store, now } = setup("holder");
		await store.startReview(store.get("B1")!);
		expect(store.releaseEnded({ id: "fresh" })).toEqual([]);
		expect(releaseOwn(store, { id: "holder" }, now.t)).toEqual([]);
		expect(heldOngoingItems({ store, session: "holder" }, now.t)).toEqual([]);
		expect(store.get("B1")!.state).toBe("ongoing");
	});

	it("loses that protection once the marker is older than the review could run (a crashed reviewer)", async () => {
		const { store, now } = setup("holder");
		await store.startReview(store.get("B1")!);
		now.t += REVIEW_MARKER_MS;
		expect(isUnderReview(store.get("B1")!, now.t)).toBe(false);
		expect(heldOngoingItems({ store, session: "holder" }, now.t).map((item) => item.ref)).toEqual(["B1"]);
		expect(releaseOwn(store, { id: "holder" }, now.t)).toEqual(["B1"]);
	});
});

/** Every source file under `dir`, recursively. */
function sources(dir: string): string[] {
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.flatMap((entry) =>
			entry.isDirectory()
				? sources(path.join(dir, entry.name))
				: entry.name.endsWith(".ts")
					? [path.join(dir, entry.name)]
					: [],
		);
}

describe("the releasers of ongoing items", () => {
	/**
	 * A releaser reads ongoing items (a list of them, or a test of one's state) and moves them to todo, or defines a
	 * release: the exit release (`lifetime.ts`), the stale-claim filter (`release.ts`) and its caller (`store.ts`). The
	 * idle monitor names held ongoing items through `held.ts`. A new file that matches fails here until it is listed and
	 * consults `isUnderReview`.
	 */
	const RELEASERS: Record<string, RegExp> = {
		"backlog/lifetime.ts": /isUnderReview\(/,
		"backlog/release.ts": /isUnderReview\(/,
		"backlog/store.ts": /releasable\(/,
	};
	const MONITORS = ["backlog/held.ts"];

	it("are exactly the known ones, and each skips an item under review", () => {
		const found = sources(SRC)
			.filter((file) => {
				const text = fs.readFileSync(file, "utf8");
				const readsOngoing = /states:\s*\["ongoing"\]|item\.state === "ongoing"/.test(text);
				const releases = /state:\s*"todo"/.test(text) || /(?:function\s+|^\t)releas\w*\(/m.test(text);
				return readsOngoing && releases;
			})
			.map((file) => path.relative(SRC, file).split(path.sep).join("/"));
		expect(found.sort()).toEqual(Object.keys(RELEASERS).sort());
		for (const [file, check] of Object.entries(RELEASERS))
			expect(fs.readFileSync(path.join(SRC, file), "utf8")).toMatch(check);
		for (const file of MONITORS) expect(fs.readFileSync(path.join(SRC, file), "utf8")).toMatch(/isUnderReview\(/);
	});
});
