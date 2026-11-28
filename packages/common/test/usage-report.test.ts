import { describe, expect, it } from "vitest";
import { profileReports } from "../src/usage-report.ts";

describe("profile reports", () => {
	it("counts a calling session once per tool and rates it over the profile's sessions", () => {
		const reports = profileReports(
			[
				{ profile: "reviewer", called: ["a", "a", "b"] },
				{ profile: "reviewer", called: ["a"] },
				{ profile: "main", called: [] },
			],
			2,
		);
		expect(reports.map((r) => [r.profile, r.sessions, r.ownVerdict])).toEqual([
			["reviewer", 2, true],
			["main", 1, false],
		]);
		expect(reports[0].tools).toEqual([
			{ tool: "a", sessions: 2, rate: 1 },
			{ tool: "b", sessions: 1, rate: 0.5 },
		]);
	});

	it("gives a profile its own verdict from the minimum and not below", () => {
		const some = (n: number) => Array.from({ length: n }, () => ({ profile: "p", called: ["t"] }));
		expect(profileReports(some(19), 20)[0].ownVerdict).toBe(false);
		expect(profileReports(some(20), 20)[0].ownVerdict).toBe(true);
	});
});
