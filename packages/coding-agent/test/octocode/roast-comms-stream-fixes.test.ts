import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import type { ApplicationConnection, ApplicationFrame, ApplicationPort } from "@octocodeai/octocode-contracts";
import { loadSqlite } from "../../../db/src/sqlite.ts";
import { workspaces } from "../../../db/src/api.ts";
import { peerDbPath, peerRegistryDir } from "../../src/octocode/shared/home.ts";
import { PEER_APPLICATION_ID, PEER_SCHEMA_VERSION, PeerLeases } from "../../src/octocode/team/peer-leases.ts";
import { PEER_REGISTRY_VERSION } from "../../src/octocode/team/peer-registry.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { sendMessage as sendTeamMessage } from "../../src/octocode/team/session/send.ts";
import { Tickets } from "../../src/octocode/events/tickets.ts";
import { makeSource } from "../../src/octocode/events/source.ts";
import { EventSubscribers } from "../../src/octocode/events/subscribers.ts";
import { SharedSessionStream } from "../../src/octocode/web-daemon/shared-stream.ts";
import { SendReceipts, type StoredReceipt } from "../../src/octocode/api/receipts.ts";
import { sendMessage as sendApiMessage } from "../../src/octocode/api/bridge/send.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const NOW = 1_800_000_000_000;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("PeerLeases v7 schema, worktree scope, and per-DB bind tracking", () => {
	it("binds into a v7 communication.sqlite without status column and records worktree coordinationScope", () => {
		const root = fs.realpathSync(tmp());
		const mainRepo = path.join(root, "main");
		const linkedWt = path.join(root, "linked");
		const commonGit = path.join(mainRepo, ".git");
		const linkedAdmin = path.join(commonGit, "worktrees", "linked");
		fs.mkdirSync(linkedAdmin, { recursive: true });
		fs.writeFileSync(path.join(commonGit, "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(path.join(linkedAdmin, "HEAD"), "ref: refs/heads/feat\n");
		fs.writeFileSync(path.join(linkedAdmin, "commondir"), "../..\n");
		fs.mkdirSync(linkedWt, { recursive: true });
		fs.writeFileSync(path.join(linkedWt, ".git"), `gitdir: ${linkedAdmin}\n`);

		const dbFile = path.join(root, "v7.sqlite");
		const { DatabaseSync } = loadSqlite();
		const db = new DatabaseSync(dbFile);
		db.exec(`
			PRAGMA application_id = ${PEER_APPLICATION_ID};
			PRAGMA user_version = ${PEER_SCHEMA_VERSION};
			CREATE TABLE workspaces (workspace TEXT PRIMARY KEY, coordinationScope TEXT NOT NULL);
			CREATE TABLE sessions (
				id TEXT PRIMARY KEY,
				workspace TEXT NOT NULL REFERENCES workspaces(workspace),
				name TEXT NOT NULL,
				vendor TEXT NOT NULL,
				vendorSession TEXT,
				expiresAt INTEGER NOT NULL
			);
			CREATE TABLE leases (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				path TEXT NOT NULL,
				kind TEXT NOT NULL,
				pathKey TEXT NOT NULL,
				reasoning TEXT NOT NULL,
				acquiredAt INTEGER NOT NULL,
				expiresAt INTEGER NOT NULL,
				owner TEXT NOT NULL REFERENCES sessions(id)
			);
		`);
		db.close();

		const regDir = path.join(root, "reg");
		fs.mkdirSync(regDir, { recursive: true });
		const secondDbFile = path.join(root, "v7-second.sqlite");
		fs.copyFileSync(dbFile, secondDbFile);

		let clock = NOW;
		const peers = new PeerLeases(dbFile, { registry: regDir, now: () => clock });
		try {
			expect(peers.bindSession({ vendorSession: "sess-1", name: "octo", cwd: linkedWt }, clock, {}, true)).toBe(true);
			// Register a second DB within the 60s renewal window; non-forced sync must still bind the new DB immediately.
			clock += 5_000;
			fs.writeFileSync(
				path.join(regDir, "99999.json"),
				JSON.stringify({
					version: PEER_REGISTRY_VERSION,
					database: secondDbFile,
					pid: process.pid,
					started: null,
					updatedAt: clock,
				}),
			);
			expect(peers.bindSession({ vendorSession: "sess-1", name: "octo", cwd: linkedWt }, clock, {}, false)).toBe(true);

			const inspect = new DatabaseSync(secondDbFile, { readOnly: true });
			const wsRow = inspect.prepare("SELECT workspace, coordinationScope FROM workspaces").get() as {
				workspace: string;
				coordinationScope: string;
			};
			expect(wsRow).toEqual({ workspace: linkedWt, coordinationScope: commonGit });
			const sessRow = inspect.prepare("SELECT vendorSession FROM sessions WHERE id = 'octocode:sess-1'").get() as {
				vendorSession: string;
			};
			expect(sessRow.vendorSession).toBe("sess-1");
			inspect.close();
		} finally {
			peers.close();
		}
	});

	it("binds on deliverMail when communication.sqlite appears after Team.start()", async () => {
		const cwd = fs.realpathSync(tmp());
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite") });
		const ctx = fakeCtx({ cwd, hasUI: true });
		try {
			await team.start(ctx);
			// Create communication.sqlite after start()
			const file = peerDbPath();
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const { DatabaseSync } = loadSqlite();
			const db = new DatabaseSync(file);
			db.exec(`
				PRAGMA application_id = ${PEER_APPLICATION_ID};
				PRAGMA user_version = ${PEER_SCHEMA_VERSION};
				CREATE TABLE workspaces (workspace TEXT PRIMARY KEY, coordinationScope TEXT NOT NULL);
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL,
					vendor TEXT NOT NULL, vendorSession TEXT, expiresAt INTEGER NOT NULL
				);
				CREATE TABLE leases (
					id INTEGER PRIMARY KEY, path TEXT, kind TEXT, pathKey TEXT,
					reasoning TEXT, acquiredAt INTEGER, expiresAt INTEGER, owner TEXT
				);
			`);
			db.close();

			team.deliverMail();
			const check = new PeerLeases(file);
			try {
				expect(check.unbound(ctx.sessionManager.getSessionId())).toBe(false);
			} finally {
				check.close();
			}
		} finally {
			await team.stop();
			fs.rmSync(path.dirname(peerDbPath()), { recursive: true, force: true });
			fs.rmSync(peerRegistryDir(), { recursive: true, force: true });
		}
	});
});

