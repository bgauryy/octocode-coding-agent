import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TranscriptCache } from "../../src/octocode/profiler/transcript-cache.ts";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const line = (id: string, text: string) =>
	`${JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;

describe("TranscriptCache", () => {
	it("re-parses from the start when the file is atomically replaced by a larger one", () => {
		dir = mkdtempSync(path.join(tmpdir(), "tcache-"));
		const file = path.join(dir, "t.jsonl");
		const header = `${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: "/" })}\n`;
		writeFileSync(file, header + line("a", "old one"));
		const cache = new TranscriptCache();
		const before = cache.load(file);
		const oldCount = before?.entries.length ?? 0;
		const next = header + line("b", "new content that is longer") + line("c", "more new content here");
		writeFileSync(`${file}.tmp`, next);
		renameSync(`${file}.tmp`, file);
		const after = cache.load(file);
		expect(JSON.stringify(after?.entries)).not.toContain("old one");
		expect(JSON.stringify(after?.entries)).toContain("new content that is longer");
		expect(oldCount).toBeGreaterThan(0);
	});
});
