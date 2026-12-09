import { describe, expect, it } from "vitest";
import { CONTEXT_NOTICE_TYPE, supersededNotice } from "../../src/octocode/shared/context-notices.ts";
import { SpendScan } from "../../src/octocode/shared/spend.ts";
import { totals } from "../../src/octocode/sessions/session-scan.ts";

// Readers outside SessionManager see session lines as they are on disk. Old shapes are upgraded once when the file is
// opened (`core/session-manager/upgrade.ts`); these readers never interpret them.
describe("old session lines read outside SessionManager", () => {
	it("keeps a context notice without provenance visible instead of reading it as stale", () => {
		const old = { role: "custom", customType: CONTEXT_NOTICE_TYPE, details: { band: 1 } };
		expect(supersededNotice(old, "compaction-2")).toBe(false);
		const upgraded = { ...old, details: { band: 1, compactionId: "compaction-1" } };
		expect(supersededNotice(upgraded, "compaction-2")).toBe(true);
	});

	it("adds no spend for a string context edit, which only SessionManager reads", () => {
		const entries = [
			{
				type: "context_edit",
				id: "e1",
				parentId: null,
				targetId: "m1",
				timestamp: "2026-01-01T00:00:00.000Z",
				replacement: { content: "trimmed" },
			},
		];
		const result = totals(entries, undefined, () => undefined, new SpendScan());
		expect(result.usage.cost.total).toBe(0);
		expect(result.usage.totalTokens).toBe(0);
		expect(result.unpriced).toBe(false);
	});
});
