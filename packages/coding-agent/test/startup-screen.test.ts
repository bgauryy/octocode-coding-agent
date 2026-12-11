import { describe, expect, it } from "vitest";
import { startupScreenAvailable } from "../src/cli/startup-screen.ts";

describe("startupScreenAvailable", () => {
	it("is true for a host the terminal client started", () => {
		expect(startupScreenAvailable({ OCTOCODE_TERMINAL_HOST_FD: "3" })).toBe(true);
	});

	it("asks plainly without that client, whatever the terminal says", () => {
		expect(startupScreenAvailable({})).toBe(false);
		expect(startupScreenAvailable({ OCTOCODE_TERMINAL_HOST_FD: "x" })).toBe(false);
	});

	it("asks plainly under --no-input", () => {
		expect(startupScreenAvailable({ OCTOCODE_TERMINAL_HOST_FD: "3", OCTOCODE_NO_INPUT: "1" })).toBe(false);
	});
});
