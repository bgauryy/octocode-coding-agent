import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const GUARD = fileURLToPath(new URL("../src/utils/stall-guard.ts", import.meta.url));

/** Runs `body` in its own Node process with `endIfStalled` imported, and resolves with how that process ended. */
function run(body: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }> {
	const source = `import { endIfStalled, watchMainThread } from ${JSON.stringify(GUARD)};\n${body}`;
	const startedAt = Date.now();
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: "ignore" });
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal, ms: Date.now() - startedAt }));
	});
}

/** Holds the main thread inside a blocking wait, as a terminal mode switch does on a terminal that stopped reading. */
const BLOCK_30S = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)";

describe.skipIf(process.platform === "win32")("endIfStalled", () => {
	test("ends the process when the call holds the main thread past the limit", async () => {
		const ended = await run(`endIfStalled(() => ${BLOCK_30S}, 300);`);
		expect(ended.signal).toBe("SIGKILL");
		expect(ended.ms).toBeLessThan(15_000);
	}, 30_000);

	test("returns the call's value and leaves a process that finishes in time alone", async () => {
		const ended = await run(
			`const value = endIfStalled(() => 7, 300);\nsetTimeout(() => process.exit(value === 7 ? 0 : 1), 900);`,
		);
		expect(ended).toMatchObject({ code: 0, signal: null });
	}, 30_000);

	test("rethrows the call's error with the guard released", async () => {
		const ended = await run(
			`try { endIfStalled(() => { throw new Error("x"); }, 300); } catch { setTimeout(() => process.exit(3), 900); }`,
		);
		expect(ended).toMatchObject({ code: 3, signal: null });
	}, 30_000);
});

