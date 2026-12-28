import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UsageRecorder, usageCounts } from "../src/usage-counts.ts";
import { SKILL_MIN_LISTED, SkillUseRecorder, skillUsage } from "../src/usage-skills.ts";
import { processLifetime } from "../src/process-lifetime.ts";
import { load } from "../src/usage-file.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-skills-"));
const file = () => path.join(fs.mkdtempSync(path.join(dir, "f-")), "tool-usage.json");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 15, 12);
const skillFile = path.join(dir, "demo", "SKILL.md");
fs.mkdirSync(path.dirname(skillFile), { recursive: true });
fs.writeFileSync(skillFile, "# demo\n");

describe("skill use counts", () => {
	it("counts a skill once per session and kind, keyed by canonical path", () => {
		const at = file();
		const link = path.join(dir, "link");
		fs.rmSync(link, { force: true });
		fs.symlinkSync(path.dirname(skillFile), link);
		const recorder = new SkillUseRecorder(() => at);
		recorder.record("loaded", "s1", [skillFile, path.join(link, "SKILL.md")], NOW);
		recorder.record("loaded", "s1", [skillFile], NOW);
		recorder.record("listed", "s1", [skillFile], NOW);
		recorder.record("loaded", "s2", [skillFile], NOW);
		const real = fs.realpathSync(skillFile);
		expect([...skillUsage(at, NOW)]).toEqual([[real, { listed: 1, loaded: 2 }]]);
	});

	it("keeps a failed write for the process's exit, and lets go of it once written", () => {
		const at = file();
		const pending = () => processLifetime.names().filter((name) => name === "skill usage retry").length;
		let blocked = true;
		const recorder = new SkillUseRecorder(() => (blocked ? path.join(at, "missing", "usage.json") : at));
		recorder.record("loaded", "s1", [skillFile], NOW);
		expect(pending()).toBe(1);
		blocked = false;
		recorder.record("listed", "s1", [skillFile], NOW);
		expect(pending()).toBe(0);
		expect(skillUsage(at, NOW).get(fs.realpathSync(skillFile))).toEqual({ listed: 1, loaded: 1 });
	});

	it("keeps skills 30 days while tool counts stay at 7, and leaves tool counts alone", () => {
		const at = file();
		new UsageRecorder(
			() => at,
			() => "main",
		).record("called", ["native/read"], NOW - 10 * DAY);
		new UsageRecorder(
			() => at,
			() => "main",
		).record("called", ["native/read"], NOW);
		new SkillUseRecorder(() => at).record("loaded", "old", [skillFile], NOW - 29 * DAY);
		new SkillUseRecorder(() => at).record("loaded", "older", [skillFile], NOW - 31 * DAY);
		new SkillUseRecorder(() => at).record("listed", "now", [skillFile], NOW);
		expect(skillUsage(at, NOW).get(fs.realpathSync(skillFile))).toEqual({ listed: 1, loaded: 1 });
		expect(usageCounts(at, "main", NOW)["native/read"]).toMatchObject({ called: 1 });
		expect(Object.keys(load(at).days)).toHaveLength(1);
	});

	it("writes no skills field until a skill is counted", () => {
		const at = file();
		new UsageRecorder(
			() => at,
			() => "main",
		).record("called", ["native/read"], NOW);
		expect(Object.keys(JSON.parse(fs.readFileSync(at, "utf8")))).toEqual(["days", "sizes", "snapshots"]);
	});

	it("reads an older or malformed file as no data and never throws", () => {
		const at = file();
		fs.writeFileSync(at, JSON.stringify({ days: {}, sizes: {}, snapshots: {} }));
		expect(skillUsage(at, NOW).size).toBe(0);
		for (const text of [
			"{",
			"[]",
			'{"skills":7}',
			'{"skills":{"2026-11-15":{"/x":"bad","/y":{"loaded":"a","listed":-1}}}}',
			'{"skills":{"2026-11-15":5}}',
		]) {
			fs.writeFileSync(at, text);
			expect(() => skillUsage(at, NOW)).not.toThrow();
			expect([...skillUsage(at, NOW).values()].every((c) => c.loaded === 0 && c.listed === 0)).toBe(true);
		}
		expect(skillUsage(path.join(dir, "missing.json"), NOW).size).toBe(0);
	});

	it("exposes the sessions-listed threshold", () => {
		expect(SKILL_MIN_LISTED).toBe(20);
	});

	it("does not throw when the file cannot be written", () => {
		const blocked = path.join(dir, "blocked");
		fs.mkdirSync(blocked, { recursive: true });
		expect(() => new SkillUseRecorder(() => blocked).record("loaded", "s", [skillFile], NOW)).not.toThrow();
	});
});
