import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { describe, expect, it } from "vitest";
import { estimateProjectedContextTokens, estimateTokens } from "../src/core/compaction/tokens.ts";
import type { ReadonlySessionProjection } from "../src/core/session-manager.ts";

describe("estimateProjectedContextTokens without usable usage", () => {
	it("sizes each message once and equals the sum of per-message estimates", () => {
		let reads = 0;
		const counted = (text: string): AgentMessage => ({
			role: "user",
			timestamp: 1,
			get content() {
				reads++;
				return text;
			},
		});
		const messages: AgentMessage[] = [
			{ role: "system", content: "sys", timestamp: 0 },
			counted("hello world"),
			counted("second message here"),
		];
		const projection = { messages, entries: [] } as unknown as ReadonlySessionProjection;
		const expected = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
		reads = 0;
		const estimate = estimateProjectedContextTokens(projection, []);
		expect(reads).toBe(2);
		expect(estimate).toEqual({ tokens: expected, usageTokens: 0, trailingTokens: expected, lastUsageIndex: null });
	});
});
