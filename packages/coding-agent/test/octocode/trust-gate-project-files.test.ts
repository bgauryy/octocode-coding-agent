import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectFileNames } from "../../src/main/trust-gate.ts";

const folders: string[] = [];
const folderWith = (...names: string[]): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-trust-files-"));
	folders.push(dir);
	for (const name of names) fs.writeFileSync(path.join(dir, name), "x");
	return dir;
};
afterEach(() => {
	for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("project files the trust prompt lists", () => {
	it.each(["CLAUDE.md", "AGENTS.override.md", "AGENTS.md"])("lists %s alone", (name) => {
		expect(projectFileNames(folderWith(name))).toEqual([name]);
	});
	it("lists nothing for a folder without project files", () => {
		expect(projectFileNames(folderWith("notes.txt"))).toEqual([]);
	});
});
