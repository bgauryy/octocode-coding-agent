import { describe, expect, it } from "vitest";
import { DEFAULT_SUMMARY_CHARS, builtInCompactionSettings } from "../src/core/compaction/settings.ts";
import { boundSummary } from "../src/core/compaction/summary-budget.ts";
import { carryLedger } from "../src/core/compaction/ledger.ts";
import { summarySizeTarget } from "../src/core/compaction/summary-format.ts";
import { resolveLimits } from "../src/core/limits.ts";

const filler = (step: number, count: number) =>
	Array.from({ length: count }, (_, at) => `- [x] step ${step} item ${at}: ${"detail ".repeat(20)}`).join("\n");

/** A summary as a model would write an update: the carried text with a step's new finished work and context added. */
function update(previous: string | undefined, step: number): string {
	const body = previous ? previous.split("\n## Progress")[0] : "## Goal\nShip the feature";
	const decision = step === 1 ? "- **Use the sqlite store**: chosen in step 1\n" : "";
	return [
		body.trimEnd(),
		"",
		"## Progress",
		"### Done",
		filler(step, 30),
		"",
		"### In Progress",
		`- [ ] step ${step} work`,
		"",
		"## Key Decisions",
		decision.trimEnd() || "- (none)",
		"",
		"## Errors & Fixes",
		`- step ${step} error and its lesson`,
		"",
		"## Where We Stopped",
		`- step ${step} stopped here`,
		"",
		"## Critical Context",
		filler(step, 10),
		"",
		"## TL;DR",
		`Step ${step}.`,
		"Topics: a, b, c",
	].join("\n");
}

describe("the summary budget", () => {
	it("keeps a five-update chain under the budget, with the first decision and the closing sections intact", () => {
		let summary: string | undefined;
		for (let step = 1; step <= 5; step++) {
			const written = update(summary, step);
			summary = carryLedger(boundSummary(written, DEFAULT_SUMMARY_CHARS), summary).text;
			expect(summary.length).toBeLessThanOrEqual(DEFAULT_SUMMARY_CHARS);
		}
		expect(summary).toContain("Use the sqlite store");
		expect(summary).toContain("## Goal");
		expect(summary).toContain("step 5 stopped here");
		expect(summary).toContain("## TL;DR");
	});

	it("leaves a summary within the budget as it is, and never cuts the sections it must keep", () => {
		const small = "## Goal\nx\n\n## TL;DR\nDone.";
		expect(boundSummary(small, 20_000)).toBe(small);
		const huge = `## Goal\n${"g".repeat(500)}\n\n## Key Decisions\n- ${"d".repeat(500)}\n\n## TL;DR\nDone.`;
		expect(boundSummary(huge, 100)).toBe(huge);
	});

	it("preserves unresolved blockers even when protected instructions exceed the valid budget", () => {
		const blocker = "- Waiting for the user's release approval; do not deploy.";
		const summary = `## Goal\nShip\n## Constraints & Preferences\n${"- standing rule\n".repeat(1500)}\n## Progress\n### Done\n- completed detail\n### Blocked\n${blocker}\n## TL;DR\nWaiting.`;
		const reduced = boundSummary(summary, DEFAULT_SUMMARY_CHARS);
		expect(reduced).toContain(blocker);
		expect(reduced).not.toContain("completed detail");
		expect(reduced.length).toBeGreaterThan(DEFAULT_SUMMARY_CHARS);
	});

	it("states the budget once, in the size target, which is the only place the number is spelled", () => {
		expect(summarySizeTarget(20_000)).toContain("20000");
		expect(summarySizeTarget(0)).toBe("");
	});

	it("takes the budget from limits.compaction.summaryChars, else 20000 characters", () => {
		expect(builtInCompactionSettings({ contextWindow: 200_000 })).not.toHaveProperty("summaryChars");
		expect(DEFAULT_SUMMARY_CHARS).toBe(20_000);
		const limits = resolveLimits({ compaction: { summaryChars: 12_000 } }).compaction;
		expect(limits.summaryChars).toBe(12_000);
		expect(builtInCompactionSettings({ contextWindow: 200_000 }, undefined, limits).summaryChars).toBe(12_000);
		expect(resolveLimits({ compaction: { summaryChars: 10 } }).compaction.summaryChars).toBeUndefined();
	});
});
