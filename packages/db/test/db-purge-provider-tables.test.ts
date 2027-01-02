import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, openDatabase, providerPacing, providerThroughput, purge } from "../src/api.ts";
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

const total = (table: string) => (agent.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("purge.all", () => {
	it("clears the provider pacing and throughput tables", () => {
		agent.db.exec(`INSERT INTO provider_pacing (key, tat, blocked_until, updated_at) VALUES ('k', 1, 0, 1);
			INSERT INTO provider_pacing_hints (key, spread_ms, spread_until, updated_at) VALUES ('k', 10, 20, 1);
			INSERT INTO provider_throughput_reservations (key, window_start, reservation_id, estimated_tokens, created_at)
				VALUES ('k', 0, 'r', 5, 1);
			INSERT INTO provider_throughput_state (key, scale, successes, updated_at) VALUES ('k', 1.0, 1, 1);`);
		purge.all(agent.db, agent.mirror.db);
		expect(
			["provider_pacing", "provider_pacing_hints", "provider_throughput_reservations", "provider_throughput_state"].map(
				total,
			),
		).toEqual([0, 0, 0, 0]);
	});

	it("counts what each clear removed and tolerates absent tables", () => {
		agent.db.exec("INSERT INTO provider_pacing (key, tat, blocked_until, updated_at) VALUES ('k', 1, 0, 1)");
		expect(providerPacing.clear(agent.db)).toBe(1);
		agent.db.exec("DROP TABLE provider_throughput_reservations; DROP TABLE provider_throughput_state");
		expect(providerThroughput.clear(agent.db)).toBe(0);
	});
});
