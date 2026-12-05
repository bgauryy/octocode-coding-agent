import { describe, expect, it } from "vitest";
import { readBusiest } from "../../../src/octocode/monitor/busiest.ts";
import { type PsRow, type PsSnapshot, PsTimeoutError } from "../../../src/octocode/shared/ps-snapshot.ts";

const row: PsRow = { pid: 7, ppid: 1, pgid: 7, stat: "S", cpu: 9, rssKb: 100, started: undefined, command: "node" };
const snapshot: PsSnapshot = { at: 0, rows: new Map([[7, row]]) };

describe("readBusiest ps failures", () => {
	it("retries a transient failure with a growing backoff and returns the processes", async () => {
		let calls = 0;
		const waits: number[] = [];
		const table = async () => {
			if (++calls < 3) throw new PsTimeoutError(2000, new Error("killed"));
			return snapshot;
		};
		const result = await readBusiest(5, table, {
			delaysMs: [100, 400],
			sleep: async (ms) => void waits.push(ms),
		});
		expect(result.map((p) => p.pid)).toEqual([7]);
		expect(waits).toEqual([100, 400]);
	});

	it("rejects with the last error only once every retry failed", async () => {
		let calls = 0;
		const table = async (): Promise<PsSnapshot> => {
			throw Object.assign(new PsTimeoutError(2000, new Error("killed")), { message: `ps failed ${++calls}` });
		};
		await expect(readBusiest(5, table, { delaysMs: [1, 2], sleep: async () => {} })).rejects.toThrow("ps failed 3");
		expect(calls).toBe(3);
	});

	it("reports a permanent failure at once, without waiting or retrying", async () => {
		let calls = 0;
		const waits: number[] = [];
		const table = async (): Promise<PsSnapshot> => {
			calls++;
			throw Object.assign(new Error("ps failed: spawn ps ENOENT"), { code: "ENOENT" });
		};
		await expect(
			readBusiest(5, table, { delaysMs: [100, 400], sleep: async (ms) => void waits.push(ms) }),
		).rejects.toThrow("ENOENT");
		expect(calls).toBe(1);
		expect(waits).toEqual([]);
	});
});
