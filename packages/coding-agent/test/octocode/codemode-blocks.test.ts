import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodemodBlocks } from "../../src/octocode/native/tools/codemode/blocks.ts";

const dirs: string[] = [];
const store = () => {
	const dir = mkdtempSync(join(tmpdir(), "blocks-"));
	dirs.push(dir);
	return new CodemodBlocks(dir);
};
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("saved codemod blocks", () => {
	it("saves, lists and defines a block", () => {
		const blocks = store();
		const file = blocks.render("countFiles", "return input.n + 1;", "adds one");
		mkdirSync(dirname(file.path), { recursive: true });
		writeFileSync(file.path, file.content);
		expect(blocks.list()).toEqual([{ name: "countFiles", description: "adds one" }]);
		const defined = blocks.definitions(["countFiles", "countFiles"]);
		expect("source" in defined && defined.source.match(/const countFiles/g)).toHaveLength(1);
		expect(defined).toMatchObject({ source: expect.stringContaining("const countFiles = async (input) =>") });
	});

	it.each(["class", "await", "true", "return", "arguments"])(
		"rejects invalid async bindings like %s before saving",
		(name) => {
			expect(() => store().render(name, "return 1", "")).toThrow(/reserved/);
		},
	);

	it("refuses reserved, malformed and unsaved names", () => {
		const blocks = store();
		expect(() => blocks.render("tools", "x", "")).toThrow(/global/);
		expect(() => blocks.render("../evil", "x", "")).toThrow(/camelCase/);
		expect(blocks.definitions(["nope"])).toEqual({ missing: "nope" });
		expect(blocks.list()).toEqual([]);
	});
});
