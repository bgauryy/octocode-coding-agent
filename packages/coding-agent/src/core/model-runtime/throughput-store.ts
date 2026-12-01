/**
 * Shared SQLite and in-memory fallback stores for provider token/RPM throughput reservations (`throughput-request.ts`).
 */

import {
	type AgentDb,
	type Db,
	providerThroughput as providerThroughputQueries,
	type ThroughputReserveInput,
	type ThroughputReserveResult,
	type ThroughputState,
} from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../storage/database.ts";
import { THROUGHPUT_WINDOW_MS } from "./throughput-policy.ts";

/** Pruning runs at most once per minute per store or database handle. */
const PRUNE_INTERVAL_MS = 60_000;
const KEEP_MS = 2 * THROUGHPUT_WINDOW_MS;
const PENDING_KEEP_MS = 15 * THROUGHPUT_WINDOW_MS;
const lastDbPruneAt = new WeakMap<object, number>();

function maybePruneThroughputDb(db: Db, now: number): void {
	const previous = lastDbPruneAt.get(db) ?? Number.NEGATIVE_INFINITY;
	if (now - previous < PRUNE_INTERVAL_MS) return;
	lastDbPruneAt.set(db, now);
	(providerThroughputQueries as { prune?: (db: Db, now: number) => void }).prune?.(db, now);
}

export interface ThroughputStore {
	reserve(input: ThroughputReserveInput): ThroughputReserveResult;
	reconcile(input: { key: string; windowStart: number; reservationId: string; actualTokens: number }): boolean;
	release(input: { key: string; windowStart: number; reservationId: string }): boolean;
	recordThrottle(key: string, now: number): ThroughputState;
	recordFailure(key: string, now: number): ThroughputState;
	recordSuccess(key: string, now: number): ThroughputState;
	state(key: string): ThroughputState;
}

interface MemoryReservation {
	key: string;
	windowStart: number;
	reservationId: string;
	estimatedTokens: number;
	actualTokens?: number;
	createdAt: number;
}

/** Process-local fallback store used when SQLite is locked (`SQLITE_BUSY`) or unavailable. */
export function memoryThroughputStore(): ThroughputStore {
	const rows = new Map<string, MemoryReservation>();
	const scales = new Map<string, ThroughputState>();
	const full: ThroughputState = { scale: 1, successes: 0 };
	let lastPrunedAt = Number.NEGATIVE_INFINITY;
	const rowId = (key: string, windowStart: number, reservationId: string) => `${key}/${windowStart}/${reservationId}`;
	const maybePrune = (now: number) => {
		if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
		lastPrunedAt = now;
		for (const [id, row] of rows) {
			if (row.windowStart < now - PENDING_KEEP_MS || (row.actualTokens !== undefined && row.windowStart < now - KEEP_MS))
				rows.delete(id);
		}
	};
	return {
		reserve(input) {
			maybePrune(input.now);
			const factor = (scales.get(input.key) ?? full).scale * (input.utilization ?? 1);
			const effectiveTokenLimit = Math.max(1, Math.floor(input.tokenLimit * factor));
			const effectiveRequestLimit =
				input.requestLimit === undefined ? undefined : Math.max(1, Math.floor(input.requestLimit * factor));
			let tokens = 0;
			let requests = 0;
			let oldest = Number.POSITIVE_INFINITY;
			for (const row of rows.values()) {
				if (
					row.key === input.key &&
					row.windowStart >= input.windowStart - THROUGHPUT_WINDOW_MS &&
					row.windowStart <= input.windowStart &&
					row.createdAt > input.now - THROUGHPUT_WINDOW_MS
				) {
					tokens += row.actualTokens ?? row.estimatedTokens;
					requests++;
					if (row.createdAt < oldest) oldest = row.createdAt;
				}
			}
			const usage = { tokens, requests };
			const id = rowId(input.key, input.windowStart, input.reservationId);
			const held = rows.has(id);
			const fits =
				(effectiveRequestLimit === undefined || usage.requests + 1 <= effectiveRequestLimit) &&
				usage.tokens + input.estimatedTokens <= effectiveTokenLimit;
			if (!held && !fits && usage.requests > 0) {
				return {
					admitted: false,
					effectiveTokenLimit,
					effectiveRequestLimit,
					usage,
					retryAt: (Number.isFinite(oldest) ? oldest : input.now) + THROUGHPUT_WINDOW_MS,
				};
			}
			if (held) return { admitted: true, effectiveTokenLimit, effectiveRequestLimit, usage };
			rows.set(id, {
				key: input.key,
				windowStart: input.windowStart,
				reservationId: input.reservationId,
				estimatedTokens: input.estimatedTokens,
				createdAt: input.now,
			});
			return {
				admitted: true,
				effectiveTokenLimit,
				effectiveRequestLimit,
				usage: { tokens: usage.tokens + input.estimatedTokens, requests: usage.requests + 1 },
			};
		},
		reconcile(input) {
			const row = rows.get(rowId(input.key, input.windowStart, input.reservationId));
			if (!row) return false;
			row.actualTokens = input.actualTokens;
			return true;
		},
		release(input) {
			return rows.delete(rowId(input.key, input.windowStart, input.reservationId));
		},
		recordThrottle(key) {
			const next = providerThroughputQueries.throttled(scales.get(key) ?? full);
			scales.set(key, next);
			return next;
		},
		recordFailure(key) {
			const next = { scale: (scales.get(key) ?? full).scale, successes: 0 };
			scales.set(key, next);
			return next;
		},
		recordSuccess(key) {
			const next = providerThroughputQueries.succeeded(scales.get(key) ?? full);
			scales.set(key, next);
			return next;
		},
		state: (key) => scales.get(key) ?? full,
	};
}

/** Synchronous shared reservations: unlike derived cool-down writes, admission cannot use the asynchronous DB writer. */
export function agentDbThroughputStore(
	env: NodeJS.ProcessEnv = process.env,
	open: (env: NodeJS.ProcessEnv) => AgentDb = sharedAgentDb,
): ThroughputStore {
	let agent: AgentDb | undefined;
	const db = () => {
		if (!agent?.db.isOpen) agent = open(env);
		return agent.db;
	};
	return {
		reserve: (input) => {
			const conn = db();
			maybePruneThroughputDb(conn, input.now);
			return providerThroughputQueries.reserve(conn, input);
		},
		reconcile: (input) => providerThroughputQueries.reconcile(db(), input),
		release: (input) => providerThroughputQueries.release(db(), input),
		recordThrottle: (key, now) => providerThroughputQueries.recordThrottle(db(), key, now),
		recordFailure: (key, now) => {
			const conn = db();
			const current = providerThroughputQueries.state(conn, key);
			if (current.scale >= 1 && current.successes === 0) return current;
			return providerThroughputQueries.recordFailure(conn, key, now);
		},
		recordSuccess: (key, now) => {
			const conn = db();
			const current = providerThroughputQueries.state(conn, key);
			if (current.scale >= 1 && current.successes === 0) return current;
			return providerThroughputQueries.recordSuccess(conn, key, now);
		},
		state: (key) => providerThroughputQueries.state(db(), key),
	};
}
