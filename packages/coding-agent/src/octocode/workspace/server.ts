import { handleTerminalCommands, sessionCommand } from "./terminal-commands.ts";
import {
	ApplicationCommandSchema,
	type ApplicationConnection,
	type ApplicationCursor,
} from "@octocodeai/octocode-contracts";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { sameSecret } from "@octocodeai/octocode-common/env";
import { redactSecrets, registerSecretValue } from "@octocodeai/octocode-common/sanitize";
import { redactValue } from "../../core/session-manager/codec.ts";
import { loadWebview } from "../../utils/webview.ts";
import {
	handleWebPrefsRequest,
	serveServiceWorker,
	settingsWebPrefs,
	type WebPrefsStore,
} from "../browser/page-routes.ts";
import { LAUNCH_CODE_ROUTE, LAUNCH_DOOR_PREFIX, LaunchCodes, openDoor } from "../browser/launch-code.ts";
import {
	WorkspaceCommandSchema,
	WORKSPACE_ROUTES,
	type WorkspaceServerEvent,
} from "@octocodeai/octocode-contracts/protocol";
import { STATES } from "@octocodeai/octocode-contracts/snapshot";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { Value } from "typebox/value";
import type { Backlog, BacklogWeb } from "../backlog/context.ts";
import { backlogSnapshot } from "../backlog/snapshot.ts";
import { BacklogError, TaskError } from "../backlog/store.ts";
import { applyBoardWrite } from "../backlog/web-commands.ts";
import { handleApplicationDataRequest } from "./application-data.ts";
import { pumpApplicationFrames } from "./application-stream.ts";
import { handleDocsRequest, repoDocsNeverTrusted, type RepoDocsTrusted } from "./docs.ts";
import { inlineScriptHash } from "./inline-script-hash.ts";
import { bearerOf, ownHost, ownOrigin, readHello, servePage } from "./page-access.ts";

import { handleProfilerRequest } from "../profiler/route.ts";
import { handleReportsRequest } from "./reports.ts";
import { workspaceChanges, type RevisedWorkspace } from "./revision.ts";
import { readerStalled } from "./socket-pressure.ts";
import type { SessionConfig } from "./session-config-port.ts";
import { handleEvidenceRequest, localEvidence } from "./evidence-route.ts";
import { BoardFeed, storeBoard, type BoardReader } from "./board-feed.ts";

/** The feed key of this server's only board. */
const BOARD = "board";

