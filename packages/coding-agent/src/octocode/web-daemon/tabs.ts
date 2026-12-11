import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { ApplicationConnection, ApplicationCursor } from "@octocodeai/octocode-contracts";
import type { WorkspaceServerEvent } from "@octocodeai/octocode-contracts/protocol";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { redactValue } from "../../core/session-manager/codec.ts";
import { pumpApplicationFrames } from "../workspace/application-stream.ts";
import { ownOrigin, readHello } from "../workspace/page-access.ts";
import { readerStalled } from "../workspace/socket-pressure.ts";
import { BoardFeed, storeBoard, type BoardReader } from "../workspace/board-feed.ts";
import type { AttachClient } from "./attach-client.ts";
import { tokenAccess, type DaemonTokens, type TokenAccess } from "./http-util.ts";
import type { RepoCatalog, RepoInfo } from "./repos.ts";

/** Authenticated tabs. Sockets still waiting for their hello do not count against it. */
const MAX_TABS = 64;
/** Sockets waiting for their hello; when full the oldest is dropped so a stranger cannot hold every slot. */
const MAX_PENDING = 32;
/** A page sends its hello as soon as the socket opens. */
const HELLO_MS = 2000;
const TICK_MS = 500;
/** Slow fallback for external SQLite writers that do not emit in-process workspace events. */
const WORKSPACE_POLL_MS = 5000;

export interface TabScope {
	repo: RepoInfo;
	/** The attached session a tab is bound to; absent for a repository's read-only view. */
	session?: { id: string; client: AttachClient };
}

interface Tab {
	socket: WebSocket;
	scope: TabScope;
	access: "control" | "view";
	/** The token that opened this tab, so rotating it can end the tab. */
	credential?: TokenAccess;
	connection?: ApplicationConnection;
	/** Stops this tab's profiler frames. */
	profilerOff?: () => void;
	/** This tab's place in the board feed, once it was sent its first board. */
	board?: BoardReader;
}

interface WorkspaceRefresh {
	pending: boolean;
	force: boolean;
	promise: Promise<void>;
}

/**
 * The browser tabs of the daemon. One authenticated hello per socket (token, protocol, optional cursor), then the
 * repository's board and, for a session scope, that session's workspace and application stream. One timer per daemon
 * drives the board feed (one board per workspace, rebuilt only after its own revision moved) and the session workspaces.
 */
export class TabHub {
	private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
	private readonly tabs = new Set<Tab>();
	private readonly pending = new Set<WebSocket>();
	private readonly tokens: DaemonTokens;
	private readonly origin: () => string;
	private readonly catalog: RepoCatalog;
	private readonly activity: () => void;
	private readonly accepting: () => boolean;
	private stopTimer: (() => void) | undefined;
	private lastWorkspacePoll = 0;
	private lastWorkspace = new Map<string, { revision: string | null; text: string }>();
	private readonly workspaceRefreshes = new Map<string, WorkspaceRefresh>();
	private readonly workspaceSubscriptions = new Map<string, () => void>();
	private readonly profilerWatchers = new Map<
		string,
		{ viewers: Set<string>; anonymous: number; subscribed: boolean }
	>();
	private readonly boards = new BoardFeed();

	constructor(options: {
		tokens: DaemonTokens;
		origin: () => string;
		catalog: RepoCatalog;
		/** Not read: each board is watched through its own workspace's store. */
		env?: NodeJS.ProcessEnv;
		activity: () => void;
		accepting: () => boolean;
	}) {
		this.tokens = options.tokens;
		this.origin = options.origin;
		this.catalog = options.catalog;
		this.activity = options.activity;
		this.accepting = options.accepting;
	}

	get count(): number {
		return this.tabs.size;
	}

	/** Ends every tab that was opened with one of these tokens, after the daemon replaced them. */
	revoke(credentials: TokenAccess[]): void {
		for (const tab of this.tabs)
			if (tab.credential && credentials.includes(tab.credential)) tab.socket.close(1008, "This link was stopped");
	}

	/** Sessions whose last workspace snapshot is remembered; an entry lives only while a tab of that session is open. */
	get trackedWorkspaces(): number {
		return this.lastWorkspace.size;
	}

	start(): void {
		this.stopTimer = sharedClock.subscribe(() => this.tick(), { everyMs: TICK_MS });
	}

