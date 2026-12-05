import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RESTORE_TOTAL_CHARS, restoreFiles, restoreLimits } from "../../src/octocode/compaction/restore.ts";
import { tmp } from "./helpers.ts";

/** A TypeScript file of `count` functions, `body` filler lines each. */
function source(count: number, prefix: string, body = 6): string {
	return Array.from(
		{ length: count },
		(_, i) =>
			`export function ${prefix}${i}(input: string): string {\n${"\tconst filler = input.repeat(2);\n".repeat(body)}\treturn filler;\n}\n`,
	).join("\n");
}

describe("what a restore after compaction puts back in the context", () => {
	it("stays under a tight total however large the window and however many large files", () => {
		expect(RESTORE_TOTAL_CHARS).toBeLessThanOrEqual(12_000);
		for (const window of [undefined, 200_000, 1_000_000, 2_000_000])
			expect(restoreLimits(window).totalChars).toBeLessThanOrEqual(2 * RESTORE_TOTAL_CHARS);
		const dir = tmp();
		const files = Array.from({ length: 12 }, (_, i) => path.join(dir, `f${i}.ts`));
		files.forEach((file, i) => fs.writeFileSync(file, source(30, `w${i}x`)));
		for (const window of [undefined, 1_000_000]) {
			const limits = restoreLimits(window);
			const restored = restoreFiles(
				files.map((file) => ({ file })),
				new Set(),
				dir,
				limits.totalChars,
				limits,
			)!;
			expect(restored.content.length).toBeLessThanOrEqual(limits.totalChars);
		}
	});

	it("keeps the most recently worked file whole, shows the next as an outline, and names the rest by path", () => {
		const dir = tmp();
		const names = ["newest", "second", "third", "fourth", "fifth"];
		const files = names.map((name) => path.join(dir, `${name}.ts`));
		// Each file fits whole alone (about 7 KB), but not all of them together.
		files.forEach((file, i) => fs.writeFileSync(file, source(28, `${names[i]}_`)));
		const text = fs.readFileSync(files[0], "utf8");
		expect(text.length).toBeGreaterThan(6_000);
		const restored = restoreFiles(
			files.map((file) => ({ file })),
			new Set(),
			dir,
			RESTORE_TOTAL_CHARS,
		)!;
		expect(restored.files[0]).toMatchObject({ file: files[0], whole: true });
		expect(restored.content).toContain(text);
		// Every file after the first that could not be whole is an outline (not read) or only a path in the list.
		for (const entry of restored.files.slice(1)) expect(entry.whole).toBe(false);
		const outlines = restored.content.match(/outline only/g)?.length ?? 0;
		expect(outlines).toBe(restored.files.length - 1);
		const shown = new Set(restored.files.map((entry) => entry.file));
		const unshown = files.filter((file) => !shown.has(file));
		expect(restored.content.length).toBeLessThanOrEqual(RESTORE_TOTAL_CHARS);
		// A file past the budget is not lost: its path is in the list, marked as not restored.
		expect(restored.listed.sort()).toEqual(unshown.map((file) => path.relative(dir, file)).sort());
		for (const file of unshown) expect(restored.content).toContain(path.relative(dir, file));
	});
});
