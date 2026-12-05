#!/usr/bin/env node

/**
 * Times the monitor's `ps` read under CPU load (opt-in; nothing runs it automatically).
 *
 *   node --import ./scripts/source-resolver.ts scripts/ps-load-probe.ts [busyProcesses=0] [reads=50]
 *
 * Reads the table through `readPsSnapshot`, the path the machine monitor takes (an in-process `execFile`, not the bash
 * sandbox), with `busyProcesses` copies of `yes` burning CPU. Prints reads that failed, the slowest read, and for each
 * read whether every non-empty line of `ps` parsed into a row.
 */
import { execFileSync, spawn } from "node:child_process";
import { PS_UTC_ENV } from "@octocodeai/octocode-common/process-start";
import { PS_TIMEOUT_MS, parsePsTable, readPsSnapshot, resetPsSnapshot } from "../src/octocode/shared/ps-snapshot.ts";

const busy = Number(process.argv[2] ?? 0);
const reads = Number(process.argv[3] ?? 50);
const hogs = Array.from({ length: busy }, () => spawn("yes", { stdio: "ignore" }));
await new Promise((resolve) => setTimeout(resolve, 1000));

const times: number[] = [];
const failures: string[] = [];
let lost = 0;
for (let i = 0; i < reads; i++) {
	resetPsSnapshot();
	const started = performance.now();
	try {
		await readPsSnapshot();
	} catch (error) {
		failures.push(error instanceof Error ? error.message : String(error));
	}
	times.push(performance.now() - started);
	// The same table once more, to compare its lines with the rows parsed from that very output.
	const text = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,%cpu=,rss=,lstart=,command="], {
		encoding: "utf8",
		env: PS_UTC_ENV(),
		maxBuffer: 64 * 1024 * 1024,
	});
	lost += text.split("\n").filter((line) => line.trim() !== "").length - parsePsTable(text).size;
}
for (const hog of hogs) hog.kill();
times.sort((a, b) => a - b);
console.log({
	busyProcesses: busy,
	reads,
	timeoutMs: PS_TIMEOUT_MS,
	failed: failures.length,
	firstFailure: failures[0],
	maxMs: Math.round(times.at(-1) ?? 0),
	p50Ms: Math.round(times[Math.floor(times.length / 2)] ?? 0),
	linesNotParsedAcrossReads: lost,
});
