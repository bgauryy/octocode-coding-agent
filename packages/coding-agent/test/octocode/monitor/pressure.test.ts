import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, pressureEpisodes } from "../../../../db/src/api.ts";
import { openAgentDb } from "../../../src/storage/database.ts";
import { tmp } from "../helpers.ts";
import {
	PRESSURE_NOTICES_PER_SESSION,
	type PressureMode,
	PressureSession,
	pressureModeOf,
	pressureRule,
} from "../../../src/octocode/monitor/attention/pressure.ts";
import { MonitorLedger, type Attention } from "../../../src/octocode/monitor/ledger.ts";

let agent: AgentDb;
let file: string;
beforeEach(() => {
	file = path.join(tmp(), "workspace.db");
	agent = openAgentDb(file);
});
afterEach(() => agent.close());

const MIN = 60_000;
const rule = pressureRule({ id: "recurring-errors", enter: 3 });

function session(id: string, mode: PressureMode = "shadow", clock = { now: 0 }) {
	const ledger = new MonitorLedger(() => clock.now);
	const alerts: Attention[] = [];
	ledger.subscribe((alert) => alerts.push(alert));
	const pressure = new PressureSession({
		workspaceId: "w1",
		sessionId: id,
		db: () => agent.db,
		mode: () => mode,
		ledger,
		now: () => clock.now,
	});
	return { pressure, alerts, clock };
}

describe("pressureRule", () => {
	it("defaults exit to 0.8 × enter and the cooldown to ten minutes", () => {
		expect(rule).toMatchObject({ enter: 3, exit: 2.4, cooldownMs: 10 * MIN });
		expect(pressureRule({ id: "stuck", enter: 1, exit: 0.5, cooldownMs: 0 })).toMatchObject({
			exit: 0.5,
			cooldownMs: 0,
		});
	});

	it("reads the mode from monitor.pressures and falls back to shadow", () => {
		expect(pressureModeOf(undefined, "stuck")).toBe("shadow");
		expect(pressureModeOf({ monitor: { pressures: { stuck: "on", "recurring-errors": "off" } } }, "stuck")).toBe("on");
		expect(pressureModeOf({ monitor: { pressures: { "recurring-errors": "off" } } }, "recurring-errors")).toBe("off");
		expect(pressureModeOf({ monitor: { pressures: { stuck: "loud" as never } } }, "stuck")).toBe("shadow");
	});
});

describe("PressureSession", () => {
	it("fires once out of range, stays silent, and closes back inside exit", () => {
		const { pressure } = session("s1");
		expect(pressure.evaluate(rule, "a", 3)).toEqual({ action: "fire", mode: "shadow" });
		expect(pressure.evaluate(rule, "a", 9)).toBeUndefined();
		expect(pressure.evaluate(rule, "a", 2.6)).toBeUndefined();
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.state).toBe("open");
		expect(pressure.evaluate(rule, "a", 2)).toBeUndefined();
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.state).toBe("closed");
	});

	it("stays silent for a second episode within the cooldown", () => {
		const { pressure, clock } = session("s1");
		expect(pressure.evaluate({ ...rule, escalates: false }, "a", 3)).toBeDefined();
		pressure.evaluate(rule, "a", 0);
		clock.now = 2 * MIN;
		expect(pressure.evaluate(rule, "a", 3)).toBeUndefined();
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.fires).toBe(1);
	});

	it("fires a key once per session, escalates once for its next stretch, then is silent", () => {
		const { pressure, clock } = session("s1");
		const stuck = pressureRule({ id: "stuck", enter: 1, cooldownMs: 0, perSession: true });
		expect(pressure.evaluate(stuck, "bash", 1)?.action).toBe("fire");
		pressure.evaluate(stuck, "bash", 0);
		clock.now = 1;
		expect(pressure.evaluate(stuck, "bash", 1)?.action).toBe("escalate");
		pressure.evaluate(stuck, "bash", 0);
		clock.now = 2;
		expect(pressure.evaluate(stuck, "bash", 1)).toBeUndefined();
	});

	it("tells at most three notices per session, shadow ones counted", () => {
		const { pressure } = session("s1");
		const fired = ["a", "b", "c", "d", "e"].map((key) => pressure.evaluate(rule, key, 5));
		expect(fired.filter(Boolean)).toHaveLength(PRESSURE_NOTICES_PER_SESSION);
		expect(pressure.told).toBe(PRESSURE_NOTICES_PER_SESSION);
		expect(pressureEpisodes.list(agent.db, "w1")).toHaveLength(PRESSURE_NOTICES_PER_SESSION);
	});

	it("fires once when two sessions race on one key", () => {
		const first = session("s1").pressure.evaluate(rule, "a", 4);
		const second = session("s2").pressure.evaluate(rule, "a", 4);
		expect([first, second].filter(Boolean)).toHaveLength(1);
	});

	it("stays silent for a reading another connection is writing, and fires it once the lock is gone", () => {
		const other = openAgentDb(file);
		const { pressure } = session("s1");
		const { pressure: winner } = session("s2");
		agent.db.exec("BEGIN IMMEDIATE");
		let loser: ReturnType<typeof pressure.evaluate>;
		try {
			// The winner's connection holds the write lock: the loser's claim is refused at once, not waited for.
			loser = new PressureSession({
				workspaceId: "w1",
				sessionId: "s3",
				db: () => other.db,
				mode: () => "shadow",
				ledger: new MonitorLedger(() => 0),
				now: () => 0,
			}).evaluate(rule, "a", 5);
		} finally {
			agent.db.exec("ROLLBACK");
		}
		expect(loser).toBeUndefined();
		expect(pressureEpisodes.list(agent.db, "w1")).toEqual([]);
		expect([pressure.evaluate(rule, "a", 5), winner.evaluate(rule, "a", 5)].filter(Boolean)).toHaveLength(1);
		other.close();
	});

	it("keeps per-session keys of two sessions apart", () => {
		const stuck = pressureRule({ id: "stuck", enter: 1, cooldownMs: 0, perSession: true });
		expect(session("s1").pressure.evaluate(stuck, "bash", 1)).toBeDefined();
		expect(session("s2").pressure.evaluate(stuck, "bash", 1)).toBeDefined();
	});

	it("evaluates and records nothing when off", () => {
		const { pressure, alerts } = session("s1", "off");
		expect(pressure.evaluate(rule, "a", 9)).toBeUndefined();
		expect(pressureEpisodes.list(agent.db, "w1")).toEqual([]);
		expect(alerts).toEqual([]);
	});

	it("publishes a redacted, non-waking pressure alert to the ledger and marks the episode as not acted in shadow", () => {
		const { pressure, alerts } = session("s1");
		const outcome = pressure.evaluate(rule, "a", 5, "token sk-ant-api03-abcdefghijklmnopqrstuvwx leaked")!;
		pressure.publish(rule, outcome, "a", 5, "token sk-ant-api03-abcdefghijklmnopqrstuvwx leaked");
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({
			rule: "recurring-errors",
			alertKind: "pressure",
			wakes: false,
			mode: "shadow",
			subject: "a",
		});
		expect(alerts[0].sample).not.toContain("sk-ant");
		const row = pressureEpisodes.list(agent.db, "w1")[0];
		expect(row.acted).toBe(false);
		expect(row.sample).not.toContain("sk-ant");
	});
});
