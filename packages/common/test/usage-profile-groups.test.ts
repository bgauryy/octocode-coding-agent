import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_ROLE_ENV, SUBAGENT_ENV } from "../src/env.ts";
import { promotedTools, usageCounts, UsageRecorder, usageGroupOf, type UsageGroup } from "../src/usage-counts.ts";
import { load } from "../src/usage-file.ts";

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "usage-profile-")), "tool-usage.json");
const NOW = Date.UTC(2026, 10, 15, 12);

/** `sessions` sessions of `group` declare `tool`; the first `callers` call it. */
function sessions(at: string, group: UsageGroup, tool: string, sessions: number, callers: number): void {
	for (let i = 0; i < sessions; i++) {
		const recorder = new UsageRecorder(
			() => at,
			() => group,
		);
		recorder.record("declared", [tool], NOW);
		if (i < callers) recorder.record("called", [tool], NOW);
	}
}

describe("usage group of a process", () => {
	it("is main, subagent, or subagent:<profile> from the role the parent set", () => {
		expect(usageGroupOf({})).toBe("main");
		expect(usageGroupOf({ [AGENT_ROLE_ENV]: "reviewer" })).toBe("main");
		expect(usageGroupOf({ [SUBAGENT_ENV]: "1" })).toBe("subagent");
		expect(usageGroupOf({ [SUBAGENT_ENV]: "1", [AGENT_ROLE_ENV]: "Reviewer" })).toBe("subagent:reviewer");
		expect(usageGroupOf({ [SUBAGENT_ENV]: "1", [AGENT_ROLE_ENV]: "my-role_2" })).toBe("subagent:my-role_2");
	});

	it("reads a role that is not a plain name as the whole subagent group", () => {
		for (const role of ["", "a b", "x:y", "../up", "r".repeat(41)])
			expect(usageGroupOf({ [SUBAGENT_ENV]: "1", [AGENT_ROLE_ENV]: role })).toBe("subagent");
	});
});

describe("profile usage groups", () => {
	it("counts a profile session in its own group and in subagent", () => {
		const at = file();
		sessions(at, "subagent:reviewer", "t", 2, 1);
		sessions(at, "subagent:researcher", "t", 1, 1);
		expect(usageCounts(at, "subagent", NOW).t).toMatchObject({ declared: 3, used: 2 });
		expect(Object.keys(load(at).days[Object.keys(load(at).days)[0]]).sort()).toEqual([
			"subagent",
			"subagent:researcher",
			"subagent:reviewer",
		]);
	});

	it("falls back to the subagent counts of a tool its profile has fewer than 20 declaring sessions for", () => {
		const at = file();
		sessions(at, "subagent:reviewer", "t", 19, 0);
		sessions(at, "subagent", "t", 30, 30);
		// 19 reviewer sessions (never used it) are inside the subagent group too: 49 declared, 30 used.
		expect(usageCounts(at, "subagent:reviewer", NOW).t).toMatchObject({ declared: 49, used: 30 });
		expect([...promotedTools(at, "subagent:reviewer", NOW)]).toEqual(["t"]);
	});

	it("uses the profile's own counts from 20 declaring sessions", () => {
		const at = file();
		sessions(at, "subagent:reviewer", "t", 20, 0);
		sessions(at, "subagent", "t", 30, 30);
		expect(usageCounts(at, "subagent:reviewer", NOW).t).toMatchObject({ declared: 20, used: 0 });
		expect(promotedTools(at, "subagent:reviewer", NOW).size).toBe(0);
		expect(promotedTools(at, "subagent", NOW).has("t")).toBe(true);
	});

	it("ignores a group key that is not main, subagent or subagent:<profile>", () => {
		const at = file();
		fs.writeFileSync(
			at,
			JSON.stringify({
				days: { "2026-11-15": { other: { t: { declared: 9 } }, "subagent:r": { t: { declared: 3, used: 1 } } } },
			}),
		);
		expect(Object.keys(load(at).days["2026-11-15"])).toEqual(["subagent:r"]);
	});
});
