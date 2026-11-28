import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness } from "./suite/harness.ts";

it("records the limit, threshold and context use of a /compact run, with the user as trigger", async () => {
	const manager = SessionManager.inMemory();
	const harness = await createHarness({
		sessionManager: manager,
		models: [{ id: "small", contextWindow: 8000 }],
		tools: [],
		compactionPolicy: { keepRecentTokens: 1 },
		builtinCompactionFactories: [
			(api) => {
				api.bus.on("session_before_compact", async (event) => ({
					compaction: {
						summary: "Checkpoint",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
					},
				}));
			},
		],
	});
	try {
		manager.appendMessage({ role: "user", content: "Keep this instruction", timestamp: 0 });
		manager.appendMessage(fauxAssistantMessage("Answer"));
		harness.session.refreshContext();
		await harness.session.compact();
		const entry = manager.getBranch().find((candidate) => candidate.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("no compaction entry");
		const details = entry.details as Record<string, unknown>;
		expect(details.trigger).toBe("user");
		expect(details.limit).toBe(8000);
		expect(details.thresholdTokens).toEqual(expect.any(Number));
		expect(details.thresholdTokens as number).toBeGreaterThan(0);
		expect(details.thresholdTokens as number).toBeLessThanOrEqual(8000);
		expect(details.contextUsageTokens).toBe(entry.tokensBefore);
	} finally {
		harness.cleanup();
	}
});
