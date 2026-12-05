import { describe, expect, it } from "vitest";
import type { Lease } from "../../src/octocode/team/model.ts";
import { describeConflicts } from "../../src/octocode/team/routing.ts";

const lease = (path: string, kind: Lease["kind"]): Lease => ({
	id: 1,
	path,
	kind,
	owner: "ivory-sunfish",
	reason: "Split edit out of the file tool",
	acquiredAt: 0,
	expiresAt: 0,
});

describe("a lock refused by another agent's reservation", () => {
	it("names the holder's folder once and suggests asking it to narrow the lock to the files it edits", () => {
		const folder = lease("/repo/packages/coding-agent/src/octocode", "tree");
		const text = describeConflicts([
			{ path: "packages/coding-agent/src/octocode/subagents/claim.ts", heldBy: folder },
			{ path: "packages/coding-agent/src/octocode/subagents/item-link.ts", heldBy: folder },
		]);
		expect(text).toContain("claim.ts is covered by ivory-sunfish");
		const advice = text.split("\n").filter((line) => line.includes("narrow"));
		expect(advice).toHaveLength(1);
		expect(advice[0]).toContain("ivory-sunfish");
		expect(advice[0]).toContain("/repo/packages/coding-agent/src/octocode/");
		expect(advice[0]).toContain("claim.ts");
		expect(advice[0]).toContain("item-link.ts");
	});

	it("does not suggest narrowing a lock on the file itself", () => {
		const text = describeConflicts([{ path: "src/a.ts", heldBy: lease("/repo/src/a.ts", "file") }]);
		expect(text).not.toContain("narrow");
	});
});
