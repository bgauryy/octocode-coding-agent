import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { openAgentDb } from "../../src/storage/database.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import type { BacklogWeb } from "../../src/octocode/backlog/context.ts";
import { backlogSnapshot } from "../../src/octocode/backlog/snapshot.ts";
import type * as SnapshotModule from "../../src/octocode/backlog/snapshot.ts";
import { RepoCatalog } from "../../src/octocode/web-daemon/repos.ts";
import { TabHub } from "../../src/octocode/web-daemon/tabs.ts";
import { startWorkspaceWeb } from "../../src/octocode/workspace/server.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";
import { isolatedEnv } from "./web-daemon-fixture.ts";

/** Counts whole-board builds through the real snapshot code. */
const builds = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/octocode/backlog/snapshot.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof SnapshotModule>();
	return {
		...actual,
		backlogSnapshot: (...args: Parameters<typeof actual.backlogSnapshot>) => {
			builds.count++;
			return actual.backlogSnapshot(...args);
		},
	};
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const A = "a0000000-0000-4000-8000-00000000000a";
const B = "b0000000-0000-4000-8000-00000000000b";

interface FakeSocket {
	readyState: number;
	bufferedAmount: number;
	send: ReturnType<typeof vi.fn>;
	terminate: ReturnType<typeof vi.fn>;
}

const boards = (socket: FakeSocket): Snapshot[] =>
	socket.send.mock.calls
		.map(([text]) => JSON.parse(text as string) as { type: string; data: Snapshot })
		.filter((event) => event.type === "snapshot")
		.map((event) => event.data);

