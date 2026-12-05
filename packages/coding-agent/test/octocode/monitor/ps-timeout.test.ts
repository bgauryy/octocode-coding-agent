import type * as ChildProcess from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentDb, type MachineSample, machineSamples } from "../../../../db/src/api.ts";
import { readBusiest } from "../../../src/octocode/monitor/busiest.ts";
import type { MachineFigures } from "../../../src/octocode/monitor/readers.ts";
import { startMachineSampler } from "../../../src/octocode/monitor/sampler.ts";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { PS_UTC_ENV } from "@octocodeai/octocode-common/process-start";
import {
	PS_TIMEOUT_MS,
	parsePsTable,
	PsTimeoutError,
	psTimeoutMs,
	readPsSnapshot,
	resetPsSnapshot,
} from "../../../src/octocode/shared/ps-snapshot.ts";
import { openAgentDb } from "../../../src/storage/database.ts";
import { tmp } from "../helpers.ts";

/** `ps` calls that still get a child killed by the timeout; later calls run the real `ps`. */
const hung = vi.hoisted(() => ({ remaining: 0, flood: false, commands: [] as string[], timeouts: [] as unknown[] }));

vi.mock("node:child_process", async (importOriginal) => {
	const real = await importOriginal<typeof ChildProcess>();
	return {
		...real,
		execFile: ((command: string, args: string[], options: object, callback: never) => {
			if (command === "ps") {
				hung.commands.push(command);
				hung.timeouts.push((options as { timeout?: unknown }).timeout);
			}
			if (command === "ps" && hung.flood) {
				// Output past maxBuffer: Node kills the child for it.
				return real.execFile("sh", ["-c", "yes | head -c 5000"], { ...options, maxBuffer: 100 }, callback);
			}
			if (command === "ps" && hung.remaining > 0) {
				hung.remaining--;
				// A real child that outlives the timeout `ps` was given: killed by SIGTERM, no exit code, no stderr.
				return real.execFile("sleep", ["30"], options, callback);
			}
			return real.execFile(command, args, options, callback);
		}) as typeof real.execFile,
	};
});