describe("Team mail replyTo rollback, auto-bound callbacks, and cross-worktree tickets", () => {
	it("reopens a completed question when a resumed reply is retracted, and enforces answersQuestion", async () => {
		const store = TeamStore.open(tmp(), path.join(tmp(), "team.sqlite"));
		try {
			for (const id of ["responder-1", "asker-1", "outsider-1"]) {
				store.save({
					id,
					role: "worker",
					pid: process.pid,
					status: "idle",
					joinedAt: 1000,
					updatedAt: Date.now(),
					toolCalls: 0,
					input: 0,
					cacheRead: 0,
					output: 0,
					cost: 0,
					unpriced: false,
					...(id === "asker-1" ? { parentId: "responder-1" } : {}),
				});
			}
			const q = store.send("asker-1", ["responder-1"], "status?", { replyRequired: true }).id!;
			store.ack("responder-1", [q]);
			expect(store.refs.openQuestions().map((x) => x.id)).toEqual([q]);

			// Simulate a resumed reply to finished child asker-1 whose resumer returns undefined (retracted)
			store.remove("asker-1");
			const responderMember = store.list().find((m) => m.id === "responder-1");
			const res = await sendTeamMessage(
				{
					me: () => responderMember,
					ctx: () => undefined,
					db: () => store,
					store: () => store,
					parentId: () => undefined,
					finished: new Map([["asker-1", "done"]]),
					reporting: () => false,
					resumer: () => async () => undefined,
					messageHook: () => undefined,
					signed: () => undefined,
					signedByParent: () => undefined,
					mail: { createdForUser: () => undefined },
				},
				"asker-1",
				"my answer",
				{ replyTo: q },
			);
			expect("error" in res).toBe(true);
			// Question must remain open since the reply was retracted!
			expect(store.refs.openQuestions().map((x) => x.id)).toEqual([q]);

			// Rejoin asker-1 and verify answersQuestion accepts first genuine answer, rejects second spam & outsider
			store.save({
				id: "asker-1",
				role: "worker",
				pid: process.pid,
				status: "idle",
				joinedAt: 1000,
				updatedAt: Date.now(),
				toolCalls: 0,
				input: 0,
				cacheRead: 0,
				output: 0,
				cost: 0,
				unpriced: false,
			});
			const r1 = store.send("responder-1", ["asker-1"], "real answer", { replyRequired: false, replyTo: q }).id!;
			const r2 = store.send("responder-1", ["asker-1"], "spam answer", { replyRequired: false, replyTo: q }).id!;
			const r3 = store.send("outsider-1", ["asker-1"], "forged answer", { replyRequired: false, replyTo: q }).id!;
			expect(store.refs.answersQuestion(r1, q, "responder-1", "asker-1")).toBe(true);
			expect(store.refs.answersQuestion(r2, q, "responder-1", "asker-1")).toBe(false);
			expect(store.refs.answersQuestion(r3, q, "outsider-1", "asker-1")).toBe(false);
		} finally {
			store.close();
		}
	});

	it("resolves reply callback tickets across linked Git worktrees into the requester's workspace event log", async () => {
		const dbFile = path.join(tmp(), "team.sqlite");
		const store = TeamStore.open(tmp(), dbFile);
		try {
			const agentDb = store.callbacks.agent;
			workspaces.register(agentDb.db, {
				id: "ws-main",
				name: "repo",
				root: "/repo/main",
				binding: "b-main",
				git: { commonDir: "/repo/.git", linkedWorktree: false },
			});
			workspaces.register(agentDb.db, {
				id: "ws-linked",
				name: "repo-wt",
				root: "/repo/linked",
				binding: "b-linked",
				git: { commonDir: "/repo/.git", linkedWorktree: true },
			});

			const mainTickets = new Tickets(agentDb, { workspaceId: "ws-main", sessionId: "sess-main" });
			const linkedTickets = new Tickets(agentDb, { workspaceId: "ws-linked", sessionId: "sess-linked" });
			const received: string[] = [];
			const sub = new EventSubscribers(agentDb, {
				workspaceId: "ws-main",
				sessionId: "sess-main",
				failed: (_h, _e, err) => {
					throw err;
				},
			});
			await sub.subscribe({
				hook: "test",
				topic: "ticket.resolved",
				handle: (ev) => {
					received.push(ev.digest);
				},
			});

			const opened = mainTickets.request({
				requester: "coord-1",
				target: "worker-2",
				text: "check tests",
				on: "reply",
				requestMessage: 77,
			});
			expect(opened.ok).toBe(true);

			// Responder in sibling linked worktree resolves the reply
			const resolvedIds = linkedTickets.resolveReply(77, "worker-2", {
				source: makeSource("peer", "worker-2", "db", "self-reported"),
				digest: "all green",
			});
			expect(resolvedIds).toHaveLength(1);
			await sub.pump();
			expect(received).toHaveLength(1);
			expect(received[0]).toContain("all green");
			await sub.close();
		} finally {
			store.close();
		}
	});
});

