import type * as ChildProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The options of each `execFile` call `git()` made: the process boundary, recorded instead of run. */
const calls = vi.hoisted(() => [] as Array<{ args: readonly string[]; options: Record<string, unknown> }>);
vi.mock("node:child_process", async (original) => {
	const real = await original<typeof ChildProcess>();
	const execFile = (
		_file: string,
		args: readonly string[],
		options: Record<string, unknown>,
		done: (error: Error | null, result: { stdout: string; stderr: string }) => void,
	) => {
		calls.push({ args, options });
		done(null, { stdout: "ok\n", stderr: "" });
	};
	return { ...real, default: { ...real, execFile }, execFile };
});

const { git } = await import("../../src/utils/git-run.ts");

afterEach(() => {
	calls.length = 0;
});

describe("git() defaults", () => {
	it("bounds a call the caller gave no deadline, so a hung git cannot stall a worktree command", async () => {
		await git("/repo", ["status", "--porcelain"]);
		expect(calls[0]?.options.timeout).toBeGreaterThan(0);
		// A caller's own deadline wins.
		await git("/repo", ["status"], { timeoutMs: 2_000 });
		expect(calls[1]?.options.timeout).toBe(2_000);
	});

	it("takes no optional lock, so a status read never holds index.lock against the user's own git", async () => {
		await git("/repo", ["status", "--porcelain"]);
		const env = (n: number) => (calls[n]?.options.env ?? {}) as NodeJS.ProcessEnv;
		expect(env(0).GIT_OPTIONAL_LOCKS).toBe("0");
		// A caller's env still applies.
		await git("/repo", ["status"], { env: { GIT_INDEX_FILE: "/tmp/index" } });
		expect(env(1).GIT_INDEX_FILE).toBe("/tmp/index");
	});
});
