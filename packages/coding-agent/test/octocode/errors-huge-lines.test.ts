import { describe, expect, it } from "vitest";
import { errorSignature } from "../../src/octocode/history/errors.ts";

/** Wall time of the slowest of three runs: one slow run on a loaded machine does not fail the bound. */
function slowest(run: () => unknown): number {
	let worst = 0;
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		run();
		worst = Math.max(worst, performance.now() - start);
	}
	return worst;
}

const BOUND_MS = 1_000;

describe("error signatures over very large results", () => {
	const shapes: Record<string, string> = {
		"one dotted run": `error: ${"a.".repeat(1_500_000)}`,
		"one dashed hex run": `FAIL ${"0-".repeat(1_500_000)}`,
		"slash run": `sed: ${"a/".repeat(1_500_000)}x`,
		"many short lines": Array.from({ length: 200_000 }, (_, i) => `line ${i} of output`).join("\n"),
		"long line after noise": `${"= ".repeat(10)}\n${"x".repeat(5_000_000)}`,
	};
	for (const [name, text] of Object.entries(shapes))
		it(`stays under ${BOUND_MS} ms for ${name}`, () => {
			expect(slowest(() => errorSignature(text, "npm test"))).toBeLessThan(BOUND_MS);
		});
});
