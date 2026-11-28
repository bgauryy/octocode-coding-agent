import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { usageTiers, UsageRecorder, type UsageGroup } from "../src/usage-counts.ts";

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "usage-tiers-")), "tool-usage.json");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 15, 12);

/** `declared` sessions on day `daysAgo` declare `tool`; the first `used` call it and `refused` calls are refused. */
function day(
	at: string,
	tool: string,
	declared: number,
	used: number,
	daysAgo = 0,
	refused = 0,
	group: UsageGroup = "main",
) {
	const now = NOW - daysAgo * DAY;
	for (let i = 0; i < declared; i++) {
		const recorder = new UsageRecorder(
			() => at,
			() => group,
		);
		recorder.record("declared", [tool], now);
		if (i < used) recorder.record("called", [tool], now);
		if (i < refused) recorder.record("refused", [tool], now);
	}
}

const tiersOf = (at: string, now = NOW, options = {}) => {
	const tiers = usageTiers(at, "main", now, options);
	return { full: [...tiers.full], promoted: [...tiers.promoted], demoted: [...tiers.demoted] };
};

describe("tool tiers from use", () => {
	it("demotes below 2% at 20 declaring sessions over 3 days, not at 19 sessions or 2 days", () => {
		const a = file();
		day(a, "t/idle", 7, 0, 0);
		day(a, "t/idle", 7, 0, 1);
		day(a, "t/idle", 6, 0, 2);
		expect(tiersOf(a).demoted).toEqual(["t/idle"]);
		const few = file();
		day(few, "t/idle", 7, 0, 0);
		day(few, "t/idle", 7, 0, 1);
		day(few, "t/idle", 5, 0, 2);
		expect(tiersOf(few).demoted).toEqual([]);
		const short = file();
		day(short, "t/idle", 10, 0, 0);
		day(short, "t/idle", 10, 0, 1);
		expect(tiersOf(short).demoted).toEqual([]);
	});

	it("demotes at 1% of 100 sessions, not at exactly 2%, and not a tool with a refusal", () => {
		const at = file();
		day(at, "t/one", 40, 1, 0);
		day(at, "t/one", 30, 0, 1);
		day(at, "t/one", 30, 0, 2);
		day(at, "t/two", 40, 2, 0);
		day(at, "t/two", 30, 0, 1);
		day(at, "t/two", 30, 0, 2);
		for (const ago of [0, 1, 2]) day(at, "t/refused", 20, 0, ago, ago === 0 ? 1 : 0);
		expect(tiersOf(at).demoted).toEqual(["t/one"]);
	});

	it("keeps a demoted tool demoted between 2% and 10%, and brings it back at 10%", () => {
		const at = file();
		for (const ago of [0, 1, 2]) day(at, "t/x", 10, 0, ago);
		expect(tiersOf(at, NOW, { version: "1" }).demoted).toEqual(["t/x"]);
		// 100 declaring sessions, 6 used it: between the two rates, still listed.
		day(at, "t/x", 70, 6, -1);
		expect(tiersOf(at, NOW + DAY, { version: "1" }).demoted).toEqual(["t/x"]);
		// 140 declaring sessions, 46 used it.
		day(at, "t/x", 40, 40, -2);
		expect(tiersOf(at, NOW + 2 * DAY, { version: "1" }).demoted).toEqual([]);
	});

	it("declares a tool in full from 25% with few refusals, thin from 10%", () => {
		const at = file();
		day(at, "t/often", 20, 5);
		day(at, "t/some", 20, 2);
		day(at, "t/often-refused", 20, 5, 0, 5);
		day(at, "t/mid", 20, 4);
		const tiers = tiersOf(at);
		expect(tiers.full).toEqual(["t/often"]);
		expect(tiers.promoted).toEqual(["t/mid", "t/often", "t/often-refused", "t/some"]);
		expect(usageTiers(at, "main", NOW, { fullMinRate: 0.2 }).full.has("t/mid")).toBe(true);
	});

	it("keeps the day's tiers while counts change, and computes again the next day", () => {
		const at = file();
		day(at, "t/a", 20, 5);
		const first = tiersOf(at, NOW, { version: "1" });
		day(at, "t/b", 20, 20);
		expect(tiersOf(at, NOW + 1000, { version: "1" })).toEqual(first);
		expect(tiersOf(at, NOW + DAY, { version: "1" }).promoted).toEqual(["t/a", "t/b"]);
	});

	it("computes again under other thresholds", () => {
		const at = file();
		day(at, "t/a", 20, 5);
		expect(tiersOf(at, NOW, { version: "1" }).full).toEqual(["t/a"]);
		expect(tiersOf(at, NOW, { version: "1", fullMinRate: 0.5 }).full).toEqual([]);
	});
});
