import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BRIEF_FILE, saveBrief } from "../../src/octocode/subagents/brief-file.ts";
import { tmp } from "./helpers.ts";

describe("a child's saved brief", () => {
	it("is the whole task in its scratch folder, replaced by a later task", () => {
		const scratch = tmp();
		const file = saveBrief(scratch, "first brief");
		expect(file).toBe(path.join(scratch, BRIEF_FILE));
		expect(fs.readFileSync(file!, "utf8")).toBe("first brief");
		saveBrief(scratch, "second");
		expect(fs.readFileSync(file!, "utf8")).toBe("second");
	});

	it("is not saved without a scratch folder, or when the folder is a link", () => {
		expect(saveBrief(undefined, "x")).toBeUndefined();
		const real = tmp();
		const link = path.join(tmp(), "link");
		fs.symlinkSync(real, link);
		expect(saveBrief(link, "x")).toBeUndefined();
		expect(fs.readdirSync(real)).toEqual([]);
	});
});
