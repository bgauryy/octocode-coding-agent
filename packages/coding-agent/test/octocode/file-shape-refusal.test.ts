import fs from "node:fs";
import path from "node:path";
import type { JsonObject } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { FileGuard } from "../../src/octocode/files/tool/guard.ts";
import { prepareChangeArguments } from "../../src/octocode/files/tool/queries.ts";
import { EditParams, prepareEditArguments } from "../../src/octocode/files/tool/edit-queries.ts";
import { registerFileTool } from "../../src/octocode/native/tools/file/tool.ts";
import { asSetup, fakeCtx, fakePermission } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const change = { type: "write", path: "/work/a.ts", content: "b" };
/** What an exact replacement becomes in the corrected call: an `edit` tool query, which names no type. */
const replacement = { path: "/work/a.ts", edits: [{ oldText: "a", newText: "b" }] };
const EDIT_REFUSAL =
	/file takes no edit queries: send exact replacements with the `edit` tool\. Nothing was changed\. Corrected call:/;

/** The corrected call the refusal echoes, read back from its text. */
function echoed(error: unknown): unknown {
	const text = (error as Error).message;
	return JSON.parse(text.slice(text.indexOf("Corrected call:\n") + "Corrected call:\n".length));
}

describe("file tool: refusal for a call with both or neither of queries and patch", () => {
	it("refuses both fields and echoes the corrected call with queries kept and patch dropped", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({ reason: "Fix a", queries: [{ ...change, reason: "Fix a" }], patch: "*** Begin Patch" });
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(/not both\. Send one\. Corrected call:/);
		expect(echoed(thrown)).toEqual({ reason: "Fix a", queries: [{ ...change, reason: "Fix a" }] });
	});

	it("echoes a change with a path but no type as queries, and names the missing shape", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({ reason: "Fix a", path: "/work/a.ts" });
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(/had neither\. Wrap the change as queries/);
		expect(echoed(thrown)).toEqual({ reason: "Fix a", queries: [{ path: "/work/a.ts" }] });
	});

	it("keeps the mainGoal a refused call stated in its corrected call", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({ reason: "Fix a", mainGoal: "repair sync", path: "/work/a.ts" });
		} catch (error) {
			thrown = error;
		}
		expect(echoed(thrown)).toEqual({ reason: "Fix a", mainGoal: "repair sync", queries: [{ path: "/work/a.ts" }] });
	});

	it("reads parameters a model wrote as text inside reason back into the corrected call", () => {
		// The shape a model produced: path and edits as fields, type only as text in `reason`.
		let thrown: unknown;
		try {
			prepareChangeArguments({
				reason: 'Correct the citation.</reason>\n<parameter name="type">edit',
				path: "/work/a.ts",
				edits: [{ oldText: "a", newText: "b" }],
			});
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(EDIT_REFUSAL);
		expect(echoed(thrown)).toEqual({ reason: "Correct the citation.", queries: [replacement] });
	});

	it("reads a queries array written as text inside reason", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({
				reason: `Fix a.</reason>\n<parameter name="queries">${JSON.stringify([change])}`,
			});
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(/parameters were written as text inside `reason`/);
		expect(echoed(thrown)).toEqual({ reason: "Fix a.", queries: [change] });
	});

	it("reads a flat edit's op and oldText/newText into a corrected `edit` call that applies as sent", async () => {
		// A small model's first guess, verbatim from a cold interview: one edit's fields at the top level, `op` for `type`.
		const naive = {
			reason: "Change a + b to a + b + 0",
			path: "index.ts",
			op: "edit",
			oldText: "a + b",
			newText: "a + b + 0",
		};
		let thrown: unknown;
		try {
			prepareChangeArguments(naive);
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(EDIT_REFUSAL);
		const corrected = echoed(thrown) as Record<string, unknown>;
		expect(corrected).toEqual({
			reason: naive.reason,
			queries: [{ path: "index.ts", edits: [{ oldText: "a + b", newText: "a + b + 0" }] }],
		});
		// Copying the corrected call to `edit` passes its declared schema and the tool, and makes the edit.
		const valid = validateToolArguments(
			{ name: "edit", description: "", parameters: EditParams },
			{ type: "toolCall", id: "c", name: "edit", arguments: corrected as JsonObject },
		);
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
		registerFileTool(
			asSetup({
				registerTool: (registered: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) =>
					tools.set(registered.name, registered),
				on: () => undefined,
			}) as never,
			new FileGuard(),
			fakePermission(),
		);
		const cwd = tmp();
		fs.writeFileSync(path.join(cwd, "index.ts"), "export const add = (a: number, b: number) => a + b;\n");
		await tools
			.get("edit")!
			.execute("c", prepareEditArguments(valid), undefined, undefined, fakeCtx({ cwd, hasUI: false }));
		expect(fs.readFileSync(path.join(cwd, "index.ts"), "utf8")).toBe(
			"export const add = (a: number, b: number) => a + b + 0;\n",
		);
	});

	it("names an edit for a top-level oldText/newText pair without op or type", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({ reason: "Fix a", path: "/work/a.ts", oldText: "a", newText: "b" });
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(EDIT_REFUSAL);
		expect(echoed(thrown)).toEqual({ reason: "Fix a", queries: [replacement] });
	});

	it("refuses edit queries in queries, naming the `edit` tool, and the edit tool takes the echoed call", () => {
		let thrown: unknown;
		try {
			prepareChangeArguments({ reason: "Fix a", queries: [{ type: "edit", ...replacement }] });
		} catch (error) {
			thrown = error;
		}
		expect((thrown as Error).message).toMatch(EDIT_REFUSAL);
		expect(echoed(thrown)).toEqual({ reason: "Fix a", queries: [replacement] });
		expect(() => prepareEditArguments(echoed(thrown))).not.toThrow();
	});

	it("still accepts the valid forms", () => {
		expect(() => prepareChangeArguments({ reason: "Fix a", queries: [change] })).not.toThrow();
		expect(() => prepareChangeArguments({ patch: "*** Begin Patch\n*** End Patch" })).not.toThrow();
	});
});
