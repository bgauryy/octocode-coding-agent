import { describe, expect, it } from "vitest";
import { CHARS_PER_TOKEN } from "@octocodeai/octocode-ai/utils/estimate";
import { restorationBudget } from "../../src/octocode/compaction/restore-budget.ts";
import { IDENTITY_ENTRY } from "../../src/octocode/subagents/identity-reminder.ts";
import { asSetup } from "./fake-host.ts";

const api = asSetup({ getSettings: () => ({}) });

describe("shared recovery capacity", () => {
	it("subtracts already queued recovery and reserves the whole assignment before optional excerpts", () => {
		const ctx = {
			model: { provider: "test", id: "test", contextWindow: 64_000 },
			getContextUsage: () => ({ tokens: null, pendingTokens: 700, compactionThreshold: 56_000 }),
			sessionManager: {
				getBranch: () => [
					{ type: "custom", customType: IDENTITY_ENTRY, data: { version: 1, id: "kid", text: "r".repeat(2500) } },
				],
				buildSessionProjection: () => ({ entries: [], messages: [{ role: "user", content: "x".repeat(135_000) }] }),
			},
		};
		const remaining = restorationBudget(api, ctx as never, 25_000);
		expect(remaining).toBeLessThanOrEqual(300 * CHARS_PER_TOKEN);
		expect(remaining).toBeGreaterThan(0);
		ctx.getContextUsage = () => ({ tokens: null, pendingTokens: 2000, compactionThreshold: 56_000 });
		expect(restorationBudget(api, ctx as never, 25_000)).toBe(0);
	});

	it("budgets projected messages, assignment, and queued messages at the model's ratio", () => {
		const ctx = {
			model: { provider: "openai", id: "gpt-fixture", contextWindow: 64_000 },
			getContextUsage: () => ({ tokens: null, pendingTokens: 50, compactionThreshold: 1350 }),
			sessionManager: {
				getBranch: () => [
					{ type: "custom", customType: IDENTITY_ENTRY, data: { version: 1, id: "kid", text: "r".repeat(700) } },
				],
				buildSessionProjection: () => ({
					entries: [{ messages: [{ role: "user", content: "x".repeat(3500) }] }],
				}),
			},
		};
		expect(restorationBudget(api, ctx as never, 1000)).toBe(350);
	});
});
