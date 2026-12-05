import { describe, expect, it } from "vitest";
import { jobsCarry } from "../../../src/octocode/monitor/ownership.ts";
import type { PsRow } from "../../../src/octocode/shared/ps-snapshot.ts";

const row = (pid: number, ppid: number, pgid: number): PsRow => ({
	pid,
	ppid,
	pgid,
	stat: "S",
	cpu: 0,
	rssKb: 0,
	started: undefined,
	command: "x",
});
const table =
	(...rows: PsRow[]) =>
	async () => ({ at: 0, rows: new Map(rows.map((r) => [r.pid, r])) });
const culprit = (pid: number, ppid: number) => ({ pid, ppid, command: "c", cpu: 1, rss: 1, owner: "t" });

describe("jobsCarry", () => {
	it("follows the parent chain and process groups to a job pid", async () => {
		const ps = table(row(100, 5, 100), row(101, 100, 100), row(102, 101, 100), row(300, 5, 300));
		expect(await jobsCarry([100], [culprit(102, 101)], ps)).toBe(true);
		expect(await jobsCarry([100], [culprit(300, 5)], ps)).toBe(false);
	});
	it("is false with no jobs, and matches a job itself without the table", async () => {
		expect(await jobsCarry([], [culprit(1, 0)], table())).toBe(false);
		expect(await jobsCarry([7], [culprit(7, 1)], table())).toBe(true);
	});
});
