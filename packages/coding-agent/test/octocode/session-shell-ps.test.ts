import type * as ChildProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const { spawns } = vi.hoisted(() => ({ spawns: { count: 0 } }));
vi.mock("node:child_process", async (original) => {
	const real = await original<typeof ChildProcess>();
	return {
		...real,
		execFileSync: ((...args: Parameters<typeof real.execFileSync>) => {
			spawns.count++;
			return real.execFileSync(...args);
		}) as typeof real.execFileSync,
	};
});

import { belowSession } from "../../src/octocode/trust/session-shell.ts";

describe("belowSession", () => {
	it("walks the ancestors with one process listing, not one `ps` per ancestor", () => {
		spawns.count = 0;
		// Whether a session sits above this process does not matter here: only how many `ps` the walk starts.
		belowSession(process.pid);
		expect(spawns.count).toBeLessThanOrEqual(1);
	});
});