/** A loopback board with a per-launch capability; the general session API stays browser-inaccessible. */
export async function startWorkspaceWeb(
	backlog: Backlog,
	changed: () => void = () => {},
	workspace?: RevisedWorkspace,
	repoDocsTrusted: RepoDocsTrusted = repoDocsNeverTrusted,
	webPrefs: WebPrefsStore = settingsWebPrefs(),
	sessionConfig?: SessionConfig,
): Promise<BacklogWeb> {
	const { livePageHeaderPolicy, renderBacklogHtml, WEB_PAGE_ASSETS } = await loadWebview();
	const token = randomBytes(32).toString("hex");
	// The address carries it (`url`) for this process and its session's others; a browser gets a one-time code instead
	// (`launch-code.ts`). Registered, every redacted copy of a notice that held it reads `[redacted]`.
	registerSecretValue(token);
	const launchCodes = new LaunchCodes();
	const page = () =>
		renderBacklogHtml(
			{ repo: backlog.repoName, generatedAt: Date.now(), states: STATES, idleMs: 604800000, items: [] },
			true,
		);
	// The page's script text never depends on its data, so one hash covers every render.
	const csp = livePageHeaderPolicy(inlineScriptHash(page()));
	const notifyChanged = () => {
		try {
			changed();
		} catch {
			// Refreshing a view cannot turn a committed mutation into a failed request.
		}
	};
	let origin = "";
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
	const authenticated = new Set<WebSocket>();
	const applicationStreams = new Map<WebSocket, ApplicationConnection>();
	const streamApplication = async (socket: WebSocket, cursor?: ApplicationCursor) => {
		if (!workspace?.application) return;
		let connection: ApplicationConnection;
		try {
			connection = workspace.application.connect({ sessionId: backlog.session, cursor });
		} catch {
			socket.close(1008, "Session changed; reopen the workspace");
			return;
		}
		applicationStreams.set(socket, connection);
		try {
			await pumpApplicationFrames(socket, connection);
		} finally {
			applicationStreams.delete(socket);
		}
	};
	const authorized = (value: string) => sameSecret(token, value);
	const boards = new BoardFeed();
	const boardReaders = new Map<WebSocket, BoardReader>();
	const joinBoard = (socket: WebSocket) => {
		const reader: BoardReader = {
			workspace: BOARD,
			self: backlog.session,
			send: (text) => {
				if (readerStalled(socket)) return socket.terminate();
				if (socket.readyState === WebSocket.OPEN) socket.send(text);
			},
			end: () => socket.terminate(),
		};
		boardReaders.set(socket, reader);
		boards.join(reader, () => storeBoard(backlog.store, backlog.repoName));
	};
	const leaveBoard = (socket: WebSocket) => {
		const reader = boardReaders.get(socket);
		if (!reader) return;
		boardReaders.delete(socket);
		boards.leave(reader);
	};
	const sendWorkspace = (socket: WebSocket) => {
		if (!workspace || socket.readyState !== WebSocket.OPEN) return;
		if (readerStalled(socket)) return socket.terminate();
		socket.send(JSON.stringify({ type: "workspace", data: workspace.snapshot() } satisfies WorkspaceServerEvent));
	};
	/** After a write: every open page gets the new board now. */
	const boardWritten = () => boards.written(BOARD);
	// One profiler subscription while at least one connected page is actively viewing #profiler.
	let stopProfiler: (() => void) | undefined;
	const profilerViewers = new Set<string>();
	let anonymousProfilerViewers = 0;
	const stopProfilerNow = () => {
		profilerViewers.clear();
		anonymousProfilerViewers = 0;
		stopProfiler?.();
		stopProfiler = undefined;
	};
	const watchProfiler = (watching: boolean, viewer?: string) => {
		if (!workspace?.profiler || !authenticated.size) return;
		if (watching) {
			if (viewer) {
				if (profilerViewers.size < 32) profilerViewers.add(viewer);
			} else {
				anonymousProfilerViewers = Math.min(authenticated.size, anonymousProfilerViewers + 1);
			}
			if (stopProfiler) return;
			stopProfiler = workspace.profiler.subscribe((update) => {
				const text = JSON.stringify({ type: "profiler", data: redactValue(update) } satisfies WorkspaceServerEvent);
				for (const socket of authenticated) {
					if (socket.readyState !== WebSocket.OPEN) continue;
					if (readerStalled(socket)) socket.terminate();
					else socket.send(text);
				}
			});
			return;
		}
		if (viewer) profilerViewers.delete(viewer);
		else anonymousProfilerViewers = Math.max(0, anonymousProfilerViewers - 1);
		if (profilerViewers.size === 0 && anonymousProfilerViewers === 0) stopProfilerNow();
	};
	const profilerIdle = () => {
		if (!authenticated.size) return stopProfilerNow();
		anonymousProfilerViewers = Math.min(anonymousProfilerViewers, authenticated.size);
		if (profilerViewers.size === 0 && anonymousProfilerViewers === 0) stopProfilerNow();
	};
	const workspaceChanged = workspace && workspaceChanges(workspace);
	const workspaceUpdates = () => {
		if (!workspaceChanged || !authenticated.size) return;
		try {
			if (!workspaceChanged()) return;
		} catch {
			for (const socket of authenticated) socket.terminate();
			return;
		}
		for (const socket of authenticated) {
			try {
				sendWorkspace(socket);
			} catch {
				socket.terminate();
			}
		}
	};
	const unsubscribe = workspace?.subscribe(workspaceUpdates);
	const server = http.createServer((req, res) => {
		const reply = (status: number, body: unknown, headers?: Record<string, string>) => {
			// A failure after the answer went out must not write headers again: that throws inside the rejection handler.
			if (res.headersSent) {
				res.end();
				return;
			}
			res.writeHead(status, {
				...headers,
				"content-type": "application/json",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			});
			res.end(JSON.stringify(body));
		};
		const handle = async () => {
			if (!ownHost(req, origin) || !ownOrigin(req, origin))
				return reply(403, { error: "This board accepts requests only from its own local address." });
			if (req.method === "GET" && req.url === "/") return servePage(res, page(), csp);
			// Static code like the page: no token, but the host and origin checks above still apply.
			if (serveServiceWorker(req, req.url ?? "", res, WEB_PAGE_ASSETS)) return;
			if (req.method === "GET" && req.url?.startsWith(LAUNCH_DOOR_PREFIX))
				return openDoor(new URL(req.url, origin), launchCodes, token, res, reply);
			if (!authorized(bearerOf(req)))
				return reply(401, { error: "Reopen /web to connect to the Octocode web workspace." });
			if (req.method === "POST" && req.url === LAUNCH_CODE_ROUTE) return reply(200, { code: launchCodes.issue() });
			if (req.url === WORKSPACE_ROUTES.application && !workspace?.application)
				return reply(503, { error: "Application controls are unavailable in this session." });
			if (req.url === WORKSPACE_ROUTES.workspace && !workspace)
				return reply(503, { error: "Agent controls are unavailable in this session." });
			const requestUrl = new URL(req.url ?? "/", origin);
			if (await handleWebPrefsRequest(req, requestUrl.pathname, webPrefs, reply, WEB_PAGE_ASSETS)) return;
			if (await handleApplicationDataRequest(req, requestUrl, workspace?.application, backlog.session, reply)) return;
			if (await handleEvidenceRequest(req, requestUrl, localEvidence(backlog.repoRoot), backlog.session, reply)) return;
			if (
				await handleTerminalCommands(
					req,
					requestUrl,
					true,
					(request) => sessionCommand(backlog.session, request),
					reply,
				)
			)
				return;
			if (await sessionConfig?.handle(req, requestUrl, reply)) return;
			if (await handleProfilerRequest(req, requestUrl, workspace?.profiler, reply, watchProfiler)) return;
			if (requestUrl.pathname === WORKSPACE_ROUTES.audit && req.method === "GET") {
				const before = requestUrl.searchParams.get("before");
				if (before !== null && !/^[1-9][0-9]*$/.test(before)) return reply(400, { error: "Invalid audit cursor" });
				const events = await backlog.store.auditAsync(
					requestUrl.searchParams.get("backlogId") ?? undefined,
					100,
					before ? Number(before) : undefined,
				);
				return reply(200, { events, before: events.length === 100 ? events[0].id : undefined });
			}
			if (handleReportsRequest(req, requestUrl, backlog.repoRoot, reply)) return;
			if (await handleDocsRequest(req, requestUrl, backlog.repoRoot, reply, repoDocsTrusted)) return;
			if (
				req.url !== WORKSPACE_ROUTES.backlogs &&
				req.url !== WORKSPACE_ROUTES.workspace &&
				req.url !== WORKSPACE_ROUTES.application
			)
				return reply(404, { error: "Not found" });
			if (req.method === "GET" && req.url === WORKSPACE_ROUTES.workspace) return reply(200, workspace!.snapshot());
			if (req.method === "GET" && req.url === WORKSPACE_ROUTES.application)
				return reply(405, { error: "Use the application stream for state." });
			if (req.method === "GET")
				return reply(200, backlogSnapshot(backlog.store, backlog.repoName, Date.now(), backlog.session));
			if (req.method !== "POST" || req.headers["content-type"] !== "application/json")
				return reply(400, { error: "Use JSON" });
			let bytes = 0;
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				bytes += chunk.length;
				if (bytes > 262144) {
					reply(413, { error: "Request too large" });
					return;
				}
				chunks.push(chunk);
			}
			let input: unknown;
			try {
				input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				return reply(400, { error: "Invalid JSON" });
			}
			if (req.url === WORKSPACE_ROUTES.application) {
				if (!Value.Check(ApplicationCommandSchema, input)) return reply(400, { error: "Invalid application command" });
				if (input.sessionId !== backlog.session) return reply(409, { error: "Session changed" });
				const receipt = await workspace!.application!.execute(input);
				return reply(200, { receipt: redactValue(receipt) });
			}
			if (req.url === WORKSPACE_ROUTES.workspace) {
				if (!Value.Check(WorkspaceCommandSchema, input)) return reply(400, { error: "Invalid workspace command" });
				const receipt = await workspace!.execute(input);
				if (receipt.status === "accepted") notifyChanged();
				boardWritten();
				workspaceUpdates();
				return reply(200, { receipt });
			}
			const outcome = await applyBoardWrite(backlog.store, input, backlog.session);
			if (!outcome.ok) return reply(400, { error: outcome.error });
			notifyChanged();
			boardWritten();
			reply(200, outcome.result);
		};
		void handle().catch((error: unknown) =>
			reply(409, {
				// Application and agent commands fail with arbitrary text (provider, tool, git): redact it as the daemon does.
				error: error instanceof Error ? redactSecrets(error.message) : "Backlog change failed",
				...(error instanceof BacklogError && error.current ? { current: error.current } : {}),
				...(error instanceof TaskError && error.task ? { task: error.task } : {}),
			}),
		);
	});
	server.on("upgrade", (req, socket, head) => {
		// Node hands the socket over without its own error listener: a peer that resets must not end the session.
		socket.on("error", () => socket.destroy());
		if (
			req.url !== WORKSPACE_ROUTES.live ||
			!ownHost(req, origin) ||
			!ownOrigin(req, origin, true) ||
			sockets.clients.size >= 32
		) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		sockets.handleUpgrade(req, socket, head, (client) => {
			const timeout = setTimeout(() => client.terminate(), 5000);
			timeout.unref();
			client.on("error", () => client.terminate());
			client.on("close", () => {
				clearTimeout(timeout);
				authenticated.delete(client);
				leaveBoard(client);
				profilerIdle();
				applicationStreams.get(client)?.close();
				applicationStreams.delete(client);
			});
			client.on("message", (data, binary) => {
				if (authenticated.has(client)) return client.close(1008, "Updates only");
				const hello = readHello(data as Buffer, binary);
				if ("refusal" in hello) return client.close(1008, hello.refusal);
				const { token: supplied, cursor } = hello;
				if (!authorized(supplied)) return client.close(1008, "Reopen /web");
				clearTimeout(timeout);
				authenticated.add(client);
				try {
					joinBoard(client);
					sendWorkspace(client);
					void streamApplication(client, cursor).catch(() => client.terminate());
				} catch {
					client.terminate();
				}
			});
		});
	});
	// Other agent processes share SQLite; watch its revision without polling from each browser.
	const stopUpdates = sharedClock.subscribe(
		() => {
			if (!authenticated.size) return;
			try {
				workspaceUpdates();
				boards.tick();
			} catch {
				for (const socket of authenticated) socket.terminate();
			}
		},
		{ everyMs: 500 },
	);
	server.requestTimeout = 10000;
	server.headersTimeout = 10000;
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			stopUpdates();
			stopProfiler?.();
			unsubscribe?.();
			workspace?.close();
			sessionConfig?.close();
			sockets.close();
			reject(error);
		};
		server.once("error", onError);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", onError);
			resolve();
		});
	});
	server.unref();
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	let closed = false;
	return {
		url: `${origin}/#access=${token}`,
		isUp: () => !closed && server.listening,
		close: () =>
			new Promise<void>((resolve) => {
				closed = true;
				stopUpdates();
				boards.clear();
				stopProfiler?.();
				unsubscribe?.();
				workspace?.close();
				sessionConfig?.close();
				for (const socket of sockets.clients) socket.terminate();
				sockets.close();
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
