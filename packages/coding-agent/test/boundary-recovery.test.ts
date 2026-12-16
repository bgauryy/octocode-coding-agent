import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundaryRecovery, describeThrown } from "../src/core/boundary-recovery.ts";
import { readCrashLog, recordCrash, recordRecovered } from "../src/core/crash-log.ts";
import { SessionWriteError } from "../src/core/session-manager/session-io.ts";
import { installProcessRecovery } from "../src/modes/rust-tui/process-recovery.ts";

describe("boundary recovery", () => {
	let dir: string;
	let file: string;
	let clock: number;
	let notices: string[];
	let said: string[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "boundary-recovery-"));
		file = join(dir, "agent", "crashes.json");
		clock = 1_000_000;
		notices = [];
		said = [];
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const recovery = (over: Partial<ConstructorParameters<typeof BoundaryRecovery>[0]> = {}) =>
		new BoundaryRecovery({
			cwd: dir,
			notify: (message) => notices.push(message),
			record: (entry) => recordRecovered(entry, file),
			fallback: (line) => said.push(line),
			now: () => clock,
			...over,
		});

	it("logs a recovered error with boundary, stack and timestamp, shows one notice, and keeps going", () => {
		const result = recovery().guard(
			"footer state",
			() => {
				throw new Error("Invalid footer state at /changes/only");
			},
			"fallback",
		);
		expect(result).toBe("fallback");
		const [record] = readCrashLog(file);
		expect(record).toMatchObject({ kind: "recovered", boundary: "footer state", notified: true });
		expect(record?.message).toBe("Invalid footer state at /changes/only");
		expect(record?.stack).toContain("boundary-recovery.test.ts");
		expect(Date.parse(record?.timestamp ?? "")).not.toBeNaN();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("footer state");
	});

	it("describes any thrown value: strings, undefined, null, objects, circular objects, hostile errors", () => {
		const circular: Record<string, unknown> = { name: "loop" };
		circular.self = circular;
		const hostile = Object.defineProperty(new Error("x"), "message", {
			get() {
				throw new Error("getter");
			},
		});
		expect(describeThrown("plain").message).toBe("plain");
		expect(describeThrown(undefined).message).toBe("undefined thrown");
		expect(describeThrown(null).message).toBe("null thrown");
		expect(describeThrown({ code: 4 }).message).toBe('{"code":4}');
		expect(describeThrown(circular).message).toContain("[Circular]");
		expect(describeThrown(10n).message).toBe("10");
		expect(describeThrown(hostile).message).toBeTruthy();
		const r = recovery();
		for (const value of ["s", undefined, circular, hostile]) r.report("b", value);
		expect(readCrashLog(file)).toHaveLength(4);
	});

	it("does not recurse or throw when the notice itself throws", () => {
		let calls = 0;
		const r = recovery({
			notify: () => {
				calls++;
				r.report("notice", new Error("from inside the notice"));
				throw new Error("notice failed");
			},
		});
		expect(() => r.report("a", new Error("first"))).not.toThrow();
		expect(calls).toBe(1);
		expect(said.join("\n")).toContain("notice failed");
	});

	it("folds a storm of one error into one notice and one record, and logs the count at the end", () => {
		const r = recovery();
		for (let i = 0; i < 1000; i++) r.report("footer state", new Error("same"));
		expect(notices).toHaveLength(1);
		expect(readCrashLog(file)).toHaveLength(1);
		clock += 11_000;
		r.report("footer state", new Error("same"));
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("(1000 times)");
		for (let i = 0; i < 50; i++) r.report("footer state", new Error("same"));
		r.dispose();
		const records = readCrashLog(file);
		expect(records.map((record) => record.count)).toEqual([undefined, 1000, 50]);
	});

	it("limits a storm of different errors to a few notices and records per window", () => {
		const r = recovery();
		for (let i = 0; i < 500; i++) r.report("frame", new Error(`error ${i}`));
		expect(notices.length).toBeLessThanOrEqual(10);
		expect(readCrashLog(file).length).toBeLessThanOrEqual(10);
	});

	it("only logs before the UI exists and after it is gone, and never throws after dispose", () => {
		recovery({ notify: undefined }).report("startup", new Error("early"));
		let closed = true;
		const r = recovery({ closed: () => closed });
		r.report("late", new Error("after close"));
		expect(notices).toEqual([]);
		expect(readCrashLog(file).map((record) => record.boundary)).toEqual(["startup", "late"]);
		closed = false;
		r.dispose();
		expect(() => r.report("after dispose", new Error("again"))).not.toThrow();
		expect(() => r.dispose()).not.toThrow();
	});

	it("survives a stale session: a throwing session file lookup is still recorded", () => {
		const r = recovery({
			sessionFile: () => {
				throw new Error("This extension ctx is stale after session replacement or reload.");
			},
		});
		expect(() => r.report("stale ctx", new Error("boom"))).not.toThrow();
		expect(said.join("\n")).toContain("stale after session replacement");
	});

	it("falls back to the console line when the log cannot be written", () => {
		writeFileSync(join(dir, "agent"), "a file where the log's folder belongs");
		recovery().report("footer state", new Error("unwritable"));
		expect(said.join("\n")).toContain("crash log could not be written");
		expect(notices).toHaveLength(1);
	});

	it("keeps a corrupt log aside and recreates it", () => {
		mkdirSync(join(dir, "agent"), { recursive: true });
		writeFileSync(file, "{not json");
		recovery().report("footer state", new Error("after corruption"));
		expect(readFileSync(`${file}.corrupt`, "utf8")).toBe("{not json");
		expect(readCrashLog(file).map((record) => record.message)).toEqual(["after corruption"]);
	});

	it("caps recovered records without pushing crashes out, and bounds their size", () => {
		recordCrash({ kind: "fatal_error", error: new Error("real crash"), cwd: dir }, file);
		for (let i = 0; i < 80; i++) {
			recordRecovered({ boundary: "b", message: `m${i}`, stack: null, cwd: dir }, file);
		}
		recordRecovered({ boundary: "big", message: "x".repeat(50_000), stack: "y".repeat(50_000), cwd: dir }, file);
		const records = readCrashLog(file);
		expect(records.filter((record) => record.kind === "recovered")).toHaveLength(50);
		expect(records.filter((record) => record.kind === "fatal_error")).toHaveLength(1);
		const big = records.at(-1);
		expect(big?.message.length).toBeLessThanOrEqual(2_000);
		expect(big?.stack?.length).toBeLessThanOrEqual(8_000);
	});

	it("never recovers a session write failure: guard throws it on", () => {
		const failure = new SessionWriteError({ ok: false, error: "disk full", code: "ENOSPC" });
		expect(() =>
			recovery().guard("footer state", () => {
				throw failure;
			}),
		).toThrow(failure);
		expect(readCrashLog(file)).toEqual([]);
	});

	it("never recovers a wrapped session write failure across a .cause chain, and guards against .cause cycles", () => {
		const failure = new SessionWriteError({ ok: false, error: "disk full", code: "ENOSPC" });
		const wrapped = new Error("outer", { cause: new Error("middle", { cause: failure }) });
		expect(() =>
			recovery().guard("footer state", () => {
				throw wrapped;
			}),
		).toThrow(wrapped);
		expect(readCrashLog(file)).toEqual([]);

		const first: Error & { cause?: unknown } = new Error("cycle-a");
		const second: Error & { cause?: unknown } = new Error("cycle-b");
		first.cause = second;
		second.cause = first;
		expect(
			recovery().guard(
				"footer state",
				() => {
					throw first;
				},
				"safe",
			),
		).toBe("safe");
	});

	it("writes nested errors raised during report() to stderr instead of silently dropping them", () => {
		const chunks: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		});
		try {
			let calls = 0;
			const r = new BoundaryRecovery({
				cwd: dir,
				record: (entry) => recordRecovered(entry, file),
				now: () => clock,
				notify: () => {
					calls++;
					r.report("nested-boundary", new Error("nested boom"));
				},
			});
			expect(() => r.report("outer", new Error("first"))).not.toThrow();
			expect(calls).toBe(1);
			expect(chunks.join("")).toContain("nested-boundary");
			expect(chunks.join("")).toContain("nested boom");
		} finally {
			spy.mockRestore();
		}
	});

	it("flushes folded pending repeat counts before evicting the oldest tracked key past 100", () => {
		const counts: number[] = [];
		const r = recovery({
			record: (entry) => {
				if (entry.boundary === "footer state" && entry.message === "repeated-early") {
					counts.push(entry.count ?? 1);
				}
				return recordRecovered(entry, file);
			},
		});
		for (let i = 0; i < 26; i++) r.report("footer state", new Error("repeated-early"));
		clock += 11_000;
		for (let i = 1; i <= 100; i++) {
			if (i % 8 === 0) clock += 11_000;
			r.report("frame", new Error(`distinct-${i}`));
		}
		expect(counts).toEqual([1, 25]);
		const flushed = readCrashLog(file).filter(
			(record) => record.boundary === "footer state" && record.message === "repeated-early",
		);
		expect(flushed).toMatchObject([{ count: 25 }]);
	});
});

