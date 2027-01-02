import type { DatabaseSync } from "node:sqlite";
import { keptStatement } from "../statements.ts";
import { inTransaction } from "./transaction.ts";

/** Rows idle this long are deleted by the next write, in batches. */
const KEEP_MS = 60 * 60_000;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH = 50;
const lastPruned = new WeakMap<DatabaseSync, number>();

export interface PacingClaimInput {
	key: string;
	now: number;
	/** Spacing of the sustained rate, ms. */
	intervalMs: number;
	/** Claims that pass at once after idle time, at least 1. */
	burst: number;
	/** A background claim never takes the last burst slot: with a burst of 1 it is always refused. */
	background?: boolean;
}

export type PacingClaimResult =
	/** `tat`: the key's arrival time this claim set, which {@link release} needs to undo exactly this claim. */
	| { admitted: true; tat: number }
	/** `retryAt`: ms since the epoch; `blocked`: a server-imposed block, not the pace, holds the claim. */
	| { admitted: false; retryAt: number; blocked: boolean };

interface Row {
	tat: number;
	blocked_until: number;
}

function int(name: string, value: number, min: number): number {
	if (!Number.isSafeInteger(value) || value < min)
		throw new RangeError(`${name} must be an integer of at least ${min}`);
	return value;
}

function read(db: DatabaseSync, key: string): Row {
	const row = keptStatement(db, "SELECT tat, blocked_until FROM provider_pacing WHERE key = ?").get(key) as
		| Row
		| undefined;
	return row ?? { tat: 0, blocked_until: 0 };
}

function write(db: DatabaseSync, key: string, row: Row, now: number): void {
	keptStatement(
		db,
		`INSERT INTO provider_pacing (key, tat, blocked_until, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET tat = excluded.tat, blocked_until = excluded.blocked_until, updated_at = excluded.updated_at`,
	).run(key, row.tat, row.blocked_until, now);
}

function prune(db: DatabaseSync, now: number): void {
	const previous = lastPruned.get(db);
	if (previous !== undefined && now >= previous && now - previous < PRUNE_INTERVAL_MS) return;
	lastPruned.set(db, now);
	keptStatement(
		db,
		`DELETE FROM provider_pacing_hints WHERE key IN (SELECT key FROM provider_pacing_hints WHERE updated_at < ? LIMIT ${PRUNE_BATCH})`,
	).run(now - KEEP_MS);
	keptStatement(
		db,
		`DELETE FROM provider_pacing WHERE key IN (SELECT key FROM provider_pacing WHERE updated_at < ? LIMIT ${PRUNE_BATCH})`,
	).run(now - KEEP_MS);
}

/** A key's pacing state: the theoretical arrival time and the end of a server-imposed block, ms since the epoch. */
export interface PacingState {
	tat: number;
	blockedUntil: number;
}

/**
 * The generic cell rate algorithm, pure: a claim is admitted while the key's theoretical arrival time is less than
 * `burst` intervals ahead of `now`. The state after an admitted claim is `next`; a refused claim changes nothing and
 * names when to ask again.
 */
export function decide(
	state: PacingState,
	input: Omit<PacingClaimInput, "key">,
): { result: PacingClaimResult; next: PacingState } {
	const { now, intervalMs, burst } = input;
	if (state.blockedUntil > now) {
		return { result: { admitted: false, retryAt: state.blockedUntil, blocked: true }, next: state };
	}
	const capacity = (input.background ? burst - 1 : burst) * intervalMs;
	const tat = Math.max(state.tat, now) + intervalMs;
	if (tat - now > capacity) {
		return { result: { admitted: false, retryAt: Math.max(now + 1, tat - capacity), blocked: false }, next: state };
	}
	return { result: { admitted: true, tat }, next: { ...state, tat } };
}

