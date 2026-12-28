import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Checkpoints } from "../../src/octocode/files/checkpoint.ts";
import { FileGuard } from "../../src/octocode/files/tool/guard.ts";
import { prepareEditArguments } from "../../src/octocode/files/tool/edit-queries.ts";
import { registerFileTool } from "../../src/octocode/native/tools/file/tool.ts";
import { toolEffect } from "../../src/octocode/permission/tool-effects.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/** Both change tools over one temp workspace, guard and checkpoint journal, as a session registers them. */
function setup(content = "alpha\nbeta\ngamma\n") {
	const cwd = fs.realpathSync(tmp());
	const file = path.join(cwd, "notes.txt");
	fs.writeFileSync(file, content);
	const checkpoints = new Checkpoints();
	checkpoints.open(tmp());
	checkpoints.beginTurn();
	const host = fakeHost();
	registerFileTool(host.api, new FileGuard(), fakePermission(), checkpoints);
	const ctx = fakeCtx({ cwd });
	const call = (name: "edit" | "file", args: Record<string, unknown>) =>
		host.tools.get(name).execute("call", { reason: "test", mainGoal: "test goal", ...args }, undefined, undefined, ctx);
	return { cwd, file, checkpoints, host, call };
}

describe("the edit tool", () => {
	it("is registered beside file, and both declare the same path effect", () => {
		const { host } = setup();
		expect(host.tools.has("edit")).toBe(true);
		expect(host.tools.has("file")).toBe(true);
		const input = { queries: [{ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }] };
		expect(toolEffect("edit")?.kind).toBe("write");
		expect(toolEffect("edit")?.changes!(input)).toEqual([expect.objectContaining({ path: "a.ts", type: "edit" })]);
	});

	it("applies exact replacements to a file never read, checkpointed so /rewind restores it", async () => {
		const { file, checkpoints, call } = setup();
		const result = await call("edit", {
			queries: [{ path: file, edits: [{ oldText: "beta", newText: "BETA" }] }],
		});
		expect(result.isError).toBeUndefined();
		expect(result.details.outcomes[0]).toMatchObject({ ok: true, type: "edit" });
		expect(fs.readFileSync(file, "utf8")).toBe("alpha\nBETA\ngamma\n");
		expect(await checkpoints.rewind(checkpoints.turns())).toMatchObject({ restored: [file] });
		expect(fs.readFileSync(file, "utf8")).toBe("alpha\nbeta\ngamma\n");
	});

	it("counts every match in a replaceAll result", async () => {
		const { file, call } = setup("one one two one");
		const result = await call("edit", {
			queries: [{ path: file, edits: [{ oldText: "one", newText: "three", replaceAll: true }] }],
		});
		expect(fs.readFileSync(file, "utf8")).toBe("three three two three");
		expect(result.details.outcomes[0].message).toContain("replaced 3 block");
	});

	it("refuses an oldText that matches twice and leaves the file alone", async () => {
		const { file, call } = setup("x\nx\n");
		await expect(
			call("edit", { queries: [{ path: file, edits: [{ oldText: "x", newText: "y" }] }] }),
		).rejects.toThrow();
		expect(fs.readFileSync(file, "utf8")).toBe("x\nx\n");
	});

	it("refuses a write or a patch, naming file, before any change", async () => {
		const { file, call } = setup();
		await expect(call("edit", { queries: [{ type: "write", path: file, content: "z" }] })).rejects.toThrow(
			/edit takes only exact replacements: send a write with the `file` tool/,
		);
		await expect(call("edit", { patch: "*** Begin Patch\n*** End Patch" })).rejects.toThrow(/`file` tool/);
		expect(fs.readFileSync(file, "utf8")).toBe("alpha\nbeta\ngamma\n");
	});

	it("keeps the goal when normalizing a single edit", () => {
		expect(
			prepareEditArguments({
				reason: "r",
				mainGoal: "repair sync",
				queries: [{ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }],
			}),
		).toMatchObject({ mainGoal: "repair sync" });
	});

	it.each([{ oldText: "beta", newText: "BETA" }, { edits: [{ oldText: "beta", newText: "BETA" }] }])(
		"rejects a top-level edit outside queries: %j",
		async (operands) => {
			const { file, call } = setup();
			await expect(async () =>
				call("edit", prepareEditArguments({ reason: "r", path: file, ...operands })),
			).rejects.toThrow(/edit takes queries: an array/);
			expect(fs.readFileSync(file, "utf8")).toBe("alpha\nbeta\ngamma\n");
		},
	);

	it("gives a canonical query the call reason without changing its goal", () => {
		const input = {
			reason: "r",
			mainGoal: "repair sync",
			queries: [{ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }],
		};
		expect(prepareEditArguments(input)).toEqual({ ...input, queries: [{ ...input.queries[0], reason: "r" }] });
	});
});

describe("the file tool after the split", () => {
	it("refuses an edit query, naming the edit tool, and changes nothing", async () => {
		const { file, call } = setup();
		await expect(
			call("file", { queries: [{ type: "edit", path: file, edits: [{ oldText: "beta", newText: "BETA" }] }] }),
		).rejects.toThrow(/file takes no edit queries: send exact replacements with the `edit` tool/);
		expect(fs.readFileSync(file, "utf8")).toBe("alpha\nbeta\ngamma\n");
	});

	it("still writes and deletes", async () => {
		const { cwd, call } = setup();
		const created = path.join(cwd, "new.txt");
		await call("file", { queries: [{ type: "write", path: created, content: "n\n" }] });
		expect(fs.readFileSync(created, "utf8")).toBe("n\n");
		await call("file", { queries: [{ type: "delete", path: created }] });
		expect(fs.existsSync(created)).toBe(false);
	});
});
