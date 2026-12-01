import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSqlite } from "../../../db/src/sqlite.ts";
import { peerDbPath } from "../../src/octocode/shared/home.ts";
import { PEER_APPLICATION_ID, PEER_AUTOBIND_ENV, PeerLeases } from "../../src/octocode/team/peer-leases.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const PACKAGE = path.resolve(import.meta.dirname, "./fixtures/peer-communication");
const SCHEMA = fs.readFileSync(path.join(PACKAGE, "assets/schema.sql"), "utf8");
const NOW = 1_800_000_000_000;

function createPeerDb(file: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const { DatabaseSync } = loadSqlite();
	const db = new DatabaseSync(file);
	db.exec(SCHEMA);
	db.prepare("INSERT INTO workspaces VALUES(?, ?)").run("/w", "/w");
	db.prepare(
		"INSERT INTO sessions (id, workspace, name, vendor, vendorSession, expiresAt) VALUES (?, ?, ?, ?, ?, ?)",
	).run("s1", "/w", "cc", "claude", null, NOW + 300_000);
	db.close();
}

const opened: PeerLeases[] = [];
const makePeers = (file: string, options: ConstructorParameters<typeof PeerLeases>[1] = {}) => {
	const found = new PeerLeases(file, { now: () => NOW, ...options });
	opened.push(found);
	return found;
};

afterEach(() => {
	vi.unstubAllEnvs();
	for (const found of opened.splice(0)) found.close();
	fs.rmSync(path.dirname(peerDbPath()), { recursive: true, force: true });
});