describe.skipIf(process.platform === "win32")("watchMainThread", () => {
	test("ends a process whose main thread stays blocked and leaves a line saying why", async () => {
		const dir = mkdtempSync(join(tmpdir(), "octocode-stall-"));
		const notePath = join(dir, "stalls.jsonl");
		try {
			const ended = await run(
				`watchMainThread({ limitMs: 1500, notePath: ${JSON.stringify(notePath)} });\nsetTimeout(() => ${BLOCK_30S}, 200);`,
			);
			expect(ended.signal).toBe("SIGKILL");
			expect(ended.ms).toBeLessThan(20_000);
			const note = JSON.parse(readFileSync(notePath, "utf8").trim());
			expect(note).toMatchObject({ action: expect.stringContaining("main thread was blocked") });
			expect(note.blockedMs).toBeGreaterThanOrEqual(1500);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 40_000);

	test.skipIf(process.platform !== "darwin")(
		"leaves a session alive when its heartbeat resumes during the final sample",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "octocode-stall-"));
			try {
				const ran = join(dir, "sampled");
				writeFileSync(join(dir, "sample"), '#!/bin/sh\ntouch "$SAMPLED"\nsleep 1\n', { mode: 0o700 });
				const ended = await run(
					`process.env.PATH = ${JSON.stringify(dir)} + ":" + process.env.PATH;\n` +
						`process.env.SAMPLED = ${JSON.stringify(ran)};\n` +
						`const stop = watchMainThread({ limitMs: 500, shortMs: 3000, beatMs: 50 });\n` +
						`setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900), 300);\n` +
						`setTimeout(() => { stop(); process.exit(0); }, 3000);`,
				);
				expect(ended).toMatchObject({ code: 0, signal: null });
				expect(readFileSync(ran, "utf8")).toBe("");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		15000,
	);

	test("notes a short stall with a stack, and its end with the blocked time", async () => {
		const dir = mkdtempSync(join(tmpdir(), "octocode-stall-"));
		const notePath = join(dir, "stalls.jsonl");
		try {
			const ended = await run(
				`const stop = watchMainThread({ limitMs: 60000, shortMs: 500, beatMs: 100, notePath: ${JSON.stringify(notePath)} });\n` +
					`setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000), 300);\n` +
					`setTimeout(() => { stop(); process.exit(0); }, 6000);`,
			);
			expect(ended).toMatchObject({ code: 0, signal: null });
			const lines = readFileSync(notePath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(lines.map((l) => l.action)).toEqual(["stalled", "recovered"]);
			expect(lines[0].blockedMs).toBeGreaterThanOrEqual(500);
			expect(lines[1].blockedMs).toBeGreaterThanOrEqual(2500);
			expect(lines[1].blockedMs).toBeLessThan(5000);
			if (process.platform === "darwin") {
				expect(lines[0].stack).toEqual(expect.any(String));
				expect(lines[0].stack.length).toBeLessThanOrEqual(4096);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 40_000);

	test("records the JavaScript frames of a main thread that is busy in a function, then lets it finish", async () => {
		const dir = mkdtempSync(join(tmpdir(), "octocode-stall-"));
		const notePath = join(dir, "stalls.jsonl");
		try {
			const ended = await run(
				`const stop = watchMainThread({ limitMs: 60000, shortMs: 500, beatMs: 100, notePath: ${JSON.stringify(notePath)} });\n` +
					`function spinHere() { const end = Date.now() + 3000; while (Date.now() < end); }\n` +
					`setTimeout(() => { spinHere(); }, 300);\n` +
					`setTimeout(() => { stop(); process.exit(0); }, 7000);`,
			);
			expect(ended).toMatchObject({ code: 0, signal: null });
			const lines = readFileSync(notePath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			const stalled = lines.find((l) => l.action === "stalled");
			expect(stalled.jsStack.split("\n")[0]).toContain("spinHere");
			expect(stalled.jsStack.length).toBeLessThanOrEqual(4096);
			// Resumed: the process kept running to its own exit and the beats came back.
			expect(lines.map((l) => l.action)).toContain("recovered");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 40_000);

	/** The notes a process wrote while `body` (run after the guard started) stalled its main thread. */
	async function notesOf(body: string, limitMs = 60000) {
		const dir = mkdtempSync(join(tmpdir(), "octocode-stall-"));
		const notePath = join(dir, "stalls.jsonl");
		try {
			await run(
				`const stop = watchMainThread({ limitMs: ${limitMs}, shortMs: 500, beatMs: 100, notePath: ${JSON.stringify(notePath)} });\n` +
					`${body}\nsetTimeout(() => { stop(); process.exit(0); }, 7000);`,
			);
			return readFileSync(notePath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("records the CPU, timer lateness and load that tell a busy thread from a blocked one", async () => {
		// The loop runs until it has used one second of CPU, so other processes make it longer, never cheaper.
		const busy = await notesOf(
			`const cpuMs = (from) => { const used = process.cpuUsage(from); return (used.user + used.system) / 1000; };\n` +
				`setTimeout(() => { const from = process.cpuUsage(); while (cpuMs(from) < 1000); }, 300);`,
		);
		const blocked = await notesOf(
			`setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000), 300);`,
		);
		for (const notes of [busy, blocked])
			for (const note of notes) {
				expect(note.load1).toEqual(expect.any(Number));
				expect(note.cores).toBeGreaterThan(0);
				expect(note.cpuMs).toEqual(expect.any(Number));
				expect(note.tickLateMs).toEqual(expect.any(Number));
			}
		const busyEnd = busy.find((n) => n.action === "recovered");
		const blockedEnd = blocked.find((n) => n.action === "recovered");
		// A loop's CPU is recorded; a wait uses next to none. The watch thread's own timer stays on time in both: only a
		// starved process or machine makes it late.
		expect(busyEnd.cpuMs).toBeGreaterThan(900);
		expect(blockedEnd.cpuMs).toBeLessThan(blockedEnd.blockedMs * 0.3);
		expect(busyEnd.tickLateMs).toBeLessThan(1000);
		expect(blockedEnd.tickLateMs).toBeLessThan(1000);
	}, 60_000);

	test("says why a stalled record carries no native stack", async () => {
		const notes = await notesOf(`setTimeout(() => { const end = Date.now() + 2000; while (Date.now() < end); }, 300);`);
		const stalled = notes.find((n) => n.action === "stalled");
		expect(typeof stalled.stack === "string" || typeof stalled.stackWhy === "string").toBe(true);
	}, 60_000);

	test("an ended process records its facts and the reason for a missing stack", async () => {
		const notes = await notesOf(
			`setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000), 300);`,
			1500,
		);
		const ended = notes.find((n) => n.action.startsWith("ended"));
		expect(ended.cores).toBeGreaterThan(0);
		expect(ended.cpuMs).toEqual(expect.any(Number));
		expect(typeof ended.stack === "string" || typeof ended.stackWhy === "string").toBe(true);
	}, 60_000);

	test("leaves a process alone while its main thread keeps running, and stops when told to", async () => {
		const ended = await run(
			`const stop = watchMainThread({ limitMs: 1500 });\nsetTimeout(() => { stop(); process.exit(0); }, 4000);`,
		);
		expect(ended).toMatchObject({ code: 0, signal: null });
	}, 40_000);
});