/** Takes one send of the key's budget, atomically across connections and processes (see {@link decide}). */
export function claim(db: DatabaseSync, input: PacingClaimInput): PacingClaimResult {
	if (input.key === "") throw new RangeError("key must be a non-empty string");
	const now = int("now", input.now, 0);
	const intervalMs = int("intervalMs", input.intervalMs, 1);
	const burst = int("burst", input.burst, 1);
	return inTransaction(db, () => {
		prune(db, now);
		const row = read(db, input.key);
		const { result, next } = decide(
			{ tat: row.tat, blockedUntil: row.blocked_until },
			{ now, intervalMs, burst, background: input.background },
		);
		if (result.admitted) write(db, input.key, { tat: next.tat, blocked_until: next.blockedUntil }, now);
		return result;
	});
}

/**
 * Gives back one claim whose send never went out: `claimTat` is the `tat` that claim returned. Only the latest claim can
 * be undone; once another claim followed, the slot stays spent, so a release never lets a send past the burst.
 */
export function release(db: DatabaseSync, key: string, intervalMs: number, now: number, claimTat: number): void {
	inTransaction(db, () => {
		const row = read(db, key);
		if (row.tat === claimTat) write(db, key, { ...row, tat: Math.max(now, row.tat - intervalMs) }, now);
	});
}

/** Holds every claim on the key until `until` (ms since the epoch); a shorter block than the one in force changes nothing. */
export function block(db: DatabaseSync, key: string, until: number, now: number): void {
	inTransaction(db, () => {
		const row = read(db, key);
		if (until > row.blocked_until) write(db, key, { ...row, blocked_until: until }, now);
	});
}

/** What a response taught about the key. */
export interface PacingHints {
	/** The requests-per-minute limit a response reported. */
	learnedRpm?: number;
	/** Spacing that spreads the remaining requests until the reset, ms; 0 once that reset has passed. */
	spreadMs: number;
}

/** The key's hints at `now`; an ended spread reads as 0. */
export function hints(db: DatabaseSync, key: string, now: number): PacingHints {
	const row = keptStatement(
		db,
		"SELECT learned_rpm, spread_ms, spread_until FROM provider_pacing_hints WHERE key = ?",
	).get(key) as { learned_rpm: number | null; spread_ms: number; spread_until: number } | undefined;
	if (!row) return { spreadMs: 0 };
	return {
		...(row.learned_rpm === null ? {} : { learnedRpm: row.learned_rpm }),
		spreadMs: row.spread_until > now ? row.spread_ms : 0,
	};
}

/** Records what a response taught: a new limit, a new spread, or both; what it did not carry stays as it was. */
export function learn(
	db: DatabaseSync,
	key: string,
	hint: { limit?: number; spreadMs?: number; spreadUntil?: number },
	now: number,
): void {
	inTransaction(db, () => {
		prune(db, now);
		const row = keptStatement(
			db,
			"SELECT learned_rpm, spread_ms, spread_until FROM provider_pacing_hints WHERE key = ?",
		).get(key) as { learned_rpm: number | null; spread_ms: number; spread_until: number } | undefined;
		const hasSpread = hint.spreadMs !== undefined && hint.spreadUntil !== undefined;
		keptStatement(
			db,
			`INSERT INTO provider_pacing_hints (key, learned_rpm, spread_ms, spread_until, updated_at) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET learned_rpm = excluded.learned_rpm, spread_ms = excluded.spread_ms,
				spread_until = excluded.spread_until, updated_at = excluded.updated_at`,
		).run(
			key,
			hint.limit ?? row?.learned_rpm ?? null,
			hasSpread ? (hint.spreadMs as number) : (row?.spread_ms ?? 0),
			hasSpread ? (hint.spreadUntil as number) : (row?.spread_until ?? 0),
			now,
		);
	});
}

/** All-data purge: drops every pacing row and hint of the tables that exist; returns how many rows went. */
export function clear(db: DatabaseSync): number {
	let removed = 0;
	for (const table of ["provider_pacing", "provider_pacing_hints"])
		if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name = ?").get(table))
			removed += Number(db.prepare(`DELETE FROM ${table}`).run().changes);
	return removed;
}
