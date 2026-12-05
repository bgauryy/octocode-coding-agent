import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readProcessTable } from "../../../src/octocode/processes/table.ts";
import { StuckJobWatch } from "../../../src/octocode/monitor/stuck-jobs.ts";
import {
	PsTimeoutError,
	PsTransientError,
	readPsSnapshot,
	readPsSnapshotWithRetry,
	resetPsSnapshot,
} from "../../../src/octocode/shared/ps-snapshot.ts";
import { tmp } from "../helpers.ts";

/** A `ps` on PATH that runs `body`: the real command line, a real child, the real failure Node reports. */
function shimPs(body: string): string {
	const dir = tmp();
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "ps");
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	return dir;
}

beforeEach(() => {
	// The longest the bound allows: a `sh` shim must start even on a loaded machine; only the hanging shim waits it out.
	vi.stubEnv("OCTOCODE_PS_TIMEOUT_MS", "2000");
	resetPsSnapshot();
});
afterEach(() => vi.unstubAllEnvs());

const failure = async (body: string): Promise<Error> => {
	shimPs(body);
	if (body.includes("sleep")) vi.stubEnv("OCTOCODE_PS_TIMEOUT_MS", "300");
	resetPsSnapshot();
	return readPsSnapshot().then(
		() => {
			throw new Error("ps did not fail");
		},
		(error: Error) => error,
	);
};

describe.skipIf(process.platform === "win32")("how a failed ps reads", () => {
	// Node words these three identically: "Command failed: ps -A -o …" with nothing after it.
	it.each([
		["a non-zero exit with nothing on stderr", "exit 1", /exited with code 1 and no message/],
		["a signal from elsewhere", "kill -9 $$", /killed by SIGKILL/],
		["the timeout", "exec sleep 30", /timed out after 300 ms/],
	])("%s is transient and named", async (_name, body, message) => {
		const error = await failure(body);
		expect(error).toBeInstanceOf(PsTransientError);
		expect(error.message).toMatch(message);
		expect(error.message).not.toContain("Command failed");
	});

	it("keeps the timeout typed", async () => {
		expect(await failure("exec sleep 30")).toBeInstanceOf(PsTimeoutError);
	});

	it("reports a refusal that says why (a sandbox) as it is, without retrying it", async () => {
		const error = await failure('echo "ps: Operation not permitted" >&2; exit 1');
		expect(error).not.toBeInstanceOf(PsTransientError);
		expect(error.message).toContain("exited with code 1: ps: Operation not permitted");
	});

	it("reports a missing ps as a plain error", async () => {
		vi.stubEnv("PATH", "/nonexistent");
		resetPsSnapshot();
		const error = await readPsSnapshot().catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(PsTransientError);
	});
});

/** A `ps` that fails silently `fails` times, then prints one row for pid 4242 in group 4242 using 50% CPU. */
function flakyPs(fails: number): string {
	const dir = tmp();
	mkdirSync(dir, { recursive: true });
	const counter = path.join(dir, "n");
	writeFileSync(counter, "0");
	return shimPs(
		`n=$(cat ${counter}); echo $((n+1)) > ${counter}\n` +
			`if [ "$n" -lt ${fails} ]; then exit 1; fi\n` +
			`echo "4242 1 4242 S 50.0 1000 Mon Dec  5 10:00:00 2026 sleeper"`,
	);
}

describe.skipIf(process.platform === "win32")("callers retry a transient failure", () => {
	const noWait = { sleep: async () => undefined };

	it("reads again after the pauses and stops at the first success", async () => {
		flakyPs(2);
		const table = await readPsSnapshotWithRetry(() => readPsSnapshot({ fresh: true }), noWait);
		expect(table?.rows.get(4242)?.cpu).toBe(50);
	});

	it("rejects when the failure persists through every read", async () => {
		flakyPs(99);
		await expect(readPsSnapshotWithRetry(() => readPsSnapshot({ fresh: true }), noWait)).rejects.toBeInstanceOf(
			PsTransientError,
		);
	});

	it("lets the process list through one flaky read", async () => {
		flakyPs(1);
		expect((await readProcessTable())?.map((row) => row.pid)).toEqual([4242]);
	});

	it("lets the stuck-job check through one flaky read", async () => {
		flakyPs(1);
		const job = { id: "j", pid: 4242, log: "/nonexistent-log", startedAt: 0, command: "x" };
		// The row (50% CPU in its group) is busy, so the job is not stuck: the table was read.
		expect(await new StuckJobWatch().check([job], 10 * 60_000, 1)).toEqual([]);
	});
});
