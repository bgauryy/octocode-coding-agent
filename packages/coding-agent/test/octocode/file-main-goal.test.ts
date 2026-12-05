import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { EditParams, prepareEditArguments } from "../../src/octocode/files/tool/edit-queries.ts";
import { Params, prepareChangeArguments } from "../../src/octocode/files/tool/queries.ts";

const edit = { reason: "cap the retry", queries: [{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] }] };
const write = { reason: "add file", queries: [{ type: "write", path: "src/b.ts", content: "x".repeat(300) }] };

describe("mainGoal on the change tools", () => {
	it("accepts omission and text but rejects the wrong type in both schemas", () => {
		for (const [schema, args] of [
			[EditParams, edit],
			[Params, write],
		] as const) {
			expect(Value.Check(schema, args)).toBe(true);
			expect(Value.Check(schema, { ...args, mainGoal: "make sync reliable" })).toBe(true);
			expect(Value.Check(schema, { ...args, mainGoal: 3 })).toBe(false);
		}
	});

	it("prepares valid changes without asking for optional metadata", () => {
		expect(prepareEditArguments(edit)).toMatchObject(edit);
		expect(prepareChangeArguments(write)).toMatchObject(write);
	});

	it.each(["", "   ", "make sync reliable"])(
		"preserves supplied metadata without blocking the change: %j",
		(mainGoal) => {
			expect(prepareEditArguments({ ...edit, mainGoal })).toMatchObject({ mainGoal });
			expect(prepareChangeArguments({ ...write, mainGoal })).toMatchObject({ mainGoal });
		},
	);
});
