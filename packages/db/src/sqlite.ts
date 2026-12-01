import { createRequire } from "node:module";
import { isMainThread } from "node:worker_threads";
import type * as Sqlite from "node:sqlite";
import { num, type Row } from "./rows.ts";
import { keptStatement } from "./statements.ts";

/** node:sqlite prints an ExperimentalWarning on some Node versions; that would land in the terminal UI. */
export function loadSqlite(): typeof Sqlite {
	const emit = process.emitWarning;
	process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
		const text = typeof warning === "string" ? warning : warning.message;
		if (/sqlite/i.test(text)) return;
		return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
	};
	try {
		return createRequire(import.meta.url)("node:sqlite") as typeof Sqlite;
	} finally {
		process.emitWarning = emit;
	}
}

/**
 * Opens another program's SQLite database read-only (`team/peer-leases.ts` reads the agents-communication package's
 * leases). Never an agent database: those open through `openDatabase`/`sharedDatabase`.
 */
export function openReadOnlyDb(file: string): Sqlite.DatabaseSync {
	const { DatabaseSync: Database } = loadSqlite();
	return new Database(file, { readOnly: true });
}

/** SQLite's "database is locked" (`SQLITE_BUSY`, extended codes included); false for anything else, null included. */
export const isBusy = (error: unknown): boolean =>
	(Number((error as { errcode?: unknown } | null | undefined)?.errcode) & 0xff) === 5;

const nap = new Int32Array(new SharedArrayBuffer(4));
/** How long a contended `BEGIN IMMEDIATE` sleeps between tries: shorter than a peer's short write transaction. */
export const RETRY_MS = 1;

/**
 * The longest a synchronous `BEGIN IMMEDIATE` blocks the main thread, which also draws the screen. A lock held longer
 * raises the busy error at once; waiting longer is `transactionWhenReady`'s job (it sleeps on a timer). Workers and child
 * processes keep the connection's whole `busy_timeout`.
 */
export const MAIN_THREAD_WAIT_MS = 250;

/**
 * How long an asynchronous waiter (`transactionWhenReady`, the team store's `patiently`) keeps retrying a peer's write
 * lock, sleeping on a timer between tries. Independent of the connection's own `busy_timeout`, which is short on the
 * main thread.
 */
export const PATIENT_BUSY_MS = 5000;

/**
 * The `busy_timeout` a connection on this thread may use for `ms`: on the main thread, which also draws the screen, at
 * most `MAIN_THREAD_WAIT_MS`, so no synchronous statement freezes input while another process writes. Workers and child
 * processes' worker threads keep `ms`; a longer wait on the main thread goes through `transactionWhenReady`.
 */
export const threadBusyMs = (ms: number): number => (isMainThread ? Math.min(ms, MAIN_THREAD_WAIT_MS) : ms);

const knownBusy = new WeakMap<Sqlite.DatabaseSync, number>();

/** Drops the cached `busy_timeout` of `db` after raw SQL touches it directly. */
export function forgetBusyTimeout(db: Sqlite.DatabaseSync): void {
	knownBusy.delete(db);
}

/** Sets `db`'s `busy_timeout`, skipping the PRAGMA when `db` already holds that value. */
export function setBusyTimeout(db: Sqlite.DatabaseSync, ms: number): void {
	const target = Math.max(0, Math.floor(ms));
	if (knownBusy.get(db) === target) return;
	db.exec(`PRAGMA busy_timeout=${target}`);
	knownBusy.set(db, target);
}

/** This connection's `busy_timeout`: how long a statement may wait for another connection's lock. */
export function busyTimeout(db: Sqlite.DatabaseSync): number {
	const cached = knownBusy.get(db);
	if (cached !== undefined) return cached;
	const current = num((keptStatement(db, "PRAGMA busy_timeout").get() as Row | undefined)?.timeout);
	knownBusy.set(db, current);
	return current;
}

/**
 * `BEGIN IMMEDIATE` within the connection's own `busy_timeout`, retried every millisecond instead of through SQLite's
 * busy handler. That handler sleeps 1, 2, 5, 10 … 100 ms between tries, so a thread that meets a peer's short
 * transactions sleeps past the gaps between them. The budget is the connection's `busy_timeout` at the call (0 tries
 * once), at most `MAIN_THREAD_WAIT_MS` on the main thread; when it runs out the last SQLITE_BUSY error is thrown, as SQLite's handler would. Only the BEGIN waits this way:
 * the statements inside the transaction keep the connection's timeout, which is restored before this returns.
 */
export function beginImmediate(db: Sqlite.DatabaseSync): void {
	const configured = busyTimeout(db);
	const budget = isMainThread ? Math.min(configured, MAIN_THREAD_WAIT_MS) : configured;
	if (budget <= 0) {
		db.exec("BEGIN IMMEDIATE");
		return;
	}
	const deadline = performance.now() + budget;
	setBusyTimeout(db, 0);
	let began = false;
	let failure: unknown;
	while (!began && failure === undefined) {
		try {
			db.exec("BEGIN IMMEDIATE");
			began = true;
		} catch (error) {
			const left = deadline - performance.now();
			if (!isBusy(error) || left <= 0) failure = error ?? new Error("BEGIN IMMEDIATE failed");
			else Atomics.wait(nap, 0, 0, Math.min(RETRY_MS, left));
		}
	}
	try {
		setBusyTimeout(db, configured);
	} catch (error) {
		// The caller only rolls back a transaction it knows it holds.
		if (began) db.exec("ROLLBACK");
		throw error;
	}
	if (!began) throw failure;
}

/** Runs `work` with a bounded wait. Its callback may restore the original wait early; it is also restored on exit. */
export function withBusyTimeout<T>(db: Sqlite.DatabaseSync, ms: number, work: (restore: () => void) => T): T {
	const previous = busyTimeout(db);
	const target = Math.max(0, Math.floor(ms));
	if (target === previous) return work(() => {});
	let restored = false;
	const restore = () => {
		if (restored) return;
		restored = true;
		setBusyTimeout(db, previous);
	};
	setBusyTimeout(db, target);
	try {
		return work(restore);
	} finally {
		restore();
	}
}

/**
 * `write` without waiting for another connection's lock, for a write nothing depends on (a periodic sample, a history
 * count): it is not worth holding the thread that also draws the screen, so a locked database raises the busy error at
 * once (`isBusy`) and the caller skips the write.
 */
export function withoutWaiting<T>(db: Sqlite.DatabaseSync, write: () => T): T {
	return withBusyTimeout(db, 0, write);
}
