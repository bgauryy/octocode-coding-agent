import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { coordinationFixtures, writeCoordinationFixtures } from "./coordination-fixtures.ts";

describe("coordination wire fixtures", () => {
	if (process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1") writeCoordinationFixtures();
	for (const { file, content } of coordinationFixtures()) {
		it(`matches the TypeScript contract at ${file}`, () => expect(readFileSync(file, "utf8")).toBe(content));
	}
});
