import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { tmp } from "./helpers.ts";
import { stopShellGroups } from "../../src/octocode/shared/shell-groups.ts";

const mocks = vi.hoisted(() => ({ processAlive: vi.fn(), groupStartTimes: vi.fn(), stopTree: vi.fn() }));
vi.mock("../../src/octocode/shared/process.ts", () => ({
	...mocks,
	processMatch: async () => "other",
	groupAlive: () => true,
}));

it.skipIf(process.platform === "win32").each([
	[true, 123, 0],
	[false, 123, 0],
	[false, 456, 1],
] as const)(
	"checks for a replacement leader before stopping a recorded shell group (%s, %s)",
	async (alive, pid, expected) => {
		const file = path.join(tmp(), "groups");
		fs.writeFileSync(file, JSON.stringify({ pid: 123, started: "200" }));
		mocks.processAlive.mockReturnValue(alive);
		mocks.groupStartTimes.mockResolvedValue([{ pid, started: "201" }]);
		mocks.stopTree.mockReset().mockResolvedValue(undefined);
		expect(await stopShellGroups(file)).toBe(expected);
		expect(mocks.stopTree).toHaveBeenCalledTimes(expected);
	},
);
