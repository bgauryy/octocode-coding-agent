import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { launchHash, WarningsSnapshotSchema, warningsRevision } from "../src/index.ts";

describe("warnings contract", () => {
	it("opens the warnings view from a launch and still maps unknown views to the board", () => {
		expect(launchHash("warnings", null)).toBe("#warnings");
		expect(launchHash("nope", null)).toBe("#board");
		expect(launchHash("warnings", "B12")).toBe("#B12");
	});

	it("accepts a snapshot and rejects an unknown severity", () => {
		const entry = {
			id: "a",
			source: "mcp",
			severity: "warning",
			title: "t",
			detail: [],
			firstSeen: 1,
			lastSeen: 1,
			count: 1,
		};
		expect(Value.Check(WarningsSnapshotSchema, { warnings: [entry], revision: 1 })).toBe(true);
		expect(Value.Check(WarningsSnapshotSchema, { warnings: [{ ...entry, severity: "fatal" }], revision: 1 })).toBe(
			false,
		);
	});

	it("reads the revision only from a warnings activity", () => {
		expect(warningsRevision({ kind: "warnings", data: { revision: 4 } })).toBe(4);
		expect(warningsRevision({ kind: "notice", data: { revision: 4 } })).toBeUndefined();
	});
});
