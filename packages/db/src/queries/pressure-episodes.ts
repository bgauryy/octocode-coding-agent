import type { DatabaseSync } from "node:sqlite";
import { PRESSURE_EPISODES_SCHEMA } from "../schema-pressures.ts";
import { inTransaction } from "./transaction.ts";

/**
 * The episodes of the monitor's pressure rules (`monitor/attention/pressure.ts`): a reading at or above `enter` opens one,
 * a reading at or below `exit` closes it, and what lies between keeps the state (hysteresis). One row per (workspace, rule,
 * key) holds the latest episode; `claim` decides in one write transaction, so two sessions reading the same data fire a
 * rule once. Rows not touched for the retention window are dropped by the next claim.
 */

/** How long an untouched episode is kept: longer than the 14-day shadow period and its remeasure. */
export const PRESSURE_RETENTION_MS = 30 * 24 * 3_600_000;

export interface PressureEpisode {
	workspaceId: string;
	rule: string;
	key: string;
	state: "open" | "closed";
	openedAt: number;
	closedAt: number | null;
	firedAt: number | null;
	/** Fires over the row's life (one per episode that was out of cooldown). */
	fires: number;
	escalatedAt: number | null;
	value: number;
	/** The rule was `on` when it fired: it acted, not only recorded. */
	acted: boolean;
	/** The redacted text the rule recorded when it fired. */
	sample: string;
	updatedAt: number;
}

export interface PressureClaim {
	workspaceId: string;
	rule: string;
	key: string;
	value: number;
	enter: number;
	exit: number;
	now: number;
	/** Minimum time between two fires of one key. */
	cooldownMs: number;
	/** An episode still open after the cooldown may escalate once. */
	escalates: boolean;
	acted: boolean;
	/** Already redacted. */
	sample: string;
}

/** What `claim` decided (an open shadow episode fires once more when the rule turns on): `fire` the first time out of range (and out of cooldown), `escalate` once, `close` back inside `exit`, else `none`. */
export type PressureAction = "fire" | "escalate" | "close" | "none";

interface Row {
	workspace_id: string;
	rule: string;
	key: string;
	state: "open" | "closed";
	opened_at: number;
	closed_at: number | null;
	fired_at: number | null;
	fires: number;
	escalated_at: number | null;
	value: number;
	acted: number;
	sample: string;
	updated_at: number;
}

const ensured = new WeakSet<DatabaseSync>();

/** Creates the table once per connection. */
export function ensure(db: DatabaseSync): void {
	if (ensured.has(db)) return;
	db.exec(PRESSURE_EPISODES_SCHEMA);
	ensured.add(db);
}

const toEpisode = (row: Row): PressureEpisode => ({
	workspaceId: row.workspace_id,
	rule: row.rule,
	key: row.key,
	state: row.state,
	openedAt: row.opened_at,
	closedAt: row.closed_at,
	firedAt: row.fired_at,
	fires: row.fires,
	escalatedAt: row.escalated_at,
	value: row.value,
	acted: row.acted === 1,
	sample: row.sample,
	updatedAt: row.updated_at,
});

const SELECT = "SELECT * FROM pressure_episodes WHERE workspace_id = ? AND rule = ? AND key = ?";

/** Decides one reading of one key and records the episode, in one transaction. */
export function claim(db: DatabaseSync, input: PressureClaim): PressureAction {
	ensure(db);
	const { workspaceId, rule, key, value, now } = input;
	return inTransaction(db, () => {
		db.prepare("DELETE FROM pressure_episodes WHERE updated_at < ?").run(now - PRESSURE_RETENTION_MS);
		const row = db.prepare(SELECT).get(workspaceId, rule, key) as unknown as Row | undefined;
		if (value <= input.exit) {
			if (row?.state !== "open") return "none";
			db.prepare(
				"UPDATE pressure_episodes SET state = 'closed', closed_at = ?, value = ?, updated_at = ? WHERE workspace_id = ? AND rule = ? AND key = ?",
			).run(now, value, now, workspaceId, rule, key);
			return "close";
		}
		if (value < input.enter) return "none";
		if (row?.state === "open" && row.acted === 0 && input.acted && row.fired_at !== null) {
			// The rule went from shadow to on while the episode was open: its first acting fire is now, once.
			db.prepare(
				"UPDATE pressure_episodes SET acted = 1, fires = fires + 1, fired_at = ?, escalated_at = NULL, value = ?, sample = ?, updated_at = ? WHERE workspace_id = ? AND rule = ? AND key = ?",
			).run(now, value, input.sample, now, workspaceId, rule, key);
			return "fire";
		}
		if (row?.state === "open") {
			const due =
				input.escalates && row.fired_at !== null && row.escalated_at === null && now - row.fired_at >= input.cooldownMs;
			db.prepare(
				"UPDATE pressure_episodes SET value = ?, updated_at = ?, escalated_at = CASE WHEN ? THEN ? ELSE escalated_at END WHERE workspace_id = ? AND rule = ? AND key = ?",
			).run(value, now, due ? 1 : 0, now, workspaceId, rule, key);
			return due ? "escalate" : "none";
		}
		// A new episode inside the cooldown of the last fire opens silent: it is recorded but tells nobody.
		const quiet = row?.fired_at != null && now - row.fired_at < input.cooldownMs;
		db.prepare(
			`INSERT INTO pressure_episodes (workspace_id, rule, key, state, opened_at, closed_at, fired_at, fires, escalated_at, value, acted, sample, updated_at)
			 VALUES (?, ?, ?, 'open', ?, NULL, ?, ?, NULL, ?, ?, ?, ?)
			 ON CONFLICT(workspace_id, rule, key) DO UPDATE SET state = 'open', opened_at = excluded.opened_at, closed_at = NULL,
			   fired_at = ${quiet ? "pressure_episodes.fired_at" : "excluded.fired_at"},
			   fires = pressure_episodes.fires + ${quiet ? 0 : 1}, escalated_at = NULL, value = excluded.value,
			   acted = ${quiet ? "pressure_episodes.acted" : "excluded.acted"},
			   sample = ${quiet ? "pressure_episodes.sample" : "excluded.sample"}, updated_at = excluded.updated_at`,
		).run(
			workspaceId,
			rule,
			key,
			now,
			quiet ? null : now,
			quiet ? 0 : 1,
			value,
			input.acted ? 1 : 0,
			input.sample,
			now,
		);
		return quiet ? "none" : "fire";
	});
}

/** The episodes of `workspaceId`, newest first; none when the table was never created. */
export function list(db: DatabaseSync, workspaceId: string, rule?: string): PressureEpisode[] {
	if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pressure_episodes'").get()) return [];
	const rows = (rule === undefined
		? db.prepare("SELECT * FROM pressure_episodes WHERE workspace_id = ? ORDER BY updated_at DESC").all(workspaceId)
		: db
				.prepare("SELECT * FROM pressure_episodes WHERE workspace_id = ? AND rule = ? ORDER BY updated_at DESC")
				.all(workspaceId, rule)) as unknown as Row[];
	return rows.map(toEpisode);
}

/** All-data purge: drops every episode without creating the table; returns how many went. */
export function clear(db: DatabaseSync): number {
	if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'pressure_episodes'").get()) return 0;
	return Number(db.prepare("DELETE FROM pressure_episodes").run().changes);
}