describe("process recovery", () => {
	const setup = () => {
		const handlers = new Map<string, (value: unknown) => void>();
		const report = vi.fn();
		const exit = vi.fn();
		const lines: string[] = [];
		const dir = mkdtempSync(join(tmpdir(), "process-recovery-"));
		const stop = installProcessRecovery({
			recovery: () => ({ report }) as never,
			cwd: dir,
			exit,
			writeError: (line) => lines.push(line),
			emitter: {
				on: ((event: string, handler: (value: unknown) => void) => handlers.set(event, handler)) as never,
				off: ((event: string) => handlers.delete(event)) as never,
			},
		});
		return { handlers, report, exit, lines, stop, dir };
	};

	it("recovers an uncaught exception and an unhandled rejection of any shape, without exiting", () => {
		const { handlers, report, exit, stop, dir } = setup();
		handlers.get("uncaughtException")?.(new Error("ui callback"));
		handlers.get("unhandledRejection")?.(undefined);
		expect(report).toHaveBeenCalledWith("uncaught exception", expect.any(Error));
		expect(report).toHaveBeenCalledWith("unhandled rejection", undefined);
		expect(exit).not.toHaveBeenCalled();
		stop();
		expect(handlers.size).toBe(0);
		rmSync(dir, { recursive: true, force: true });
	});

	it("ends loudly on a session write failure", () => {
		const { handlers, report, exit, lines, dir } = setup();
		handlers.get("unhandledRejection")?.(new SessionWriteError({ ok: false, error: "disk full", code: "ENOSPC" }));
		expect(report).not.toHaveBeenCalled();
		expect(exit).toHaveBeenCalledWith(1);
		expect(lines.join("")).toContain("could not be saved");
		rmSync(dir, { recursive: true, force: true });
	});

	it("ends loudly on a wrapped session write failure", () => {
		const { handlers, report, exit, lines, dir } = setup();
		const wrapped = new Error("ui save wrapper", {
			cause: new SessionWriteError({ ok: false, error: "disk full", code: "ENOSPC" }),
		});
		handlers.get("unhandledRejection")?.(wrapped);
		expect(report).not.toHaveBeenCalled();
		expect(exit).toHaveBeenCalledWith(1);
		expect(lines.join("")).toContain("could not be saved (disk full)");
		rmSync(dir, { recursive: true, force: true });
	});

	it("never throws from a handler, even when the recovery does", () => {
		const { handlers, report, dir } = setup();
		report.mockImplementation(() => {
			throw new Error("recovery broke");
		});
		expect(() => handlers.get("uncaughtException")?.(new Error("x"))).not.toThrow();
		rmSync(dir, { recursive: true, force: true });
	});
});
