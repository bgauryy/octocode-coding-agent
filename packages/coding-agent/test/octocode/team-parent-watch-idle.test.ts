import type * as ChildProcess from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { watchParentProcess } from "../../src/octocode/team/session/parent.ts";
import { PARENT_PID_ENV } from "../../src/octocode/team/store/env.ts";

/** Every process this module starts, by command: the parent check must start none. */
const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (actual) => {
	const real = await actual<typeof ChildProcess>();
	const counted = <F>(run: F): F =>
		((command: string, ...rest: unknown[]) => {
			spawned.push(command);
			return (run as unknown as (...args: unknown[]) => unknown)(command, ...rest);
		}) as unknown as F;
	return {
		...real,
		spawn: counted(real.spawn),
		execFile: counted(real.execFile),
		execFileSync: counted(real.execFileSync),
		spawnSync: counted(real.spawnSync),
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	spawned.length = 0;
});

it.skipIf(process.platform === "win32")(
	"a subagent's parent check starts no process while its parent lives, and ends it at the next tick once the parent is gone",
	async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		const parent = process.ppid;
		const gone = vi.fn();
		const stop = watchParentProcess({ [PARENT_PID_ENV]: `${parent} 1700000000` }, gone);
		try {
			await vi.advanceTimersByTimeAsync(60_000);
			expect(spawned).toEqual([]);
			expect(gone).not.toHaveBeenCalled();
			const kill = process.kill.bind(process);
			vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
				if (pid === parent) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
				return kill(pid, signal);
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(gone).toHaveBeenCalled();
		} finally {
			stop?.();
		}
	},
);
