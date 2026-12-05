import { renderPrompt } from "../../core/prompt-template.ts";
import { repoKey } from "../../utils/git-repository.ts";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as Sqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { allRows, openReadOnlyDb } from "../../../../db/src/api.ts";
import { keysOverlap, type LeaseKind } from "./lease-key.ts";
import { absoluteKey, type PeerBindSession, type PeerLease, type PeerLeaseOptions } from "./peer-lease-types.ts";
import { PeerRegistry } from "./peer-registry.ts";

export type { PeerBindSession, PeerLease, PeerLeaseOptions } from "./peer-lease-types.ts";

/**
 * Reads path leases from `octocode-agents-communication` SQLite databases (default + `peer-registry.ts`) and optionally
 * performs bounded `vendorSession` auto-bind/renewal into existing schema-verified databases with read-only fallback.
 */
export const PEER_APPLICATION_ID = 1329678147;
/** The `user_version` the package creates, and the package release that creates it (a contract test follows both). */
export const PEER_SCHEMA_VERSION = 1;
export const PEER_PACKAGE_VERSION = "0.1.0";
/** Older databases with the same application_id and the same lease and session columns. */
const PEER_LEGACY_SCHEMA_VERSIONS = [7, 8, 9];
export const PEER_SCHEMA_VERSIONS: readonly number[] = [PEER_SCHEMA_VERSION, ...PEER_LEGACY_SCHEMA_VERSIONS];
export const PEER_AUTOBIND_ENV = "OCTOCODE_PEER_AUTOBIND";
const PEER_SESSION_TTL_MS = 300_000;
const PEER_BIND_RENEW_MS = 60_000;
const BUSY_MS = 200;
const RETRY_MS = 30_000;

function loadSqlite(): typeof Sqlite {
	const emit = process.emitWarning;
	process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
		if (/sqlite/i.test(typeof warning === "string" ? warning : warning.message)) return;
		return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
	};
	try {
		return createRequire(import.meta.url)("node:sqlite") as typeof Sqlite;
	} finally {
		process.emitWarning = emit;
	}
}

function closeDb(db: DatabaseSync | undefined): void {
	try {
		db?.close();
	} catch {
		/* already closed */
	}
}

