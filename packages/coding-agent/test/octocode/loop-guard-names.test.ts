import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXEMPT } from "../../src/octocode/loop-guard.ts";
import { getNativeToolNames } from "../../src/octocode/permission/native-tools.ts";

const native = new Set(getNativeToolNames());

describe("tool names the guards keep in lists", () => {
	it("loop guard exemptions name registered native tools", () => {
		expect([...EXEMPT].filter((name) => !native.has(name))).toEqual([]);
	});

	it("pending-waits names registered native tools", () => {
		const source = readFileSync(new URL("../../src/octocode/subagents/pending-waits.ts", import.meta.url), "utf8");
		const names = new Set([...source.matchAll(/toolName === "(\w+)"/g)].map((match) => match[1]));
		expect(names.size).toBeGreaterThan(0);
		expect([...names].filter((name) => !native.has(name))).toEqual([]);
	});
});