describe("PeerLeases vendorSession auto-bind (F7a)", () => {
	it("binds and renews a vendorSession row in an existing communication.sqlite without violating immutability triggers", () => {
		const dir = fs.realpathSync(tmp());
		const file = path.join(dir, "communication.sqlite");
		createPeerDb(file);

		const peers = makePeers(file);
		expect(peers.unbound("octo-sess-1")).toBe(true);

		expect(peers.bindSession({ vendorSession: "octo-sess-1", name: "swift-fox", cwd: dir }, NOW)).toBe(true);
		expect(peers.unbound("octo-sess-1")).toBe(false);

		// Renewing updates expiresAt without tripping sessions_identity_immutable or workspaces_immutable triggers.
		expect(peers.bindSession({ vendorSession: "octo-sess-1", name: "swift-fox", cwd: dir }, NOW + 60_000)).toBe(true);

		const { DatabaseSync } = loadSqlite();
		const db = new DatabaseSync(file, { readOnly: true });
		const row = db
			.prepare("SELECT id, name, vendor, vendorSession, expiresAt FROM sessions WHERE vendorSession = ?")
			.get("octo-sess-1") as { id: string; name: string; vendor: string; vendorSession: string; expiresAt: number };
		db.close();
		expect(row.vendor).toBe("pi");
		expect(row.name).toBe("swift-fox");
		expect(row.expiresAt).toBeGreaterThan(NOW + 60_000);

		// Unbinding expires the session so it is no longer bound.
		expect(peers.unbindSession("octo-sess-1", NOW + 60_000)).toBe(true);
		expect(peers.unbound("octo-sess-1")).toBe(true);
	});

	it("does not create communication.sqlite when the file does not exist", () => {
		const dir = fs.realpathSync(tmp());
		const file = path.join(dir, "missing", "communication.sqlite");
		const peers = makePeers(file);
		expect(peers.bindSession({ vendorSession: "octo-sess-2", name: "calm-owl", cwd: dir }, NOW)).toBe(false);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("respects autoBind: false option and OCTOCODE_PEER_AUTOBIND=0 env override", () => {
		const dir = fs.realpathSync(tmp());
		const file = path.join(dir, "communication.sqlite");
		createPeerDb(file);

		const disabledOpt = makePeers(file, { autoBind: false });
		expect(disabledOpt.bindSession({ vendorSession: "octo-sess-3", name: "calm-owl", cwd: dir }, NOW)).toBe(false);
		expect(disabledOpt.unbound("octo-sess-3")).toBe(true);

		vi.stubEnv(PEER_AUTOBIND_ENV, "0");
		const disabledEnv = makePeers(file);
		expect(disabledEnv.bindSession({ vendorSession: "octo-sess-3", name: "calm-owl", cwd: dir }, NOW)).toBe(false);
		expect(disabledEnv.unbound("octo-sess-3")).toBe(true);
	});

	it("skips foreign application_id or unsupported schema version without writing or throwing", () => {
		const dir = fs.realpathSync(tmp());
		const foreign = path.join(dir, "foreign.sqlite");
		const { DatabaseSync } = loadSqlite();
		const db = new DatabaseSync(foreign);
		db.exec("PRAGMA application_id=999999; PRAGMA user_version=9; CREATE TABLE t (x INTEGER);");
		db.close();

		const peersForeign = makePeers(foreign);
		expect(peersForeign.bindSession({ vendorSession: "octo-sess-4", name: "calm-owl", cwd: dir }, NOW)).toBe(false);

		const future = path.join(dir, "future.sqlite");
		const db2 = new DatabaseSync(future);
		db2.exec(`PRAGMA application_id=${PEER_APPLICATION_ID}; PRAGMA user_version=99; CREATE TABLE t (x INTEGER);`);
		db2.close();

		const peersFuture = makePeers(future);
		expect(peersFuture.bindSession({ vendorSession: "octo-sess-4", name: "calm-owl", cwd: dir }, NOW)).toBe(false);
	});

	it("falls back gracefully when communication.sqlite is read-only without throwing", () => {
		const dir = fs.realpathSync(tmp());
		const file = path.join(dir, "communication.sqlite");
		createPeerDb(file);
		fs.chmodSync(file, 0o444);
		try {
			const peers = makePeers(file);
			expect(peers.bindSession({ vendorSession: "octo-sess-5", name: "calm-owl", cwd: dir }, NOW)).toBe(false);
			expect(peers.unbound("octo-sess-5")).toBe(true);
		} finally {
			fs.chmodSync(file, 0o644);
		}
	});
});

describe("Team startup auto-bind & unbound-session fallback (F7a)", () => {
	function startTeam(env: Record<string, string> = {}) {
		const cwd = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(cwd, ".git"));
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite"), ...env });
		registerCollab(fake.api, team);
		const ctx = fakeCtx({ cwd, hasUI: true });
		return { cwd, fake, team, ctx };
	}

	const unboundNotes = (fake: ReturnType<typeof fakeHost>) =>
		fake.sent.filter((entry) => String(entry.message.content).includes("not bound to the shared message store"));

	it("auto-binds on Team.start(), suppresses unbound-session.md, and unbinds on stop()", async () => {
		createPeerDb(peerDbPath());
		const { fake, team, ctx } = startTeam();
		await team.start(ctx);
		expect(unboundNotes(fake)).toHaveLength(0);

		const sessionId = ctx.sessionManager.getSessionId();
		const check = makePeers(peerDbPath(), { now: () => Date.now() });
		expect(check.unbound(sessionId)).toBe(false);

		await team.stop();
		expect(check.unbound(sessionId)).toBe(true);
	});

	it("falls back to emitting unbound-session.md once when auto-bind is disabled via env", async () => {
		createPeerDb(peerDbPath());
		const { fake, team, ctx } = startTeam({ [PEER_AUTOBIND_ENV]: "0" });
		await team.start(ctx);
		await team.start(ctx);
		expect(unboundNotes(fake)).toHaveLength(1);
		await team.stop();
	});

	it("respects team.autoBindPeerStore: false in settings", async () => {
		createPeerDb(peerDbPath());
		const cwd = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(cwd, ".git"));
		const fake = fakeHost({ team: { autoBindPeerStore: false } });
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite") });
		registerCollab(fake.api, team);
		const ctx = fakeCtx({ cwd, hasUI: true });
		await team.start(ctx);
		expect(unboundNotes(fake)).toHaveLength(1);
		const check = makePeers(peerDbPath(), { now: () => Date.now() });
		expect(check.unbound(ctx.sessionManager.getSessionId())).toBe(true);
		await team.stop();
	});
});
