import { describe, expect, it } from "vitest";
import { indexedEntry } from "../src/queries/transcript-index.ts";

/** The path pattern before the lookbehind was added: the reference for what normal text must still yield. */
const OLD_PATH = /(?:[\w@~.+-]+\/)+[\w@.+-]*|[\w@+-]+(?:\.[A-Za-z][\w+-]{0,9})+/g;

function line(text: string): string {
	return JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
}

describe("transcript index path extraction", () => {
	it("indexes a 20 KB unbroken token in under 5 ms of CPU time", () => {
		for (const token of ["a".repeat(20_000), Buffer.alloc(15_000, "xyz!").toString("base64").replace(/[+/=]/g, "A")]) {
			const json = line(token);
			// Measure the indexing work, excluding time the host scheduler spends on other processes.
			const start = process.cpuUsage();
			const indexed = indexedEntry(json);
			const used = process.cpuUsage(start);
			expect((used.user + used.system) / 1000).toBeLessThan(5);
			expect(indexed?.paths).toBe("");
		}
	});

	it("keeps the same paths for normal text", () => {
		const samples = [
			"edit packages/db/src/queries/transcript-index.ts and ./a/b.c, then ../x/y/",
			"see harness-document.ts, README.md; also packages/mcp/ and @scope/pkg@1.2.3/lib",
			"foo~bar/baz.js a.b.c.d v1.2 node_modules/.bin/tsc C:\\x not-a-path word",
			"x.y/z ab~c.ts 1x.2y +a/-b ~/home/user/.config/app.json trailing.",
			"https://example.com/a/b.html?q=1 and file.tar.gz plus a/b/c/d/e/f.g",
		];
		for (const text of samples) {
			const expected = [...new Set([...text.matchAll(OLD_PATH)].map((m) => m[0]))].join(" ");
			expect(indexedEntry(line(text))?.paths).toBe(expected);
		}
	});
});
