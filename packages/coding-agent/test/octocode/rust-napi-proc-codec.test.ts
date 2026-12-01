import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { loadRustCoreNapi, type ProcessRow } from "../../src/core/rust-core/napi-bridge.ts";

interface ProcCodecAddon {
	listProcessDescendants(rootPid: number): Promise<ProcessRow[]>;
	isProcessAlive(pid: number): boolean;
	parseSessionJsonl(content: string): string[];
	countSessionEntries(content: string): number;
}

const loaded = loadRustCoreNapi() as unknown as Partial<ProcCodecAddon> | undefined;
const addon = loaded?.listProcessDescendants ? (loaded as ProcCodecAddon) : undefined;
const maybe = addon ? describe : describe.skip;

maybe("rust napi proc codec", () => {
	it("lists a spawned child as a descendant", async () => {
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		try {
			const rows = await addon!.listProcessDescendants(process.pid);
			const row = rows.find((r) => r.pid === child.pid);
			expect(row?.ppid).toBe(process.pid);
			expect(row?.command).toContain("sleep");
			expect(row?.pgid).toBeGreaterThan(0);
			expect(row?.stat).toMatch(/^[A-Z]/);
			expect(row?.started).toBeGreaterThan(1_700_000_000);
		} finally {
			child.kill();
		}
	});

	it("returns empty for a pid without descendants", async () => {
		expect(await addon!.listProcessDescendants(2_000_000_000)).toEqual([]);
	});

	it("detects live and dead processes", async () => {
		expect(addon!.isProcessAlive(process.pid)).toBe(true);
		expect(addon!.isProcessAlive(0)).toBe(false);
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill();
		await exited;
		expect(addon!.isProcessAlive(child.pid as number)).toBe(false);
	});

	it("parses JSONL, normalizing and skipping blank lines", () => {
		const out = addon!.parseSessionJsonl('{"type": "session", "version": 3}\n\n  \n{"a":[1, 2]}\n');
		expect(out).toEqual(['{"type":"session","version":3}', '{"a":[1,2]}']);
	});

	it("reports the line of invalid JSON", () => {
		expect(() => addon!.parseSessionJsonl('{"a":1}\n{oops\n')).toThrow(/line 2/);
	});

	it("counts non-blank entries", () => {
		expect(addon!.countSessionEntries('{"a":1}\n\n{"b":2}\n  \n')).toBe(2);
		expect(addon!.countSessionEntries("")).toBe(0);
	});
});