	/** Called by the router after the Host header passed; the Origin must be exactly the daemon's. */
	upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, scope: TabScope): void {
		socket.on("error", () => socket.destroy());
		if (!ownOrigin(req, this.origin(), true) || this.tabs.size >= MAX_TABS) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		if (!this.accepting()) {
			socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
			return;
		}
		this.sockets.handleUpgrade(req, socket, head, (client) => this.open(client, scope));
	}

	private open(socket: WebSocket, scope: TabScope): void {
		const tab: Tab = { socket, scope, access: "view" };
		if (this.pending.size >= MAX_PENDING) {
			const oldest = this.pending.values().next().value;
			if (oldest) {
				this.pending.delete(oldest);
				oldest.terminate();
			}
		}
		this.pending.add(socket);
		const timeout = setTimeout(() => socket.terminate(), HELLO_MS);
		timeout.unref();
		let authenticated = false;
		socket.on("error", () => socket.terminate());
		socket.on("close", () => {
			clearTimeout(timeout);
			this.pending.delete(socket);
			this.tabs.delete(tab);
			tab.connection?.close();
			this.releaseProfiler(tab);
			// Only a tab that proved the token counts as use; a stranger's socket never restarts the idle timer.
			if (authenticated) {
				this.activity();
				const id = scope.session?.id;
				if (id && ![...this.tabs].some((other) => other.scope.session?.id === id)) {
					this.lastWorkspace.delete(id);
					this.workspaceSubscriptions.get(id)?.();
					this.workspaceSubscriptions.delete(id);
				}
				if (tab.board) this.boards.leave(tab.board);
			}
		});
		socket.on("message", (data, binary) => {
			if (authenticated) return socket.close(1008, "Updates only");
			const hello = readHello(data as Buffer, binary);
			if ("refusal" in hello) return socket.close(1008, hello.refusal);
			const { token: supplied, cursor } = hello;
			const access = tokenAccess(supplied, this.tokens);
			if (!access) return socket.close(1008, "Reopen the workspace");
			tab.access = access === "view" ? "view" : "control";
			tab.credential = access;
			if (this.tabs.size >= MAX_TABS) return socket.close(1013, "Too many open tabs");
			clearTimeout(timeout);
			authenticated = true;
			this.pending.delete(socket);
			this.tabs.add(tab);
			this.activity();
			void this.begin(tab, cursor).catch(() => socket.terminate());
		});
	}

	private async begin(tab: Tab, cursor: ApplicationCursor | undefined): Promise<void> {
		this.joinBoard(tab);
		const session = tab.scope.session;
		if (!session) return;
		this.watchSessionWorkspace(session.id, session.client);
		// The workspace read and the transcript stream are independent: a slow read must not hold the stream back.
		const workspace = this.workspaceChanged(session.id, true);
		// Live request frames of this session's agents: sent only while at least one tab has #profiler open.
		tab.profilerOff = session.client.profiler.onUpdate((update) =>
			this.post(tab, { type: "profiler", data: redactValue(update) }),
		);
		if (tab.socket.readyState !== WebSocket.OPEN) this.releaseProfiler(tab);
		const port = session.client.sharedApplication ?? session.client.application;
		const connection = port.connect({ sessionId: session.id, cursor });
		tab.connection = connection;
		if (tab.socket.readyState !== WebSocket.OPEN) {
			connection.close();
			return workspace;
		}
		await Promise.all([workspace, pumpApplicationFrames(tab.socket, connection, { access: tab.access })]);
	}

	private watchSessionWorkspace(sessionId: string, client: AttachClient): void {
		if (this.workspaceSubscriptions.has(sessionId) || typeof client.onWorkspaceChange !== "function") return;
		const off = client.onWorkspaceChange(() => {
			void this.workspaceChanged(sessionId).catch(() => undefined);
		});
		this.workspaceSubscriptions.set(sessionId, off);
		void client.workspace.subscribe?.().catch(() => undefined);
	}

	/** Starts or stops 1 Hz profiler updates on demand when a tab mounts or unmounts `#profiler`. */
	watchProfiler(sessionId: string, watching: boolean, viewer?: string): void {
		const tabs = [...this.tabs].filter((tab) => tab.scope.session?.id === sessionId);
		const client = tabs[0]?.scope.session?.client;
		if (tabs.length === 0 || !client?.connected) {
			this.profilerWatchers.delete(sessionId);
			return;
		}
		let state = this.profilerWatchers.get(sessionId);
		if (watching) {
			if (!state) {
				state = { viewers: new Set(), anonymous: 0, subscribed: false };
				this.profilerWatchers.set(sessionId, state);
			}
			if (viewer) {
				if (state.viewers.size < MAX_TABS) state.viewers.add(viewer);
			} else {
				state.anonymous = Math.min(tabs.length, state.anonymous + 1);
			}
			if (!state.subscribed) {
				state.subscribed = true;
				void client.profiler.subscribe().catch(() => undefined);
			}
			return;
		}
		if (!state) return;
		if (viewer) state.viewers.delete(viewer);
		else state.anonymous = Math.max(0, state.anonymous - 1);
		if (state.viewers.size === 0 && state.anonymous === 0) {
			this.profilerWatchers.delete(sessionId);
			if (state.subscribed) void client.profiler.unsubscribe().catch(() => undefined);
		}
	}

	/** Stops a tab's profiler frames; the session stops sending them (and polling) once no tab of it is left. */
	private releaseProfiler(tab: Tab): void {
		if (!tab.profilerOff) return;
		tab.profilerOff();
		tab.profilerOff = undefined;
		const session = tab.scope.session;
		if (!session) return;
		const remaining = [...this.tabs].filter((other) => other.scope.session?.id === session.id).length;
		const state = this.profilerWatchers.get(session.id);
		if (remaining > 0) {
			if (state) state.anonymous = Math.min(state.anonymous, remaining);
			return;
		}
		this.profilerWatchers.delete(session.id);
		if (state?.subscribed && session.client.connected)
			void session.client.profiler.unsubscribe().catch(() => undefined);
	}

	private post(tab: Tab, event: WorkspaceServerEvent | { type: "daemon"; data: { draining: boolean } }): void {
		if (tab.socket.readyState !== WebSocket.OPEN) return;
		if (readerStalled(tab.socket)) return tab.socket.terminate();
		tab.socket.send(JSON.stringify(event));
	}

	/** Sends `tab` its workspace's board and keeps sending it changes until the tab closes. */
	private joinBoard(tab: Tab): void {
		if (tab.board) return;
		const { repo, session } = tab.scope;
		const reader: BoardReader = {
			workspace: repo.id,
			self: session?.id,
			send: (text) => {
				if (tab.socket.readyState !== WebSocket.OPEN) return;
				if (readerStalled(tab.socket)) return tab.socket.terminate();
				tab.socket.send(text);
			},
			end: () => tab.socket.terminate(),
		};
		this.boards.join(reader, () => storeBoard(this.catalog.store(repo.id), repo.name));
		// A tab that closed before its first board ran its close handler already: it must not stay in the feed.
		if (this.tabs.has(tab)) tab.board = reader;
		else this.boards.leave(reader);
	}

	/** After a board write to workspace `repoId`: its open tabs get the new board now instead of at the next tick. */
	boardWritten(repoId: string): void {
		this.boards.written(repoId);
	}

	/** Coalesces overlapping requests for one session; snapshots reach its tabs in read order. */
	workspaceChanged(sessionId: string, force = false): Promise<void> {
		const running = this.workspaceRefreshes.get(sessionId);
		if (running) {
			running.pending = true;
			running.force ||= force;
			return running.promise;
		}
		const refresh: WorkspaceRefresh = { pending: false, force: false, promise: Promise.resolve() };
		refresh.promise = Promise.resolve()
			.then(() => this.refreshWorkspace(sessionId, force))
			.finally(() => {
				this.workspaceRefreshes.delete(sessionId);
				// A new tab can begin streaming after this read even while updates continue arriving.
				if (refresh.pending) void this.workspaceChanged(sessionId, refresh.force).catch(() => undefined);
			});
		this.workspaceRefreshes.set(sessionId, refresh);
		return refresh.promise;
	}

	/** Tells every tab of `sessionId` to refresh its workspace if the session's stamp or snapshot changed. */
	private async refreshWorkspace(sessionId: string, force: boolean): Promise<void> {
		const tabs = [...this.tabs].filter((tab) => tab.scope.session?.id === sessionId);
		const client = tabs[0]?.scope.session?.client;
		if (!client?.connected) return;
		const revision = await client.workspace.revision();
		const previous = this.lastWorkspace.get(sessionId);
		if (!force && revision !== null && previous?.revision === revision) return;
		const data = await client.workspace.snapshot();
		// Every tab may have left while the snapshot was on its way: remember nothing for a session nobody watches.
		if (![...this.tabs].some((tab) => tab.scope.session?.id === sessionId)) return;
		const text = JSON.stringify(data);
		this.lastWorkspace.set(sessionId, { revision, text });
		if (!force && previous?.text === text) return;
		for (const tab of tabs) this.post(tab, { type: "workspace", data });
	}

	private tick(): void {
		if (this.tabs.size === 0) return;
		this.boards.tick();
		const now = Date.now();
		if (now - this.lastWorkspacePoll < WORKSPACE_POLL_MS) return;
		this.lastWorkspacePoll = now;
		this.checkWorkspaces();
	}

	private check(): void {
		if (this.tabs.size === 0) return;
		this.boards.tick();
		this.checkWorkspaces();
	}

	private checkWorkspaces(): void {
		const sessions = new Set([...this.tabs].flatMap((tab) => (tab.scope.session ? [tab.scope.session.id] : [])));
		// A slow session cannot delay another session or the next database tick. Per-session refreshes stay bounded.
		for (const id of sessions) void this.workspaceChanged(id).catch(() => undefined);
	}

	/** Tells open pages that a newer daemon is taking over. */
	announceDrain(): void {
		for (const tab of this.tabs) this.post(tab, { type: "daemon", data: { draining: true } });
	}

	closeAll(): void {
		this.stopTimer?.();
		this.stopTimer = undefined;
		for (const off of this.workspaceSubscriptions.values()) off();
		this.workspaceSubscriptions.clear();
		this.profilerWatchers.clear();
		for (const socket of this.sockets.clients) socket.terminate();
		this.pending.clear();
		this.boards.clear();
		this.sockets.close();
	}
}
