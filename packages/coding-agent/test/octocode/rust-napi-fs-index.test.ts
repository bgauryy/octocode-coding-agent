import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";

interface FsIndexAddon {
	listWorkspaceFiles(root: string, maxEntries?: number): Promise<string[]>;
	scanSessionFiles(
		dir: string,
		sinceMs?: number,
		limit?: number,
	): Promise<{ path: string; sizeBytes: number; modifiedMs: number }[]>;
	searchFilesLiteral(
		root: string,
		needle: string,
		maxHits?: number,
	): Promise<{ path: string; line: number; text: string }[]>;
}

const addon = loadRustCoreNapi() as unknown as Partial<FsIndexAddon> | undefined;
const maybe = addon?.listWorkspaceFiles ? describe : describe.skip;

maybe("rust napi fs index", () => {
	let dir: string;
	const api = () => addon as FsIndexAddon;
	const write = (rel: string, content: string | Buffer) => {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
		return full;
	};

	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "napi-fs-index-")));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("lists sorted relative paths, skipping heavy directories", async () => {
		write("b.txt", "b");
		write("a/z.ts", "z");
		write(".git/config", "x");
		write("node_modules/p/index.js", "x");
		write("Cargo.toml", '[package]\nname = "t"\n');
		write("target/debug/out", "x");
		expect(await api().listWorkspaceFiles(dir)).toEqual(["Cargo.toml", "a/z.ts", "b.txt"]);
	});

	it("caps listed entries", async () => {
		for (const n of ["1", "2", "3"]) write(`f${n}.txt`, n);
		expect(await api().listWorkspaceFiles(dir, 2)).toEqual(["f1.txt", "f2.txt"]);
	});

	it("scans session files newest first with since and limit", async () => {
		const old = write("old.jsonl", "{}");
		const mid = write("mid.md", "# m");
		const fresh = write("new.jsonl", "{}");
		write("ignored.txt", "x");
		const now = Date.now() / 1000;
		fs.utimesSync(old, now - 300, now - 300);
		fs.utimesSync(mid, now - 200, now - 200);
		fs.utimesSync(fresh, now - 100, now - 100);

		const all = await api().scanSessionFiles(dir);
		expect(all.map((e) => path.basename(e.path))).toEqual(["new.jsonl", "mid.md", "old.jsonl"]);
		expect(all[0]?.sizeBytes).toBe(2);

		const since = await api().scanSessionFiles(dir, Math.round((now - 250) * 1000));
		expect(since.map((e) => path.basename(e.path))).toEqual(["new.jsonl", "mid.md"]);

		const limited = await api().scanSessionFiles(dir, undefined, 1);
		expect(limited).toHaveLength(1);
	});

	it("returns an empty scan for a missing directory", async () => {
		expect(await api().scanSessionFiles(path.join(dir, "nope"))).toEqual([]);
	});

	it("finds literal hits with line numbers, skipping binary and heavy dirs", async () => {
		write("a.txt", "one\nneedle here\nthree needle\n");
		write("bin.dat", Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101]));
		write("node_modules/x.js", "needle");
		write(".git/HEAD", "needle");
		const hits = await api().searchFilesLiteral(dir, "needle");
		expect(hits).toEqual([
			{ path: "a.txt", line: 2, text: "needle here" },
			{ path: "a.txt", line: 3, text: "three needle" },
		]);
	});

	it("caps search hits", async () => {
		write("a.txt", "x\nx\nx\n");
		expect(await api().searchFilesLiteral(dir, "x", 2)).toHaveLength(2);
	});
});