/** Opens an existing, schema-verified `communication.sqlite` read-write with `BUSY_MS` timeout; never creates the file. */
function openWritablePeerDb(file: string): DatabaseSync | undefined {
	if (!fs.existsSync(file)) return undefined;
	let db: DatabaseSync | undefined;
	try {
		const { DatabaseSync: Database } = loadSqlite();
		db = new Database(file);
		db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
		const id = (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id;
		const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
		if (id !== PEER_APPLICATION_ID || !PEER_SCHEMA_VERSIONS.includes(version)) {
			closeDb(db);
			return undefined;
		}
		return db;
	} catch {
		closeDb(db);
		return undefined;
	}
}

interface Row {
	id: number;
	path: string;
	kind: LeaseKind;
	pathKey: string;
	reasoning: string;
	acquiredAt: number;
	expiresAt: number;
	owner: string;
	name: string;
	vendor: string;
	vendorSession: string | null;
}

/** One package database, opened read-only on first use; a failure skips it for a while and warns once. */
class PeerDatabase {
	private db: DatabaseSync | undefined;
	/** No attempt to open or read the database before this time. */
	private retryAt = 0;
	private warned = false;
	private boundSession: string | undefined;
	private boundAt = 0;

	readonly file: string;
	private readonly warn: ((text: string) => boolean) | undefined;
	constructor(file: string, warn: ((text: string) => boolean) | undefined) {
		this.file = file;
		this.warn = warn;
	}

	/** Every active lease of a live session, or undefined while the database is missing, not ready or unreadable. */
	active(now: number): Row[] | undefined {
		const db = this.open(now);
		if (!db) return undefined;
		try {
			// Every active lease, not a query per file: the set is small, and one rule (`keysOverlap`) decides, as in the package.
			return allRows<Row>(
				db.prepare(
					`SELECT l.id, l.path, l.kind, l.pathKey, l.reasoning, l.acquiredAt, l.expiresAt, s.id AS owner, s.name, s.vendor, s.vendorSession
           FROM leases l JOIN sessions s ON s.id = l.owner WHERE l.expiresAt > ?1 AND s.expiresAt > ?1 ORDER BY l.id`,
				),
				now,
			);
		} catch (error) {
			this.fail(now, `could not be read (${errorMessage(error)})`);
			return undefined;
		}
	}

	/** Whether a live package session is bound to the Octocode session `self`; undefined while the database is missing or unreadable (nothing to be bound to). */
	bound(self: string, now: number): boolean | undefined {
		const db = this.open(now);
		if (!db) return undefined;
		try {
			return (
				db.prepare("SELECT 1 FROM sessions WHERE vendorSession = ?1 AND expiresAt > ?2 LIMIT 1").get(self, now) !==
				undefined
			);
		} catch (error) {
			this.fail(now, `could not be read (${errorMessage(error)})`);
			return undefined;
		}
	}

	/** Upserts or renews this Octocode session's `vendorSession` row in an existing valid database; never throws or creates the file. */
	bind(session: PeerBindSession, now: number, force = true): boolean {
		const vendorSession = session.vendorSession.trim().slice(0, 256);
		if (!vendorSession || now < this.retryAt) return false;
		if (!force && this.boundSession === vendorSession && now - this.boundAt < PEER_BIND_RENEW_MS) return true;
		if (!fs.existsSync(this.file)) return false;
		const db = openWritablePeerDb(this.file);
		if (!db) return false;
		let inTx = false;
		try {
			db.exec("BEGIN IMMEDIATE");
			inTx = true;
			const { root: workspace, key: scope } = repoKey(session.cwd);
			db.prepare("INSERT OR IGNORE INTO workspaces (workspace, coordinationScope) VALUES (?1, ?2)").run(
				workspace,
				scope,
			);
			const id = `octocode:${vendorSession}`.slice(0, 256);
			const name = (session.name.trim() || "octocode").slice(0, 256);
			const expiresAt = now + PEER_SESSION_TTL_MS;
			// Renew by UPDATE: the package's `sessions_no_replace` trigger rejects an INSERT of an existing id, upsert included.
			const renewed = db
				.prepare("UPDATE sessions SET name = ?2, vendorSession = ?3, expiresAt = ?4 WHERE id = ?1")
				.run(id, name, vendorSession, expiresAt);
			if (Number(renewed.changes) === 0) {
				const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
				const hasStatus = cols.some((col) => col.name === "status");
				const sql = hasStatus
					? `INSERT INTO sessions (id, workspace, name, vendor, vendorSession, expiresAt, status)
           VALUES (?1, ?2, ?3, 'pi', ?4, ?5, 'available')`
					: `INSERT INTO sessions (id, workspace, name, vendor, vendorSession, expiresAt)
           VALUES (?1, ?2, ?3, 'pi', ?4, ?5)`;
				db.prepare(sql).run(id, workspace, name, vendorSession, expiresAt);
			}
			db.exec("COMMIT");
			inTx = false;
			this.boundSession = vendorSession;
			this.boundAt = now;
			return true;
		} catch {
			if (inTx) {
				try {
					db.exec("ROLLBACK");
				} catch {
					/* already rolled back */
				}
			}
			return false;
		} finally {
			closeDb(db);
		}
	}

	/** Marks this Octocode session's auto-bound row expired on leave/stop without risking foreign-key violations. */
	unbind(vendorSession: string): boolean {
		const trimmed = vendorSession.trim().slice(0, 256);
		if (trimmed && this.boundSession === trimmed) {
			this.boundSession = undefined;
			this.boundAt = 0;
		}
		if (!trimmed || !fs.existsSync(this.file)) return false;
		const db = openWritablePeerDb(this.file);
		if (!db) return false;
		try {
			db.prepare("UPDATE sessions SET expiresAt = 0 WHERE id = ?1 AND vendorSession = ?2").run(
				`octocode:${trimmed}`.slice(0, 256),
				trimmed,
			);
			return true;
		} catch {
			return false;
		} finally {
			closeDb(db);
		}
	}

	close(): void {
		this.drop();
		this.retryAt = 0;
		this.boundSession = undefined;
		this.boundAt = 0;
	}

	/** The read-only connection, opened on first use once the file exists and has the schema this reads. */
	private open(now: number): DatabaseSync | undefined {
		if (this.db) return this.db;
		if (now < this.retryAt || !fs.existsSync(this.file)) return undefined;
		let db: DatabaseSync | undefined;
		try {
			db = openReadOnlyDb(this.file);
			db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
			const id = (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id;
			const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
			// A database the package has not initialized yet holds no leases.
			if (id === 0 && version === 0) {
				db.close();
				this.retryAt = now + RETRY_MS;
				return undefined;
			}
			if (id !== PEER_APPLICATION_ID || !PEER_SCHEMA_VERSIONS.includes(version)) {
				db.close();
				this.fail(
					now,
					`has application_id ${id} and schema version ${version}; this reads versions ${PEER_SCHEMA_VERSIONS.join(", ")} (octocode-agents-communication ${PEER_PACKAGE_VERSION} creates version ${PEER_SCHEMA_VERSION})`,
				);
				return undefined;
			}
			this.db = db;
			return this.db;
		} catch (error) {
			closeDb(db);
			this.fail(now, `could not be opened (${errorMessage(error)})`);
			return undefined;
		}
	}

	private drop(): void {
		closeDb(this.db);
		this.db = undefined;
	}

	/** Skips the database for a while, and says so once: until then its leases are not checked. */
	private fail(now: number, why: string): void {
		this.drop();
		this.retryAt = now + RETRY_MS;
		if (this.warned) return;
		this.warned = this.warn?.(renderPrompt("notices/mail/peer-db-unavailable.md", { file: this.file, why })) ?? true;
	}
}

export class PeerLeases {
	private readonly main: PeerDatabase;
	/** The databases the registry lists, by file; each is closed when its entry goes. */
	private registered = new Map<string, PeerDatabase>();
	private readonly registry: PeerRegistry | undefined;

	private readonly file: string;
	private readonly options: PeerLeaseOptions;
	constructor(file: string, options: PeerLeaseOptions = {}) {
		this.file = file;
		this.options = options;

		this.main = new PeerDatabase(file, options.warn);
		this.registry = options.registry ? new PeerRegistry(options.registry) : undefined;
	}

	private boundSession: string | undefined;

	/** Registers or renews this Octocode session in each existing valid `communication.sqlite`; never creates the file. */
	bindSession(session: PeerBindSession, now?: number, env?: NodeJS.ProcessEnv, force = true): boolean {
		if (!this.autoBindEnabled(env)) return false;
		const ts = now ?? (this.options.now ?? Date.now)();
		let bound = false;
		for (const database of this.databases(ts)) if (database.bind(session, ts, force)) bound = true;
		if (bound) this.boundSession = session.vendorSession;
		return bound;
	}

	/** Expires this Octocode session's auto-bound row across existing peer databases when the session leaves or stops. */
	unbindSession(vendorSession = this.boundSession, now?: number): boolean {
		if (!vendorSession) return false;
		if (vendorSession === this.boundSession) this.boundSession = undefined;
		const ts = now ?? (this.options.now ?? Date.now)();
		let unbound = false;
		for (const database of this.databases(ts)) if (database.unbind(vendorSession)) unbound = true;
		return unbound;
	}

	private autoBindEnabled(env?: NodeJS.ProcessEnv): boolean {
		const injected = env?.[PEER_AUTOBIND_ENV];
		if (injected === "0" || injected === "false") return false;
		if (injected === "1" || injected === "true") return true;
		const configured = typeof this.options.autoBind === "function" ? this.options.autoBind() : this.options.autoBind;
		if (configured !== undefined) return configured;
		const envValue = process.env[PEER_AUTOBIND_ENV];
		return envValue !== "0" && envValue !== "false";
	}

	/**
	 * Whether the shared message store exists (the default database or a registered one) yet no live session of it is
	 * bound to `self`, this Octocode session. A host with no such store has nothing to bind to, so it is not unbound.
	 */
	unbound(self: string): boolean {
		const now = (this.options.now ?? Date.now)();
		const states = this.databases(now).map((database) => database.bound(self, now));
		return states.some((state) => state === false) && !states.includes(true);
	}

	/** The first live lease of another package session that overlaps `file`, or a tree there (one spelling of the path is as good as another), or undefined. */
	conflict(file: string, kind: LeaseKind = "file"): PeerLease | undefined {
		let key: string | undefined;
		return this.first((row) => keysOverlap(row.pathKey, row.kind, (key ??= absoluteKey(file)), kind));
	}

	/** The first live lease of another package session, whatever it covers, or undefined. */
	any(): PeerLease | undefined {
		return this.first(() => true);
	}

	private first(covers: (row: Row) => boolean): PeerLease | undefined {
		const now = (this.options.now ?? Date.now)();
		let self: string | undefined;
		for (const database of this.databases(now)) {
			const rows = database.active(now);
			if (!rows) continue;
			self ??= this.options.self?.();
			const hit = rows.find((row) => !(self !== undefined && row.vendorSession === self) && covers(row));
			if (hit)
				return {
					id: hit.id,
					path: hit.path,
					kind: hit.kind,
					reason: hit.reasoning,
					acquiredAt: hit.acquiredAt,
					expiresAt: hit.expiresAt,
					owner: hit.owner,
					name: hit.name,
					vendor: hit.vendor,
				};
		}
		return undefined;
	}

	close(): void {
		this.main.close();
		for (const database of this.registered.values()) database.close();
		this.registered.clear();
	}

	/** The default database, then the registered ones (the folder is listed on every call: a peer that just started is seen at once). */
	private databases(now: number): PeerDatabase[] {
		if (this.registry) {
			const files = new Set(
				this.registry.databases(now).filter((file) => path.resolve(file) !== path.resolve(this.file)),
			);
			for (const [file, database] of this.registered) {
				if (!files.has(file)) {
					database.close();
					this.registered.delete(file);
				}
			}
			for (const file of files)
				if (!this.registered.has(file)) this.registered.set(file, new PeerDatabase(file, this.options.warn));
		}
		return [this.main, ...this.registered.values()];
	}
}
