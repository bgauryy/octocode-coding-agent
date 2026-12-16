import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCrashLog, recordCrash, takeUnnotifiedCrash } from "../src/core/crash-log.ts";

describe("crash log persistence", () => {
	let dir: string;
	let file: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crash-log-"));
		file = join(dir, "agent", "crashes.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("reports an unreadable log instead of an empty history, and keeps it aside on the next write", () => {
		recordCrash({ kind: "fatal_error", error: new Error("first"), cwd: dir }, file);
		writeFileSync(file, '[{"timestamp": "2026-10-31T00:00:00.000Z", "mess'); // a torn write

		const records = readCrashLog(file);
		expect(records).toHaveLength(1);
		expect(records[0]?.message).toMatch(/could not be read/);
		expect(takeUnnotifiedCrash(file)).toBeUndefined();

		expect(recordCrash({ kind: "uncaught_exception", error: new Error("second"), cwd: dir }, file)).toBeDefined();
		expect(readFileSync(`${file}.corrupt`, "utf8")).toContain('"mess');
		expect(readCrashLog(file).map((record) => record.message)).toEqual(["second"]);
	});

	it.skipIf(process.platform === "win32")("writes valid JSON owner-only and keeps every writer's record", () => {
		for (let index = 0; index < 3; index++) {
			recordCrash({ kind: "fatal_error", error: new Error(`crash ${index}`), cwd: dir }, file);
		}
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, "utf8")).map((record: { message: string }) => record.message)).toEqual([
			"crash 0",
			"crash 1",
			"crash 2",
		]);
	});

	it("does not write while another process holds the log's lock", () => {
		recordCrash({ kind: "fatal_error", error: new Error("kept"), cwd: dir }, file);
		const before = readFileSync(file, "utf8");
		const release = lockfile.lockSync(file, { realpath: false, lockfilePath: `${file}.lock` });
		try {
			expect(recordCrash({ kind: "fatal_error", error: new Error("racing"), cwd: dir }, file)).toBeUndefined();
			expect(readFileSync(file, "utf8")).toBe(before);
		} finally {
			release();
		}
		expect(existsSync(`${file}.lock`)).toBe(false);
		recordCrash({ kind: "fatal_error", error: new Error("after"), cwd: dir }, file);
		expect(readCrashLog(file).map((record) => record.message)).toEqual(["kept", "after"]);
	});

	describe("records the terminal client writes (crates/octocode-tui/fixtures/crash-log)", () => {
		const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../../../crates/octocode-tui/fixtures/crash-log");
		const fixture = (name: string) => JSON.parse(readFileSync(join(fixtures, name), "utf8")) as Record<string, unknown>;

		it("reads a host_exit record, announces it once, and keeps its fields", () => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify([fixture("host-exit.json")]));
			const now = Date.parse("2026-12-16T00:00:00.000Z");
			const taken = takeUnnotifiedCrash(file, now);
			expect(taken).toMatchObject({ kind: "host_exit", signal: 9, exitCode: null, stderrTail: "Killed: 9" });
			expect(taken?.sessionId).toBe("0192f3a4-7c1e-7d2a-9b1e-3f5a6c7d8e9f");
			expect(takeUnnotifiedCrash(file, now)).toBeUndefined();
		});

		it("keeps a recovered record from the client apart from crashes and never announces it", () => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify([fixture("recovered.json")]));
			expect(takeUnnotifiedCrash(file, Date.parse("2026-12-16T00:00:00.000Z"))).toBeUndefined();
			expect(readCrashLog(file)[0]).toMatchObject({ kind: "recovered", boundary: "tui-render" });
		});

		it("a host_exit record survives a host write beside it", () => {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify([fixture("host-exit.json")]));
			recordCrash({ kind: "fatal_error", error: new Error("later"), cwd: dir }, file);
			expect(readCrashLog(file).map((record) => record.kind)).toEqual(["host_exit", "fatal_error"]);
		});
	});
});
