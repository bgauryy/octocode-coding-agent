import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { runDefaultCompaction } from "../src/core/agent-session/default-compaction.ts";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const model = {
	id: "m",
	provider: "p",
	api: "openai-completions",
	reasoning: false,
	contextWindow: 100_000,
	maxTokens: 4_000,
	input: ["text"],
};
const summary: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nx\n\n## TL;DR\ndone" }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage,
	stopReason: "stop",
	timestamp: 0,
};

describe("a compaction summary request", () => {
	it("reports its rate-limit waits through the session's wait hook", async () => {
		const seen: unknown[] = [];
		const streamFunction = vi.fn(
			async (_model: unknown, _context: unknown, options: { onCooldownWait?: (w: unknown) => void }) => {
				options.onCooldownWait?.({ provider: "p", until: 5 });
				options.onCooldownWait?.(undefined);
				return { result: async () => summary };
			},
		);
		const host = {
			session: {
				sessionManager: SessionManager.inMemory(),
				settingsManager: { getRetrySettings: () => ({ enabled: false, maxRetries: 0 }) },
				agent: { streamFunction },
			},
			emit: () => {},
			getSummarizationRequestAuth: async () => ({
				model,
				apiKey: "k",
				headers: undefined,
				env: undefined,
				thinkingLevel: "off",
			}),
			summarizationRetryCallbacks: () => ({}),
			cooldownWait: (wait: unknown) => seen.push(wait),
		};
		const preparation = {
			firstKeptEntryId: "k",
			messagesToSummarize: [{ role: "user", content: "hello", timestamp: 0 }],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 10,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 1000, keepRecentTokens: 100 },
		};
		await runDefaultCompaction(
			host as never,
			preparation as never,
			model as never,
			new AbortController().signal,
			"manual",
		);
		expect(seen).toEqual([{ provider: "p", until: 5 }, undefined]);
	});
});
