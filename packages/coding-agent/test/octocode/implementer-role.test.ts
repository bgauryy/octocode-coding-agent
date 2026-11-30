import { describe, expect, it } from "vitest";
import { loadProfiles } from "../../src/octocode/subagents/profiles.ts";
import { tmp } from "./helpers.ts";

describe("the implementer role", () => {
	it("is a writing role with instructions of its own", () => {
		const profile = loadProfiles(tmp(), tmp(), false, {}).get("implementer")!;
		expect(profile.prompt.trim()).not.toBe("");
		expect(profile.readOnly).toBeUndefined();
	});
});
