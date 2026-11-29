import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, openDatabase, providerPacing as p } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
});
afterEach(() => agent.close());

const NOW = 1_000_000;
const claim = (patch: Partial<Parameters<typeof p.claim>[1]> = {}) =>
	p.claim(agent.db, { key: "k", now: NOW, intervalMs: 3_000, burst: 2, ...patch });

describe("providerPacing claim", () => {
	it("admits a burst at once, then spaces claims by the interval", () => {
		expect(claim().admitted).toBe(true);
		expect(claim().admitted).toBe(true);
		expect(claim()).toEqual({ admitted: false, retryAt: NOW + 3_000, blocked: false });
		expect(claim({ now: NOW + 2_999 }).admitted).toBe(false);
		expect(claim({ now: NOW + 3_000 }).admitted).toBe(true);
		expect(claim({ now: NOW + 3_000 })).toMatchObject({ admitted: false, retryAt: NOW + 6_000 });
	});

	it("refills after idle, up to the burst", () => {
		claim();
		claim();
		expect(claim({ now: NOW + 600_000 }).admitted).toBe(true);
		expect(claim({ now: NOW + 600_000 }).admitted).toBe(true);
		expect(claim({ now: NOW + 600_000 }).admitted).toBe(false);
	});

	it("keeps keys apart", () => {
		claim();
		claim();
		expect(claim({ key: "other" }).admitted).toBe(true);
	});

	it("leaves the last burst slot to a foreground claim", () => {
		expect(claim({ background: true }).admitted).toBe(true);
		expect(claim({ background: true })).toMatchObject({ admitted: false });
		expect(claim().admitted).toBe(true);
		expect(claim({ key: "one", burst: 1, background: true }).admitted).toBe(false);
	});

	it("gives the latest claim back", () => {
		claim();
		const second = claim();
		expect(second).toMatchObject({ admitted: true, tat: NOW + 6_000 });
		p.release(agent.db, "k", 3_000, NOW, NOW + 6_000);
		expect(claim().admitted).toBe(true);
	});

	it("undoes only its own claim: releasing an earlier claim after a later one changes nothing", () => {
		const a = claim();
		const b = claim();
		expect(a).toMatchObject({ admitted: true, tat: NOW + 3_000 });
		expect(b).toMatchObject({ admitted: true, tat: NOW + 6_000 });
		p.release(agent.db, "k", 3_000, NOW, NOW + 3_000);
		// B's spacing still holds: the burst is spent.
		expect(claim()).toMatchObject({ admitted: false, retryAt: NOW + 3_000 });
	});

	it("refuses until a block ends, and flags it", () => {
		p.block(agent.db, "k", NOW + 10_000, NOW);
		p.block(agent.db, "k", NOW + 5_000, NOW);
		expect(claim()).toEqual({ admitted: false, retryAt: NOW + 10_000, blocked: true });
		expect(claim({ now: NOW + 10_000 }).admitted).toBe(true);
	});

	it("rejects bad input", () => {
		expect(() => claim({ intervalMs: 0 })).toThrow(RangeError);
		expect(() => claim({ burst: 0 })).toThrow(RangeError);
	});
});

describe("providerPacing hints", () => {
	it("keeps a learned limit and a spread per key, and drops the spread once it ended", () => {
		expect(p.hints(agent.db, "k", NOW)).toEqual({ spreadMs: 0 });
		p.learn(agent.db, "k", { limit: 6, spreadMs: 2_000, spreadUntil: NOW + 10_000 }, NOW);
		expect(p.hints(agent.db, "k", NOW)).toEqual({ learnedRpm: 6, spreadMs: 2_000 });
		expect(p.hints(agent.db, "k", NOW + 10_000)).toEqual({ learnedRpm: 6, spreadMs: 0 });
		expect(p.hints(agent.db, "other", NOW)).toEqual({ spreadMs: 0 });
	});

	it("updates only what a response carried", () => {
		p.learn(agent.db, "k", { limit: 6 }, NOW);
		p.learn(agent.db, "k", { spreadMs: 500, spreadUntil: NOW + 5_000 }, NOW);
		expect(p.hints(agent.db, "k", NOW)).toEqual({ learnedRpm: 6, spreadMs: 500 });
		p.learn(agent.db, "k", { limit: 12 }, NOW);
		expect(p.hints(agent.db, "k", NOW)).toEqual({ learnedRpm: 12, spreadMs: 500 });
	});
});
