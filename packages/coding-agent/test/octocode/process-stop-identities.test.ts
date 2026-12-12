import { afterEach, expect, it, vi } from "vitest";
import type * as ProcessTree from "../../src/utils/process-tree.ts";
import { killTree, stopTree } from "../../src/octocode/shared/process.ts";

const mocked = vi.hoisted(() => ({ table: vi.fn(), signal: vi.fn() }));
vi.mock("../../src/octocode/shared/process-table.ts", async (original) => ({
	...(await original<Record<string, unknown>>()),
	readProcessTable: mocked.table,
}));
vi.mock("../../src/utils/process-tree.ts", async (original) => ({
	...(await original<typeof ProcessTree>()),
	signalTree: mocked.signal,
}));
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it.skipIf(process.platform === "win32").each(["123", "124", undefined])(
	"checks a discovered detached descendant's identity before escalation: %s",
	async (current) => {
		vi.spyOn(process, "kill").mockImplementation((pid) => {
			if (pid < 0) throw Object.assign(new Error("gone group"), { code: "ESRCH" });
			return true;
		});
		const row = { pid: 456, ppid: 123, pgid: 456, stat: "S", started: "123" };
		mocked.table
			.mockResolvedValueOnce({ at: 0, rows: new Map([[456, row]]) })
			.mockResolvedValue({ at: 1, rows: new Map([[456, { ...row, ppid: 1, started: current }]]) });
		await stopTree(123, 0);
		expect(mocked.signal.mock.calls).toEqual(
			current === "123"
				? [
						[123, "SIGTERM"],
						[456, "SIGKILL"],
					]
				: [[123, "SIGTERM"]],
		);
	},
);

it.skipIf(process.platform === "win32")(
	"does not signal a reused root or its new process group after the async recheck",
	async () => {
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const root = { pid: 123, ppid: 1, pgid: 123, stat: "S", started: "123" };
		mocked.table
			.mockResolvedValueOnce({ at: 0, rows: new Map([[123, root]]) })
			.mockResolvedValue({ at: 1, rows: new Map([[123, { ...root, started: "124" }]]) });
		await stopTree(123, 0);
		expect(mocked.signal.mock.calls).toEqual([[123, "SIGTERM"]]);
		expect(kill.mock.calls.filter((call) => call[1] === "SIGKILL")).toEqual([]);
	},
);

it.skipIf(process.platform === "win32").each([
	[123, null, null, 1],
	[123, 0, null, 0],
	[123, null, "SIGTERM", 0],
	[124, null, null, 0],
] as const)(
	"without process inspection escalates only on a live matching child (%s, %s, %s)",
	async (pid, exitCode, signalCode, calls) => {
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		mocked.table.mockResolvedValue(undefined);
		const kill = vi.fn().mockReturnValue(true);
		await stopTree(123, 0, [], { pid, exitCode, signalCode, kill });
		expect(kill).toHaveBeenCalledTimes(calls);
		if (calls) expect(kill).toHaveBeenCalledWith("SIGKILL");
		expect(mocked.signal.mock.calls).toEqual([[123, "SIGTERM"]]);
		expect(signal.mock.calls.filter((call) => call[1] === "SIGKILL")).toEqual([]);
	},
);

it.skipIf(process.platform === "win32").each(["200", "201", undefined])(
	"rechecks a remaining group member when its leader has already exited (%s)",
	async (current) => {
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const member = { pid: 456, ppid: 1, pgid: 123, stat: "S", started: "200" };
		mocked.table
			.mockResolvedValueOnce({ at: 0, rows: new Map([[456, member]]) })
			.mockResolvedValue({ at: 1, rows: new Map([[456, { ...member, started: current }]]) });
		await stopTree(123, 0);
		expect(kill.mock.calls.filter((call) => call[1] === "SIGKILL")).toEqual(
			current === "200" ? [[-123, "SIGKILL"]] : [],
		);
		if (current !== "200") expect(mocked.signal.mock.calls).toEqual([[123, "SIGTERM"]]);
	},
);

it.skipIf(process.platform === "win32").each(["200", "201", undefined])(
	"nonblocking cancellation checks identities after the grace and coalesces duplicate stops (%s)",
	async (current) => {
		vi.useFakeTimers();
		try {
			const kill = vi.spyOn(process, "kill").mockReturnValue(true);
			const leader = { pid: 123, ppid: 1, pgid: 123, stat: "S", started: "100" };
			const detached = { pid: 456, ppid: 123, pgid: 456, stat: "S", started: "200" };
			mocked.table
				.mockResolvedValueOnce({
					at: 0,
					rows: new Map([
						[123, leader],
						[456, detached],
					]),
				})
				.mockResolvedValue({
					at: 1,
					rows: new Map([
						[123, { ...leader, started: "101" }],
						[456, { ...detached, ppid: 1, started: current }],
					]),
				});
			killTree(123, 50);
			killTree(123, 50);
			await vi.advanceTimersByTimeAsync(49);
			expect(mocked.signal.mock.calls).toEqual([[123, "SIGTERM"]]);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocked.signal.mock.calls).toEqual(
				current === "200"
					? [
							[123, "SIGTERM"],
							[456, "SIGKILL"],
						]
					: [[123, "SIGTERM"]],
			);
			expect(kill.mock.calls.filter((call) => call[1] === "SIGKILL")).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	},
);

it.skipIf(process.platform === "win32").each([null, 0])(
	"nonblocking cancellation rechecks the owned child without process inspection (exit %s)",
	async (exitCode) => {
		vi.useFakeTimers();
		try {
			const signal = vi.spyOn(process, "kill").mockReturnValue(true);
			mocked.table.mockResolvedValue(undefined);
			const child = {
				pid: 123,
				exitCode: null as number | null,
				signalCode: null,
				kill: vi.fn().mockReturnValue(true),
			};
			killTree(child.pid, 50, child);
			await vi.advanceTimersByTimeAsync(49);
			expect(child.kill).not.toHaveBeenCalled();
			child.exitCode = exitCode;
			await vi.advanceTimersByTimeAsync(1);
			expect(child.kill.mock.calls).toEqual(exitCode === null ? [["SIGKILL"]] : []);
			expect(mocked.signal.mock.calls).toEqual([[123, "SIGTERM"]]);
			expect(signal.mock.calls.filter((call) => call[1] === "SIGKILL")).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	},
);
