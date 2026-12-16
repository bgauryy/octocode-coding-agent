import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureClientOutput } from "../src/modes/rust-tui/console.ts";

describe("console capture while the terminal client owns the screen", () => {
	let dir: string;
	let file: string;
	let restore: (() => void) | undefined;

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "octocode-console-"));
		file = path.join(dir, "console.log");
	});

	afterEach(() => {
		restore?.();
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("logs console and stderr output while the client runs, and prints again once it stops", () => {
		const real = vi.spyOn(console, "log").mockImplementation(() => {});
		let running = true;
		restore = captureClientOutput(() => running, file);
		console.log("stray line", { a: 1 });
		process.stderr.write("stray error\n");
		const logged = readFileSync(file, "utf8");
		expect(logged).toContain("log stray line { a: 1 }");
		expect(logged).toContain("stderr stray error");
		expect(real).not.toHaveBeenCalled();
		running = false;
		console.log("after stop");
		expect(real).toHaveBeenCalledWith("after stop");
		expect(readFileSync(file, "utf8")).not.toContain("after stop");
	});

	it("puts the real console methods back", () => {
		const realLog = console.log;
		const realWrite = process.stderr.write;
		restore = captureClientOutput(() => true, file);
		expect(console.log).not.toBe(realLog);
		restore();
		restore = undefined;
		expect(console.log).toBe(realLog);
		expect(process.stderr.write).toBe(realWrite);
	});
});