/** A daemon tab hub over a real catalog with workspaces A and B, and already-authenticated fake sockets. */
function daemonHub() {
	const { env } = isolatedEnv();
	const a = workspaceDb({ id: A, name: "alpha", root: "/work/alpha", binding: "mock" }, env).agent;
	const b = workspaceDb({ id: B, name: "beta", root: "/work/beta", binding: "mock" }, env).agent;
	const storeA = fixtureBacklog(() => a, A);
	const storeB = fixtureBacklog(() => b, B);
	const claimed = storeA.add({ title: "Claimed by s1", goal: "Shown live to s1", why: "A test", createdBy: "user" });
	storeA.update(claimed.ref, { state: "ongoing", version: claimed.version }, { id: "s1" });
	storeB.add({ title: "Beta item", goal: "Stays put", createdBy: "user" });
	const hub = new TabHub({
		tokens: { launch: "launch", remote: "remote", view: "view" },
		origin: () => "http://127.0.0.1:3210",
		catalog: new RepoCatalog(env, { list: () => [] } as never),
		env,
		activity: () => {},
		accepting: () => true,
	});
	cleanup.push(() => hub.closeAll());
	const internal = hub as unknown as {
		tabs: Set<unknown>;
		begin(tab: unknown, cursor: undefined): Promise<void>;
		check(): void;
	};
	const open = async (repo: string, session?: string): Promise<FakeSocket> => {
		const socket: FakeSocket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), terminate: vi.fn() };
		const client = {
			connected: true,
			workspace: { revision: async () => "1", snapshot: async () => ({ sessionId: session }) },
			profiler: { onUpdate: () => () => {}, subscribe: async () => {}, unsubscribe: async () => {} },
			application: {
				connect: () => ({ close: () => {}, [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
			},
		};
		const tab = {
			socket,
			scope: {
				repo: { id: repo, name: repo === A ? "alpha" : "beta", sessions: 0 },
				...(session ? { session: { id: session, client } } : {}),
			},
			access: "control",
		};
		internal.tabs.add(tab);
		void internal.begin(tab, undefined);
		await vi.waitFor(() => expect(boards(socket).length).toBeGreaterThan(0));
		return socket;
	};
	const reset = (...sockets: FakeSocket[]) => {
		for (const socket of sockets) socket.send.mockClear();
		builds.count = 0;
	};
	return { hub, storeA, storeB, open, reset, check: () => internal.check() };
}

describe("daemon board feed per workspace", () => {
	it("builds a workspace's board once for two sessions and shows each session its own claim live", async () => {
		const app = daemonHub();
		builds.count = 0;
		const s1 = await app.open(A, "s1");
		const s2 = await app.open(A, "s2");
		expect(builds.count).toBe(1);
		expect(boards(s1).at(-1)!.items[0]).toMatchObject({ assignee: "s1", assigneeLive: true });
		expect(boards(s2).at(-1)!.items[0]).toMatchObject({ assignee: "s1", assigneeLive: false });

		app.reset(s1, s2);
		app.storeA.add({ title: "Second", goal: "Seen by both", createdBy: "user" });
		app.check();
		expect(builds.count).toBe(1);
		expect(boards(s1).map((board) => board.items.length)).toEqual([2]);
		expect(boards(s2).map((board) => board.items.length)).toEqual([2]);
		expect(boards(s1)[0].items.find((item) => item.assignee === "s1")?.assigneeLive).toBe(true);
	});

	it("shows each session the board a build for that session would give, so its own idle claim is not stale", async () => {
		const app = daemonHub();
		const s1 = await app.open(A, "s1");
		const s2 = await app.open(A, "s2");
		for (const [socket, self] of [
			[s1, "s1"],
			[s2, "s2"],
		] as const) {
			const shown = boards(socket).at(-1)!;
			expect(shown).toEqual(backlogSnapshot(app.storeA, "alpha", shown.generatedAt, self));
			for (const item of shown.items) expect(item).not.toHaveProperty("stale");
		}
		// The page's stale test is `ongoing && !assigneeLive`: live for its own session, stale for another.
		const claim = (socket: FakeSocket) =>
			boards(socket)
				.at(-1)!
				.items.find((item) => item.assignee === "s1")!;
		expect(claim(s1)).toMatchObject({ state: "ongoing", assigneeLive: true });
		expect(claim(s2)).toMatchObject({ state: "ongoing", assigneeLive: false });
	});

	it("sends nothing to workspace B's tabs after a write in workspace A, and nothing on an idle tick", async () => {
		const app = daemonHub();
		const alpha = await app.open(A, "s1");
		const beta = await app.open(B);
		app.reset(alpha, beta);
		app.storeA.add({ title: "Only alpha", goal: "Alpha only", createdBy: "user" });
		app.check();
		expect(boards(alpha)).toHaveLength(1);
		expect(boards(beta)).toHaveLength(0);
		expect(builds.count).toBe(1);

		app.reset(alpha, beta);
		app.check();
		expect(boards(alpha)).toHaveLength(0);
		expect(boards(beta)).toHaveLength(0);
		expect(builds.count).toBe(0);
	});

	it("pushes a board write to the workspace's tabs at once, without waiting for the tick", async () => {
		const app = daemonHub();
		const s1 = await app.open(A, "s1");
		const s2 = await app.open(A, "s2");
		const beta = await app.open(B);
		app.reset(s1, s2, beta);
		app.storeA.add({ title: "Dragged", goal: "Moved in another tab", createdBy: "user" });
		app.hub.boardWritten(A);
		expect(boards(s1).map((board) => board.items.length)).toEqual([2]);
		expect(boards(s2).map((board) => board.items.length)).toEqual([2]);
		expect(boards(beta)).toHaveLength(0);
		expect(builds.count).toBe(1);
		// The tick after the poke finds nothing new.
		app.check();
		expect(boards(s1)).toHaveLength(1);
	});
});

describe("fallback server board feed", () => {
	it("pushes a write from one tab to the other at once and keeps the session's own claim live", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-feed-"));
		const db = openAgentDb(path.join(dir, "db"));
		const store = fixtureBacklog(() => db, "repo");
		const actor = { id: "session", kind: "agent" as const };
		const item = store.add({ title: "Mine", goal: "Claimed here", why: "A test", createdBy: "user" });
		store.update(item.ref, { state: "ongoing", version: item.version }, actor);
		const web: BacklogWeb = await startWorkspaceWeb({
			store,
			actor,
			session: actor.id,
			repoName: "repo",
			repoRoot: dir,
		});
		cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		cleanup.push(() => db.close());
		cleanup.push(() => web.close());
		const url = new URL(web.url);
		const token = url.hash.slice(8);
		const address = url.origin.replace("http:", "ws:") + "/api/backlogs/live";
		const connect = async () => {
			const socket = new WebSocket(address, { origin: url.origin });
			cleanup.push(() => socket.terminate());
			await once(socket, "open");
			const first = once(socket, "message");
			socket.send(token);
			return { socket, first: JSON.parse((await first)[0].toString()).data as Snapshot };
		};
		const one = await connect();
		const two = await connect();
		expect(two.first.items[0]).toMatchObject({ assignee: "session", assigneeLive: true });
		builds.count = 0;
		const pushed = once(two.socket, "message");
		const response = await fetch(url.origin + "/api/backlogs", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ op: "add", title: "From tab one", why: "A test" }),
		});
		expect(response.status).toBe(200);
		const board = JSON.parse((await pushed)[0].toString()).data as Snapshot;
		expect(board.items.map((entry) => entry.title)).toContain("From tab one");
		expect(board.items.find((entry) => entry.title === "Mine")?.assigneeLive).toBe(true);
		expect(builds.count).toBe(1);
		void one;
	});
});
