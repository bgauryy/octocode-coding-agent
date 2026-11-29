import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { vocab } from "../src/api.ts";
import { tmp } from "./helpers.ts";

const WORDS = [
	"The compaction summary keeps the harness running",
	"Authentication tokens expire after migration of the lockfile",
	"Reconnect with exponential backoff when the invoice export fails",
];
const open = (): DatabaseSync => {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize='porter unicode61 remove_diacritics 2')");
	for (const body of WORDS) db.prepare("INSERT INTO t(body) VALUES (?)").run(body);
	return db;
};
let db: DatabaseSync | undefined;
afterEach(() => {
	db?.close();
	db = undefined;
});

describe("vocabulary repair", () => {
	it("measures typos by adjacent swaps and single edits, and stems by their length", () => {
		expect(vocab.editDistance("migraton", "migration", 2)).toBe(1);
		expect(vocab.editDistance("windwos", "windows", 2)).toBe(1);
		expect(vocab.editDistance("abc", "xyzxyz", 2)).toBe(3);
		expect(vocab.typoDistance("lockfle", "lockfil")).toBe(2);
		expect(vocab.typoDistance("lockfle", "local")).toBeGreaterThan(2);
		expect(vocab.typoDistance("migraton", "migrat")).toBe(1);
	});

	it("keeps known words, completes a prefix and corrects a typo, saying which", () => {
		db = open();
		const out = vocab.fixWords("compactoin summ harness xyzzyq", vocab.ftsVocabulary(db, "t"));
		expect(out.fixes.map((fix) => [fix.word, fix.kind, fix.to])).toEqual([
			["compactoin", "corrected", ["compact"]],
			["summ", "prefix", [expect.stringMatching(/^summ/)]],
		]);
		expect(out.text.split(" ")[2]).toBe("harness");
		expect(out.text.endsWith("xyzzyq")).toBe(true);
	});

	it("finds nothing for a word near no term, and for a table that is absent", () => {
		db = open();
		expect(vocab.fixWords("qqqqqqq", vocab.ftsVocabulary(db, "t")).fixes).toEqual([]);
		expect(vocab.fixWords("compactoin", vocab.ftsVocabulary(db, "missing")).fixes).toEqual([]);
	});

	it("reads an index file's terms on its own read-only handle, stemmed as the caller stems", () => {
		const file = path.join(tmp(), "idx.db");
		const writer = new DatabaseSync(file);
		writer.exec("CREATE VIRTUAL TABLE passages_fts USING fts5(body, content='', tokenize=\"ascii tokenchars '._-/'\")");
		writer.prepare("INSERT INTO passages_fts(body) VALUES (?)").run("migration crashed on lockfile");
		writer.close();
		const out = vocab.withFileVocabulary(
			file,
			"passages_fts",
			(word) => word,
			(vocabulary) => vocab.fixWords("migraton lockfle", vocabulary),
		);
		expect(out?.fixes.map((fix) => fix.to)).toEqual([["migration"], ["lockfile"]]);
		expect(
			vocab.withFileVocabulary(
				path.join(path.dirname(file), "none.db"),
				"passages_fts",
				(w) => w,
				() => 1,
			),
		).toBeUndefined();
		fs.rmSync(file);
	});
});
