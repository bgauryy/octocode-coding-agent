import { describe, expect, it } from "vitest";
import { RESERVED_PATHS_ENV } from "../../src/octocode/team/store/env.ts";
import { pathsBeyondBrief, tellParentBeyondBrief } from "../../src/octocode/team/tools/beyond-brief.ts";

const cwd = "/repo";
const env = { [RESERVED_PATHS_ENV]: JSON.stringify(["src/a.ts", "src/dir/"]) };

function team(sent: string[], reply: object = {}) {
	return {
		id: "child-1",
		beyondBrief: (paths: readonly string[]) => pathsBeyondBrief(env, cwd, paths),
		send: async (to: string, text: string) => {
			sent.push(`${to}: ${text}`);
			return reply;
		},
	};
}

describe("a lock beyond the reserved paths", () => {
	it("tells the parent which paths went beyond the brief", async () => {
		const sent: string[] = [];
		const note = await tellParentBeyondBrief(team(sent), ["src/a.ts", "src/dir/x.ts", "src/other.ts"], "fixing");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatch(/^parent: .*`src\/other\.ts`/);
		expect(sent[0]).not.toContain("`src/a.ts`");
		expect(note).toContain("coordinator was told");
	});
	it("says nothing for paths inside the brief", async () => {
		const sent: string[] = [];
		expect(await tellParentBeyondBrief(team(sent), ["src/a.ts", "src/dir/deep/y.ts"], "r")).toBe("");
		expect(sent).toEqual([]);
	});
	it("does not claim the parent was told when the send failed", async () => {
		expect(await tellParentBeyondBrief(team([], { error: "no parent" }), ["src/other.ts"], "r")).toBe("");
	});
	it("skips FYI spam for direct sibling test mirrors of reserved source files while still reporting unrelated tests", () => {
		const pkgEnv = { [RESERVED_PATHS_ENV]: JSON.stringify(["packages/native/src/fetch-binary.ts"]) };
		expect(
			pathsBeyondBrief(pkgEnv, cwd, [
				"packages/native/tests/fetch-binary.test.cjs",
				"packages/native/tests/other.test.cjs",
			]),
		).toEqual(["packages/native/tests/other.test.cjs"]);
	});
});
