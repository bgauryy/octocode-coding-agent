import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { registerFileTool } from "../../src/octocode/native/tools/file/tool.ts";
import { Checkpoints } from "../../src/octocode/files/checkpoint.ts";
import { FileGuard } from "../../src/octocode/files/tool/guard.ts";
import { hookCalls } from "../../src/octocode/hooks/config/calls.ts";
import { fakeCtx, fakePermission, fakeHost } from "./fake-host.ts";
import { changeTool, tmp } from "./helpers.ts";
function setup(content = "A\nA\n", partial = false) {
	const cwd = fs.realpathSync(tmp()),
		file = path.join(cwd, "file");
	fs.writeFileSync(file, content);
	const guard = new FileGuard();
	guard.record(file, undefined, partial, partial ? [1, 1] : undefined);
	const checkpoints = new Checkpoints();
	checkpoints.open(tmp());
	checkpoints.beginTurn();
	const fake = fakeHost();
	registerFileTool(fake.api, guard, fakePermission(), checkpoints);
	const tool = changeTool(fake.tools),
		ctx = fakeCtx({ cwd });
	const edit = (replaceAll = true, signal?: AbortSignal) =>
		tool.execute(
			"edit-all",
			{
				queries: [
					{
						type: "edit",
						path: file,
						reason: "test",
						edits: [{ oldText: "A", newText: "B", replaceAll }],
					},
				],
			},
			signal,
			undefined,
			ctx,
		);
	return { file, guard, checkpoints, edit, tool, ctx };
}
it("keeps partial-read coverage after replacing seen and unseen occurrences", async () => {
	const f = setup(undefined, true);
	await f.edit();
	expect(fs.readFileSync(f.file, "utf8")).toBe("B\nB\n");
	expect(f.guard.check(f.file, "write", f.file)).toMatch(/seen|Read the rest/);
	f.guard.record(f.file);
	expect(f.guard.check(f.file, "write", f.file)).toBeUndefined();
});
it("preserves stale prefixes and new matching occurrences without upgrading read state", async () => {
	const f = setup();
	fs.writeFileSync(f.file, "PEER\nA\nA\nA\n");
	await f.edit();
	expect(fs.readFileSync(f.file, "utf8")).toBe("PEER\nB\nB\nB\n");
	expect(f.guard.check(f.file, "write", f.file)).toMatch(/changed on disk/);
});
it("does not relax default uniqueness or context-evicted read guards", async () => {
	const f = setup();
	await expect(f.edit(false)).rejects.toThrow(/unique/);
	f.guard.forget(f.file);
	// A dropped read no longer blocks an edit: its exact match decides, and a non-matching oldText is refused.
	await expect(
		f.tool.execute(
			"edit-absent",
			{
				queries: [
					{ type: "edit", path: f.file, reason: "test", edits: [{ oldText: "Z", newText: "B", replaceAll: true }] },
				],
			},
			undefined,
			undefined,
			f.ctx,
		),
	).rejects.toThrow(/oldText was not found/);
	expect(fs.readFileSync(f.file, "utf8")).toBe("A\nA\n");
	await f.edit();
	expect(fs.readFileSync(f.file, "utf8")).toBe("B\nB\n");
});
it("reports an all-occurrence commit as done and keeps its checkpoint when aborted after it", async () => {
	const f = setup();
	const controller = new AbortController();
	const rename = fs.promises.rename.bind(fs.promises);
	const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to === f.file) controller.abort();
	});
	try {
		const result = await f.edit(true, controller.signal);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).not.toMatch(/abort/i);
		expect(result.details.receipts).toHaveLength(1);
		expect(fs.readFileSync(f.file, "utf8")).toBe("B\nB\n");
		expect(f.checkpoints.list()).toHaveLength(1);
	} finally {
		spy.mockRestore();
	}
	await f.checkpoints.rewind(f.checkpoints.turns());
	expect(fs.readFileSync(f.file, "utf8")).toBe("A\nA\n");
});
it("projects the explicit flag in original and effective source file inputs", () => {
	const input = {
		queries: [
			{
				type: "edit",
				path: "f",
				edits: [{ oldText: "A", newText: "B", replaceAll: true }],
			},
		],
	};
	expect(hookCalls("file", input, "/repo")[0].tool_input).toMatchObject({
		old_string: "A",
		new_string: "B",
		replace_all: true,
	});
});
