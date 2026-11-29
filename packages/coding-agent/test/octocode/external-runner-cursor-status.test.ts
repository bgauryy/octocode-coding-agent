import { describe, expect, it } from "vitest";
import { runnerSpec } from "../../src/octocode/external/runners.ts";

const read = (output: string) => runnerSpec("cursor")!.status!.read(output, 0);

describe("Cursor status", () => {
	it("reads negatives before the word authenticated", () => {
		for (const output of ["Not authenticated", "Status: unauthenticated", "Session expired; authenticated user gone"])
			expect(read(output)).toEqual({ signedIn: false });
	});
	it("reads a signed-in account", () => {
		expect(read("Authenticated as dev@example.com")).toEqual({ signedIn: true, method: "Cursor account" });
		expect(read("Logged in as dev")).toEqual({ signedIn: true, method: "Cursor account" });
	});
	it("leaves unknown output unconfirmed", () => {
		expect(read("hello")).toBeUndefined();
	});
});
