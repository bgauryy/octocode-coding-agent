import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { backfillVectors } from "../../src/octocode/history/vectors/backfill.ts";
import { useEmbedder } from "../../src/octocode/history/vectors/embedder.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { RECORD_DOC_SOURCES } from "../../src/octocode/native/tools/archive/record-docs.ts";
import { createMemoryTool } from "../../src/octocode/native/tools/memory/tool.ts";
import { fakeCtx, fakePermission } from "./fake-host.ts";
import { fakeEmbedder } from "./recall-eval/fake-embedder.ts";

let root: string;
let cwd: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-note-search-"));
	cwd = path.join(root, "repo");
	fs.mkdirSync(path.join(cwd, "src", "ui"), { recursive: true });
	fs.writeFileSync(path.join(cwd, "src", "ui", "footer.ts"), "export const x = 1;\n");
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
});

afterEach(() => {
	useEmbedder(undefined);
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

/** Runs one read of the tool and returns the ids it names, in order, with its text. */
async function read(params: Record<string, unknown>, isSubagent = false) {
	const tool = createMemoryTool(() => memoryStore(cwd), { isSubagent, permission: fakePermission() });
	const result = await tool.execute(
		"t",
		{ op: "search", ...params } as never,
		undefined,
		undefined,
		fakeCtx({ cwd }) as never,
	);
	const text = (result.content[0] as { text: string }).text;
	return { text, ids: [...text.matchAll(/^M(\d+)$/gm)].map((match) => Number(match[1])) };
}

const note = (title: string, extra: Record<string, unknown> = {}, sources: string[] = []) => {
	const store = memoryStore(cwd);
	const { memory } = store.set({ title, author: "agent", ...extra }, Date.now(), undefined, sources);
	if (sources.length > 0) store.finalizeSources(memory);
	return memory.id;
};

describe("memory search by URL", () => {
	it("finds the notes that link to the page, to one below it, or to its parent, however the URL is spelled", async () => {
		const repo = note("Upstream", { body: "see https://github.com/acme/widgets for the source" });
		const issue = note("Known defect", { body: "https://www.github.com/acme/widgets/issues/7." });
		note("Other project", { body: "https://github.com/acme/widgets-old" });
		note("Host only", { body: "https://github.com" });
		note("No link", { body: "acme widgets on github" });
		for (const url of [
			"https://github.com/acme/widgets",
			"http://GitHub.com/acme/widgets/?tab=readme#top",
			"github.com/acme/widgets",
		])
			expect(new Set((await read({ paths: [url] })).ids), url).toEqual(new Set([repo, issue]));
		const page = await read({ paths: ["https://github.com/acme/widgets/issues/7"] });
		expect(new Set(page.ids)).toEqual(new Set([repo, issue]));
	});

	it("finds every note of a host, and puts linked notes before word matches", async () => {
		const words = note("Widgets widgets", { body: "widgets" });
		const linked = note("Dashboard", { body: "https://grafana.acme.dev/d/1" });
		expect((await read({ paths: ["https://grafana.acme.dev"] })).ids).toEqual([linked]);
		expect((await read({ keywords: "widgets https://grafana.acme.dev/d/1" })).ids).toEqual([linked, words]);
	});
});

describe("memory search by file or folder", () => {
	it("finds a note about a file below the named folder", async () => {
		const footer = note("Chip labels", {}, ["src/ui/footer.ts"]);
		note("Unrelated");
		const spelled = ["src/ui", "src/ui/", "./src/ui", "src/ui/../ui", "src\\ui", path.join(cwd, "src", "ui")];
		for (const place of [...spelled, "src/ui/footer.ts", path.join(cwd, "src", "ui", "footer.ts"), "footer.ts"])
			expect((await read({ paths: [place] })).ids, place).toEqual([footer]);
	});
});

describe("memory search by file, for a note that belongs to no repository", () => {
	it("does not place a global note by its file path, and still finds it by words", async () => {
		const wide = note("Chip labels", { scope: "global" }, ["src/ui/footer.ts"]);
		for (const place of ["src/ui/footer.ts", "footer.ts", "src/ui"])
			expect((await read({ paths: [place] })).ids, place).toEqual([]);
		expect((await read({ keywords: "chip labels" })).ids).toEqual([wide]);
	});
});

describe("memory search by property", () => {
	it.each([false, true])("keeps only the kind asked for, alone or with words (subagent: %s)", async (isSubagent) => {
		const gotcha = note("Retry budget", { kind: "gotcha" });
		note("Retry policy", { kind: "decision" });
		expect((await read({ kind: "gotcha" }, isSubagent)).ids).toEqual([gotcha]);
		expect((await read({ op: "list", kind: "gotcha" }, isSubagent)).ids).toEqual([gotcha]);
		expect((await read({ keywords: "retry", kind: "gotcha" }, isSubagent)).ids).toEqual([gotcha]);
	});

	it("loads a note of the kind asked for however many newer ones there are", async () => {
		note("Retry budget", { kind: "gotcha" });
		const letters = "abcdefghijklmno";
		for (let i = 0; i < 205; i++) {
			const word = `${letters[Math.floor(i / 15)]}${letters[i % 15]}`;
			note(`${word}one ${word}two ${word}three`);
		}
		expect((await read({ op: "get", kind: "gotcha" })).text).toContain("Retry budget");
	});

	it("keeps only pinned notes, and still asks for something to search", async () => {
		const pin = note("Short replies", { pinned: true });
		note("Long replies");
		expect((await read({ pinned: true })).ids).toEqual([pin]);
		await expect(read({})).rejects.toThrow("needs");
	});
});

describe("memory search by meaning", () => {
	it("finds a note that shares no word with the query and says why, after the notes that do", async () => {
		const meaning = note("Dependencies are installed with yarn", { body: "lockfile" });
		const word = note("The package label is blue");
		expect((await read({ keywords: "package manager" })).ids).toEqual([word]);
		useEmbedder(fakeEmbedder());
		await backfillVectors(cwd, { sources: RECORD_DOC_SOURCES });
		const found = await read({ keywords: "package manager" });
		expect(found.ids).toContain(meaning);
		expect(found.ids).toContain(word);
		expect(found.text.split(`M${meaning}\n`)[1]).toContain("similar meaning");
		expect((await read({ keywords: "package manager", kind: "gotcha" })).ids).toEqual([]);
	});

	it("pages through a long ranked list without a gap or a repeat", async () => {
		const all = Array.from({ length: 12 }, (_, i) =>
			note(`Zebra ${"abcdefghijkl"[i]}${"abcdefghijkl"[i]}${"abcdefghijkl"[i]} rule`),
		);
		const first = await read({ keywords: "zebra", limit: 5 });
		const cursorOf = (text: string) => /cursor (\S+)/.exec(text)?.[1];
		const second = await read({ keywords: "zebra", limit: 5, cursor: cursorOf(first.text) });
		const third = await read({ keywords: "zebra", limit: 5, cursor: cursorOf(second.text) });
		expect([...first.ids, ...second.ids, ...third.ids].sort((a, b) => a - b)).toEqual(all);
		expect(cursorOf(third.text)).toBeUndefined();
	});
});
