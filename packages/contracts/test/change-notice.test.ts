/**
 * Writes the change-notice fixtures the Rust mirror reads (`crates/octocode-core-contracts/fixtures/change-notice/`:
 * `facts.ndjson`, `plan.ndjson`) and checks every line against the schemas. With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`
 * the files are written; otherwise a file that differs fails.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isChangeNoticeFacts, parseChangeNoticePlan } from "../src/change-notice.ts";

const DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../crates/octocode-core-contracts/fixtures/change-notice",
);
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

const event = {
	path: "src/a.ts",
	kind: "changed",
	atMs: 1_000,
	relation: "held",
	heldPath: "src/a.ts",
	ownInFlight: false,
};
const FIXTURES: Record<string, unknown[]> = {
	facts: [
		{
			nowMs: 2_000,
			self: "me",
			debounceMs: 60_000,
			maxRelated: 5,
			events: [
				{ ...event, writer: "swift-orca", item: "B12" },
				{ ...event, path: "src/util.ts", relation: "import", kind: "removed" },
				{ ...event, ownInFlight: true, ownTargets: ["src/a.ts", "docs/"] },
				{ ...event, ownInFlight: true, ownUnconfined: true, ownCommand: "npm install" },
				{ ...event, ownInFlight: true, ownHook: true },
			],
			lastNotified: { "src/b.ts": 500 },
			waiting: { agents: ["calm-otter"], paths: ["docs/"] },
		},
		{
			nowMs: 0,
			self: "",
			debounceMs: 0,
			maxRelated: 0,
			events: [],
			lastNotified: {},
			waiting: { agents: [], paths: [] },
		},
	],
	plan: [
		{
			notices: [
				{
					path: "src/a.ts",
					kind: "changed",
					actor: "agent",
					agents: ["swift-orca"],
					relation: "held",
					heldPath: "src/a.ts",
					item: "B12",
					atMs: 1_000,
				},
				{
					path: "src/c.ts",
					kind: "changed",
					actor: "outside",
					agents: [],
					relation: "held",
					heldPath: "src/c.ts",
					atMs: 1_000,
					during: "npm install",
				},
			],
			related: [],
			moreRelated: 0,
			deferred: [{ ...event, path: "src/b.ts", heldPath: "src/b.ts" }],
			dueMs: 60_500,
			lastNotified: { "src/a.ts": 2_000, "src/b.ts": 500 },
		},
		{ notices: [], related: [], moreRelated: 0, deferred: [], lastNotified: {} },
	],
};

describe("change notice fixtures", () => {
	it.each(Object.keys(FIXTURES))("%s matches what the schemas accept", (file) => {
		const lines = FIXTURES[file] ?? [];
		for (const line of lines) {
			if (file === "facts") expect(isChangeNoticeFacts(line), JSON.stringify(line)).toBe(true);
			else expect(parseChangeNoticePlan(line)).toEqual(line);
		}
		const path = join(DIR, `${file}.ndjson`);
		const content = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
		if (UPDATE) {
			mkdirSync(DIR, { recursive: true });
			writeFileSync(path, content);
			return;
		}
		expect(existsSync(path), `${file} is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(true);
		expect(readFileSync(path, "utf8"), `${file} is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1`).toBe(content);
	});

	it("refuses an unknown kind, an open object and a plan missing its state", () => {
		const facts = FIXTURES.facts?.[0] as Record<string, unknown>;
		expect(isChangeNoticeFacts({ ...facts, events: [{ ...event, kind: "renamed" }] })).toBe(false);
		expect(isChangeNoticeFacts({ ...facts, extra: 1 })).toBe(false);
		expect(() => parseChangeNoticePlan({ notices: [], related: [], moreRelated: 0, deferred: [] })).toThrow(
			/lastNotified/,
		);
	});
});