let agent: AgentDb;
beforeEach(() => {
	hung.remaining = 0;
	hung.flood = false;
	hung.commands = [];
	hung.timeouts = [];
	vi.stubEnv("OCTOCODE_PS_TIMEOUT_MS", "150");
	resetPsSnapshot();
	agent = openAgentDb(path.join(tmp(), "machine.db"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	agent.close();
});

const figures: MachineFigures = {
	load1: 1,
	load5: 1,
	load15: 1,
	cores: 8,
	memTotal: 1000,
	memAvailable: 500,
	swapUsed: 0,
	swapTotal: 0,
	gpu: 0,
};

function sampler(errors: unknown[], seen: MachineSample[], recovered: string[] = []) {
	return startMachineSampler({
		db: agent.db,
		holder: "a",
		pid: 1,
		intervalMs: 60_000,
		now: () => 60_000,
		readFigures: async () => figures,
		readProcesses: () => readBusiest(5),
		onSample: (sample) => seen.push(sample),
		onError: (error) => errors.push(error),
		onRecover: () => recovered.push("recovered"),
	});
}

describe.skipIf(process.platform === "win32")("a ps killed by its timeout", () => {
	it("is reported as a timeout, not a bare 'Command failed'", async () => {
		hung.remaining = 1;
		await expect(readPsSnapshot()).rejects.toThrow("ps failed: timed out after 150 ms");
	});

	it("is retried: the sampler files its sample and raises no error", async () => {
		hung.remaining = 1;
		const errors: unknown[] = [];
		const seen: MachineSample[] = [];
		const s = sampler(errors, seen);
		await s.tick();
		expect(errors).toEqual([]);
		expect(seen).toHaveLength(1);
		expect(machineSamples.since(agent.db, 0)[0]?.processes.length).toBeGreaterThan(0);
		s.stop();
	});

	it("raises one error with the timeout once every read failed", async () => {
		hung.remaining = 99;
		const errors: unknown[] = [];
		const seen: MachineSample[] = [];
		const s = sampler(errors, seen);
		await s.tick();
		expect(seen).toEqual([]);
		expect(errors).toHaveLength(1);
		expect(String(errors[0])).toContain("timed out after 150 ms");
		expect(new Set(hung.timeouts)).toEqual(new Set([150]));
		s.stop();
	});

	it("reports recovery once, on the first sample that succeeds after a failed one", async () => {
		hung.remaining = 99;
		const errors: unknown[] = [];
		const recovered: string[] = [];
		const s = sampler(errors, [], recovered);
		await s.tick();
		expect(errors).toHaveLength(1);
		expect(recovered).toEqual([]);
		hung.remaining = 0;
		resetPsSnapshot();
		await s.tick();
		await s.tick();
		expect(recovered).toEqual(["recovered"]);
		s.stop();
	});

	it("applies the configured timeout, capped at PS_TIMEOUT_MS", () => {
		expect(psTimeoutMs({})).toBe(PS_TIMEOUT_MS);
		expect(psTimeoutMs({ OCTOCODE_PS_TIMEOUT_MS: "300" })).toBe(300);
		expect(psTimeoutMs({ OCTOCODE_PS_TIMEOUT_MS: String(PS_TIMEOUT_MS * 5) })).toBe(PS_TIMEOUT_MS);
		expect(psTimeoutMs({ OCTOCODE_PS_TIMEOUT_MS: "junk" })).toBe(PS_TIMEOUT_MS);
	});

	it("reports a timed out read as PsTimeoutError with the timeout it ran under", async () => {
		hung.remaining = 1;
		const failure = await readPsSnapshot().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(PsTimeoutError);
		expect((failure as PsTimeoutError).timeoutMs).toBe(150);
	});

	it("reports output past maxBuffer as an output-size failure, not a timeout", async () => {
		hung.flood = true;
		const failure = await readPsSnapshot().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(failure).not.toBeInstanceOf(PsTimeoutError);
		expect(((failure as Error).cause as { code?: string }).code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
	});

	it("runs ps directly in this process (no sandbox wrapper) and parses every line it prints", async () => {
		// A loaded machine can push the real ps past the monitor's timeout: that is the timeout branch, tested above.
		const snapshot = await readPsSnapshot().catch((error: unknown) => {
			if (error instanceof PsTimeoutError) return undefined;
			throw error;
		});
		expect(hung.commands).toEqual(["ps"]);
		const raw = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,%cpu=,rss=,lstart=,command="], {
			encoding: "utf8",
			env: PS_UTC_ENV(),
			timeout: 30_000,
		});
		const lines = raw.split("\n").filter((line) => line.trim());
		const unparsed = lines.filter((line) => parsePsTable(line).size === 0);
		expect(unparsed).toEqual([]);
		if (snapshot) expect(snapshot.rows.size).toBeGreaterThan(0);
	});

	it("parses every row of a recorded real ps table, each with a start time", () => {
		const text = readFileSync(new URL("./fixtures/ps-table.txt", import.meta.url), "utf8");
		const lines = text.split("\n").filter((line) => line.trim());
		const rows = parsePsTable(text);
		expect(lines.length).toBeGreaterThan(300);
		expect(rows.size).toBe(lines.length);
		expect([...rows.values()].filter((row) => row.started === undefined)).toEqual([]);
		expect(lines.some((line) => / [A-Z][a-z]{2} [A-Z][a-z]{2}  \d /.test(line))).toBe(true);
	});

	it("parses day-of-month padding and rows without a start time", () => {
		const table = parsePsTable(
			[
				"    1     0     1 Ss    0.0  1024 Mon Dec  5 01:02:03 2026 /sbin/launchd",
				"  200     1   200 S     1.5  2048 Fri Nov 27 23:59:59 2026 node a.js",
				"  300     1   300 Z     0.0     0",
			].join("\n"),
		);
		expect([...table.keys()]).toEqual([1, 200, 300]);
		expect(table.get(1)?.started).toBeDefined();
		expect(table.get(200)?.command).toBe("node a.js");
		expect(table.get(300)?.started).toBeUndefined();
	});
});