describe("SharedSessionStream resync delivery and snapshot multiplexing", () => {
	it("delivers resync frame to connected tabs before ending the stream and multiplexes cursor tabs", async () => {
		let pushUpstream!: (frame: ApplicationFrame) => void;
		const connects: unknown[] = [];
		const port: ApplicationPort = {
			connect(opts) {
				connects.push(opts);
				const pending: ApplicationFrame[] = [
					{
						protocolVersion: 1,
						cursor: { sessionId: "s1", epoch: "e1", sequence: 2 },
						at: 1,
						type: "snapshot",
						snapshot: {
							sessionId: "s1",
							messages: [],
							streaming: false,
							steering: [],
							followUp: [],
							receipts: [],
							capabilities: ["prompt"],
						},
					},
				];
				let resolveNext: ((res: IteratorResult<ApplicationFrame>) => void) | undefined;
				let closed = false;
				pushUpstream = (f) => {
					if (resolveNext) {
						const r = resolveNext;
						resolveNext = undefined;
						r({ value: f, done: false });
					} else pending.push(f);
				};
				const conn: ApplicationConnection = {
					[Symbol.asyncIterator]: () => ({
						next: () => {
							const item = pending.shift();
							if (item) return Promise.resolve({ value: item, done: false });
							if (closed) return Promise.resolve({ value: undefined, done: true });
							return new Promise((r) => {
								resolveNext = r;
							});
						},
					}),
					close: () => {
						closed = true;
						resolveNext?.({ value: undefined, done: true });
					},
					execute: async () => ({ id: "c1", status: "accepted" }) as any,
				};
				return conn;
			},
			execute: async () => ({ id: "c1", status: "accepted" }) as any,
		};

		const shared = new SharedSessionStream(port, "s1");
		const tab1 = shared.connect({ sessionId: "s1", cursor: { sessionId: "s1", epoch: "e1", sequence: 1 } });
		const it1 = tab1[Symbol.asyncIterator]();
		const first1 = await it1.next();
		expect(first1.value?.type).toBe("snapshot");

		// Second tab joins and shares the single upstream connection because projection.snapshot is populated
		const tab2 = shared.connect({ sessionId: "s1" });
		expect(connects).toHaveLength(1);
		const it2 = tab2[Symbol.asyncIterator]();
		const first2 = await it2.next();
		expect(first2.value?.type).toBe("snapshot");

		// Upstream emits resync; both tabs MUST receive the resync frame before done: true!
		pushUpstream({
			protocolVersion: 1,
			cursor: { sessionId: "s1", epoch: "e1", sequence: 3 },
			at: 2,
			type: "resync",
			reason: "overflow",
		});
		const resync1 = await it1.next();
		const resync2 = await it2.next();
		expect(resync1.value?.type).toBe("resync");
		expect(resync2.value?.type).toBe("resync");
		expect((await it1.next()).done).toBe(true);
		expect((await it2.next()).done).toBe(true);
	});
});

