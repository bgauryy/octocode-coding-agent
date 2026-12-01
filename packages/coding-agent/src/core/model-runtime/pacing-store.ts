/**
 * Where a request pacer keeps its state per key (`request-pacer.ts`): the generic-cell-rate arrival time, a
 * server-imposed block and the adaptive scale. The agent database's store is shared by every Octocode process on the
 * machine, so a main session and its subagents pace one budget together; the in-memory store serves one process, the
 * tests, and the fallback when the database is unavailable.
 */

import {
	type AgentDb,
	type Db,
	type PacingClaimInput,
	type PacingClaimResult,
	type PacingHints,
	type PacingState,
	providerPacing,
	providerThroughput,
	type ThroughputState,
} from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";

/** Pruning runs at most once per minute per store or database handle. */
const PRUNE_INTERVAL_MS = 60_000;
const MEMORY_KEEP_MS = 60 * 60_000;
const lastDbPruneAt = new WeakMap<object, number>();

function maybePrunePacingDb(db: Db, now: number): void {
	const previous = lastDbPruneAt.get(db) ?? Number.NEGATIVE_INFINITY;
	if (now - previous < PRUNE_INTERVAL_MS) return;
	lastDbPruneAt.set(db, now);
	(providerPacing as { prune?: (db: Db, now: number) => void }).prune?.(db, now);
}

export interface PacingStore {
	/** Takes one send of the key's budget, or says when to ask again. */
	claim(input: PacingClaimInput): PacingClaimResult;
	/** Gives back a claim whose send never went out; `claimTat` is what the claim returned. A superseded claim stays spent. */
	release(key: string, intervalMs: number, now: number, claimTat: number): void;
	/** Holds every claim on the key until `until` (ms since the epoch). */
	block(key: string, until: number, now: number): void;
	/** What responses taught about the key: its reported limit and the spacing in force until a reset. */
	hints(key: string, now: number): PacingHints;
	/** Records what a response taught; what it did not carry stays as it was. */
	learn(key: string, hint: { limit?: number; spreadMs?: number; spreadUntil?: number }, now: number): void;
	state(key: string): ThroughputState;
	throttle(key: string, now: number): ThroughputState;
	succeed(key: string, now: number): ThroughputState;
}

/** A store in this process's memory. `keys` lists the keys it holds, for diagnostics. */
export function memoryPacingStore(): PacingStore & { keys(): string[] } {
	const pacing = new Map<string, PacingState>();
	const scales = new Map<string, ThroughputState>();
	const learned = new Map<string, { limit?: number; spreadMs: number; spreadUntil: number }>();
	const full: ThroughputState = { scale: 1, successes: 0 };
	let lastPrunedAt = Number.NEGATIVE_INFINITY;
	const maybePrune = (now: number) => {
		if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
		lastPrunedAt = now;
		for (const [k, state] of pacing) {
			if (state.tat < now - MEMORY_KEEP_MS && state.blockedUntil < now - MEMORY_KEEP_MS) pacing.delete(k);
		}
		for (const [k, hint] of learned) {
			if (hint.limit === undefined && hint.spreadUntil <= now - MEMORY_KEEP_MS) learned.delete(k);
		}
	};
	return {
		claim(input) {
			maybePrune(input.now);
			const { key, ...rest } = input;
			const { result, next } = providerPacing.decide(pacing.get(key) ?? { tat: 0, blockedUntil: 0 }, rest);
			if (result.admitted) pacing.set(key, next);
			return result;
		},
		release(key, intervalMs, now, claimTat) {
			const state = pacing.get(key);
			if (state?.tat === claimTat) pacing.set(key, { ...state, tat: Math.max(now, state.tat - intervalMs) });
		},
		block(key, until) {
			const state = pacing.get(key) ?? { tat: 0, blockedUntil: 0 };
			if (until > state.blockedUntil) pacing.set(key, { ...state, blockedUntil: until });
		},
		hints(key, now) {
			const hint = learned.get(key);
			if (!hint) return { spreadMs: 0 };
			return {
				...(hint.limit === undefined ? {} : { learnedRpm: hint.limit }),
				spreadMs: hint.spreadUntil > now ? hint.spreadMs : 0,
			};
		},
		learn(key, hint) {
			const before = learned.get(key) ?? { spreadMs: 0, spreadUntil: 0 };
			learned.set(key, {
				limit: hint.limit ?? before.limit,
				spreadMs: hint.spreadMs ?? before.spreadMs,
				spreadUntil: hint.spreadUntil ?? before.spreadUntil,
			});
		},
		state: (key) => scales.get(key) ?? full,
		throttle(key) {
			const next = providerThroughput.throttled(scales.get(key) ?? full);
			scales.set(key, next);
			return next;
		},
		succeed(key) {
			const next = providerThroughput.succeeded(scales.get(key) ?? full);
			scales.set(key, next);
			return next;
		},
		keys: () => [...new Set([...pacing.keys(), ...scales.keys(), ...learned.keys()])],
	};
}

/** The adaptive scale shares the throughput store's table under its own key prefix. */
const scaleKey = (key: string) => `pace:${key}`;

/** The agent database's store, opened on first use and reopened if its connection closed. */
export function agentDbPacingStore(
	env: NodeJS.ProcessEnv = process.env,
	open: (env: NodeJS.ProcessEnv) => AgentDb = sharedAgentDb,
): PacingStore {
	let agent: AgentDb | undefined;
	const db = () => {
		if (!agent?.db.isOpen) agent = open(env);
		return agent.db;
	};
	return {
		claim: (input) => {
			const conn = db();
			maybePrunePacingDb(conn, input.now);
			return providerPacing.claim(conn, input);
		},
		release: (key, intervalMs, now, claimTat) => providerPacing.release(db(), key, intervalMs, now, claimTat),
		block: (key, until, now) => providerPacing.block(db(), key, until, now),
		hints: (key, now) => providerPacing.hints(db(), key, now),
		learn: (key, hint, now) => {
			const conn = db();
			if (
				hint.spreadMs === undefined &&
				hint.spreadUntil === undefined &&
				hint.limit !== undefined &&
				providerPacing.hints(conn, key, now).learnedRpm === hint.limit
			)
				return;
			maybePrunePacingDb(conn, now);
			providerPacing.learn(conn, key, hint, now);
		},
		state: (key) => providerThroughput.state(db(), scaleKey(key)),
		throttle: (key, now) => providerThroughput.recordThrottle(db(), scaleKey(key), now),
		succeed: (key, now) => {
			const conn = db();
			const k = scaleKey(key);
			const current = providerThroughput.state(conn, k);
			if (current.scale >= 1 && current.successes === 0) return current;
			return providerThroughput.recordSuccess(conn, k, now);
		},
	};
}
