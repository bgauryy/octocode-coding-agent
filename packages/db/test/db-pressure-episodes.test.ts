import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, type PressureClaim, openDatabase, pressureEpisodes, purge } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
let locations: Parameters<typeof openDatabase>[0];
beforeEach(() => {
	const dir = tmp();
	locations = {
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	};
	agent = openDatabase(locations);
});
afterEach(() => agent.close());

const MIN = 60_000;
const claim = (value: number, now: number, overrides: Partial<PressureClaim> = {}) =>
	pressureEpisodes.claim(agent.db, {
		workspaceId: "w1",
		rule: "recurring-errors",
		key: "sig",
		value,
		enter: 3,
		exit: 2.4,
		now,
		cooldownMs: 10 * MIN,
		escalates: false,
		acted: false,
		sample: "text",
		...overrides,
	});

describe("pressureEpisodes.claim", () => {
	it("fires once out of range, stays silent while out of range, and closes back inside exit", () => {
		expect(claim(1, 0)).toBe("none");
		expect(claim(3, MIN)).toBe("fire");
		expect(claim(5, 2 * MIN)).toBe("none");
		// Between exit and enter the episode stays open.
		expect(claim(2.6, 3 * MIN)).toBe("none");
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.state).toBe("open");
		expect(claim(2, 4 * MIN)).toBe("close");
		expect(pressureEpisodes.list(agent.db, "w1")[0]).toMatchObject({ state: "closed", closedAt: 4 * MIN, fires: 1 });
		expect(claim(1, 5 * MIN)).toBe("none");
	});

	it("opens a second episode inside the cooldown silently, and fires one after it", () => {
		expect(claim(3, 0)).toBe("fire");
		expect(claim(0, MIN)).toBe("close");
		expect(claim(3, 2 * MIN)).toBe("none");
		expect(pressureEpisodes.list(agent.db, "w1")[0]).toMatchObject({ state: "open", fires: 1, firedAt: 0 });
		expect(claim(0, 3 * MIN)).toBe("close");
		expect(claim(4, 11 * MIN)).toBe("fire");
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.fires).toBe(2);
	});

	it("escalates an episode still open after the cooldown once, then stays silent until it closes", () => {
		expect(claim(3, 0, { escalates: true })).toBe("fire");
		expect(claim(3, 5 * MIN, { escalates: true })).toBe("none");
		expect(claim(3, 10 * MIN, { escalates: true })).toBe("escalate");
		expect(claim(9, 30 * MIN, { escalates: true })).toBe("none");
		expect(claim(3, 40 * MIN, { escalates: false })).toBe("none");
	});

	it("fires an episode that opened in shadow once more when the rule acts, and not again", () => {
		expect(claim(3, 0, { acted: false })).toBe("fire");
		expect(claim(3, MIN, { acted: false })).toBe("none");
		expect(claim(4, 2 * MIN, { acted: true })).toBe("fire");
		expect(claim(4, 3 * MIN, { acted: true })).toBe("none");
		expect(pressureEpisodes.list(agent.db, "w1")[0]).toMatchObject({ acted: true, fires: 2 });
	});

	it("lets two connections racing on one key fire once", () => {
		const other = openDatabase(locations);
		try {
			const base = { workspaceId: "w1", rule: "r", key: "k", value: 4, enter: 3, exit: 2, now: 0, cooldownMs: MIN };
			const rest = { escalates: false, acted: false, sample: "" };
			const first = pressureEpisodes.claim(agent.db, { ...base, ...rest });
			const second = pressureEpisodes.claim(other.db, { ...base, ...rest });
			expect([first, second].sort()).toEqual(["fire", "none"]);
		} finally {
			other.close();
		}
	});

	it("fires each key once when four workers claim the same keys at the same time", async () => {
		const go = new Int32Array(new SharedArrayBuffer(4));
		const keys = 25;
		const workers = Array.from(
			{ length: 4 },
			() =>
				new Worker(new URL("./fixtures/claim-race.mts", import.meta.url), {
					workerData: { locations, keys, go: go.buffer },
				}),
		);
		const results = workers.map(
			(worker) =>
				new Promise<string[]>((resolve, reject) => {
					worker.on("message", (message) => {
						if (Array.isArray(message)) resolve(message as string[]);
					});
					worker.once("error", reject);
				}),
		);
		await Promise.all(workers.map((worker) => new Promise((resolve) => worker.once("message", resolve))));
		Atomics.store(go, 0, 1);
		Atomics.notify(go, 0);
		const all = await Promise.all(results);
		await Promise.all(workers.map((worker) => worker.terminate()));
		for (let index = 0; index < keys; index++)
			expect(all.filter((actions) => actions[index] === "fire")).toHaveLength(1);
		expect(pressureEpisodes.list(agent.db, "w1")).toHaveLength(keys);
		expect(pressureEpisodes.list(agent.db, "w1").every((row) => row.fires === 1)).toBe(true);
	});

	it("keeps workspaces, rules and keys apart and records whether the rule acted", () => {
		expect(claim(3, 0, { acted: true })).toBe("fire");
		expect(claim(3, 0, { workspaceId: "w2" })).toBe("fire");
		expect(claim(3, 0, { key: "other" })).toBe("fire");
		expect(claim(3, 0, { rule: "stuck" })).toBe("fire");
		expect(
			pressureEpisodes
				.list(agent.db, "w1", "recurring-errors")
				.map((row) => `${row.key}:${row.acted}`)
				.sort(),
		).toEqual(["other:false", "sig:true"]);
		expect(pressureEpisodes.list(agent.db, "w2")).toHaveLength(1);
	});

	it("drops episodes untouched for 30 days at the next claim, and purge clears the rest", () => {
		claim(3, 0);
		claim(3, 31 * 24 * 60 * MIN, { key: "later" });
		expect(pressureEpisodes.list(agent.db, "w1").map((row) => row.key)).toEqual(["later"]);
		expect(purge.all(agent.db, agent.mirror.db).pressure_episodes).toBe(1);
		expect(pressureEpisodes.list(agent.db, "w1")).toEqual([]);
	});

	it("reads and purges without creating the table", () => {
		expect(pressureEpisodes.list(agent.db, "w1")).toEqual([]);
		expect(pressureEpisodes.clear(agent.db)).toBe(0);
		expect(agent.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pressure_episodes'").get()).toBeUndefined();
	});
});
