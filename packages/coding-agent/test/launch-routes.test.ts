import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_COMMAND_NAMES } from "../src/cli/completion.ts";
import { launchRoutes } from "../src/cli/launch-routes.ts";

const FIXTURE = join(import.meta.dirname, "../../../crates/octocode-tui/fixtures/launch-routes.json");

describe("launch routes", () => {
	it("match the fixture the native launcher reads", () => {
		const read = JSON.parse(readFileSync(FIXTURE, "utf8")) as unknown;
		expect(read).toEqual(launchRoutes(CLI_COMMAND_NAMES));
	});

	it("name every flag the table knows", () => {
		const { flags } = launchRoutes(CLI_COMMAND_NAMES);
		expect(flags).toEqual(expect.arrayContaining(["--print", "-p", "--mode", "--help", "-h", "--version", "-v"]));
	});
});