describe("Session API wait on persisted accepted receipts", () => {
	it("rejects wait:true on an idle post-restart accepted receipt instead of returning empty success", async () => {
		const rows = new Map<string, StoredReceipt>();
		const store = {
			save: (_s: string, k: string, r: Omit<StoredReceipt, "updatedAt">) => rows.set(k, { ...r, updatedAt: 1 }),
			setPhase: (_s: string, k: string, phase: StoredReceipt["phase"]) => {
				const cur = rows.get(k);
				if (cur) rows.set(k, { ...cur, phase });
			},
			find: (_s: string, k: string) => rows.get(k),
			forget: (_s: string, k: string) => void rows.delete(k),
		};

		const r1 = new SendReceipts(store);
		r1.follow("sess-1");
		const { receipt, waiter } = r1.open(
			sha256(JSON.stringify({ raw: "hello", from: "external client", mode: "auto", requireIdle: false })),
			{ id: "m1", queued: "turn" },
			"k1",
			false,
		);
		r1.accept(receipt, waiter, false, "turn", "k1");

		// Simulate restart: new SendReceipts over the same durable store, session now idle
		const r2 = new SendReceipts(store);
		r2.follow("sess-1");
		const host: any = {
			transport: "socket",
			receipts: r2,
			session: () => ({
				isIdle: () => true,
				hasPendingMessages: () => false,
				sessionManager: { getSessionId: () => "sess-1" },
			}),
			operations: {},
			guardSession: () => undefined,
			agents: { list: () => [], deliverable: (t: string) => t },
			log: { publish: () => {} },
			nextId: () => "m2",
			api: { session: { sendMessage: () => {} } },
		};

		// Without wait, idempotent acknowledgement still succeeds
		await expect(sendApiMessage(host, { text: "hello", key: "k1" })).resolves.toMatchObject({
			id: "m1",
			queued: "turn",
			key: "k1",
		});
		// With wait: true, refuses with execution: "accepted" since post-restart run result is gone
		await expect(sendApiMessage(host, { text: "hello", key: "k1", wait: true })).rejects.toMatchObject({
			data: { execution: "accepted", id: "m1" },
		});
	});
});
