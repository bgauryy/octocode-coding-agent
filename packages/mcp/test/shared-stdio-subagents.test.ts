import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { LATEST_PROTOCOL_VERSION, McpAbortError } from "../src/client/index.ts";
import { createInMemoryTransportPair } from "../src/client/testing/index.ts";
import type { McpServerEntry } from "../src/config.ts";
import { callContext, detachCallContext, withCallContext } from "../src/elicitation-context.ts";
import type { McpContext } from "../src/host/types.ts";
import { closeHanded, handedCount } from "../src/handover.ts";
import { McpOAuthCredentialStore } from "../src/oauth.ts";
import type { McpServerPreset } from "../src/preset.ts";
import type { McpTransportFactory } from "../src/runtime.ts";
import { createMcpSessionScope } from "../src/session-scope.ts";
import { sharedStdioHubCount } from "../src/shared-stdio.ts";
import { InMemoryAuthStorageBackend } from "../../coding-agent/src/core/auth-storage.ts";
import { mcpHost } from "./mcp-host-fixture.ts";
import { tmp } from "../../coding-agent/test/octocode/helpers.ts";

interface FakeLaunch {
	entry: McpServerEntry;
	cwd: string;
	closed: boolean;
}

function createFakeLauncher() {
	const launches: FakeLaunch[] = [];
	const received = Promise.withResolvers<void>();
	const createTransport: McpTransportFactory = (entry, cwd) => {
		const pair = createInMemoryTransportPair();
		const launch: FakeLaunch = { entry, cwd, closed: false };
		launches.push(launch);
		pair.server.onClose(() => {
			launch.closed = true;
		});
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			if (message.method === "initialize") {
				void pair.server.send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: "shared-fake", version: "1" },
					},
				});
				return;
			}
			if (message.method === "tools/list") {
				void pair.server.send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [
							{
								name: "echo",
								description: "Echo input back.",
								inputSchema: { type: "object", properties: { tag: { type: "string" } } },
							},
						],
					},
				});
				return;
			}
			if (message.method === "tools/call") {
				const params = (message.params ?? {}) as { name?: string; arguments?: { tag?: string } };
				const tag = params.arguments?.tag ?? "none";
				if (tag === "pending") {
					received.resolve();
					return;
				}
				// Small staggered delay to ensure concurrent JSON-RPC calls overlap in flight.
				setTimeout(() => {
					void pair.server.send({
						jsonrpc: "2.0",
						id: message.id,
						result: { content: [{ type: "text", text: `reply:${tag}` }] },
					});
				}, 5);
			}
		});
		void pair.server.start();
		return pair.client;
	};
	return {
		launches,
		received: received.promise,
		get transportCount() {
			return launches.length;
		},
		get closedCount() {
			return launches.filter((l) => l.closed).length;
		},
		createTransport,
	};
}

const stdioEntry = (name = "shared_srv", env: Record<string, string> = { MODE: "a" }): McpServerEntry => ({
	name,
	source: "test",
	scope: "global",
	config: { command: "unused-stdio", env },
});

const hosts: ReturnType<typeof mcpHost>[] = [];
afterEach(async () => {
	await Promise.all(hosts.splice(0).map((host) => host.close()));
	await Promise.all(closeHanded());
});

function createProcessEnv(extraPresets: McpServerPreset[] = []) {
	const launcher = createFakeLauncher();
	const sharedOptions = {
		credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
		logPath: `${tmp()}/mcp.log`,
		createTransport: launcher.createTransport,
		presets: extraPresets,
	};
	const defaultCwd = tmp();
	const createSession = (
		opts: { servers?: McpServerEntry[]; cwd?: string; trusted?: boolean; presets?: McpServerPreset[] } = {},
	) => {
		const host = mcpHost({
			...sharedOptions,
			...(opts.presets ? { presets: opts.presets } : {}),
			cwd: opts.cwd ?? defaultCwd,
			servers: opts.servers ?? [stdioEntry()],
		});
		if (opts.trusted !== undefined) {
			host.ctx.isProjectTrusted = () => opts.trusted!;
		}
		hosts.push(host);
		return host;
	};
	return { launcher, createSession, defaultCwd };
}

describe("Shared stateless stdio MCP servers across in-process subagents", () => {
	it("shares one stdio transport across main + 4 concurrent subagents, multiplexes calls, isolates stop(), and closes on last release", async () => {
		const { launcher, createSession } = createProcessEnv();

		const main = createSession();
		await main.start();
		await main.prompt();
		expect(launcher.transportCount).toBe(1);

		const scopes = Array.from({ length: 4 }, () => createMcpSessionScope());
		const subagents = scopes.map((scope) => scope.run(() => createSession()));
		await Promise.all(
			subagents.map((sub, i) =>
				scopes[i].run(async () => {
					await sub.start();
					await sub.prompt();
				}),
			),
		);

		// Still only ONE underlying transport spawned across all 5 sessions.
		expect(launcher.transportCount).toBe(1);
		expect(launcher.closedCount).toBe(0);

		const allSessions = [main, ...subagents];
		for (const session of allSessions) {
			const conn = session.state.findServer("shared_srv")?.connection;
			expect(conn?.state).toBe("connected");
			expect(conn?.tools.map((t) => t.name)).toEqual(["echo"]);
		}

		// Execute concurrent tool calls from all 5 sessions and verify multiplexed replies.
		const toolName = [...main.tools.keys()].find((name) => name.endsWith("echo"))!;
		expect(toolName).toBeDefined();
		const replies = await Promise.all(
			allSessions.map((session, idx) =>
				idx === 0
					? session.call(toolName, { tag: `session-${idx}` })
					: scopes[idx - 1].run(() => session.call(toolName, { tag: `session-${idx}` })),
			),
		);
		for (let idx = 0; idx < allSessions.length; idx++) {
			expect(replies[idx]?.content?.[0]).toMatchObject({ type: "text", text: `reply:session-${idx}` });
		}

		// Stopping one subagent's lease stops ONLY that subagent, leaving main and siblings connected.
		const sub0Conn = subagents[0].state.findServer("shared_srv")?.connection;
		await scopes[0].run(() => sub0Conn!.stop());
		expect(sub0Conn?.isStopped).toBe(true);
		expect(sub0Conn?.state).toBe("disconnected");
		expect(sub0Conn?.tools).toEqual([]);
		expect(main.state.findServer("shared_srv")?.connection?.state).toBe("connected");
		expect(subagents[1].state.findServer("shared_srv")?.connection?.state).toBe("connected");
		expect(launcher.closedCount).toBe(0);

		// Reconnecting the stopped subagent re-attaches without spawning a second transport.
		await scopes[0].run(() => sub0Conn!.reconnect());
		expect(sub0Conn?.isStopped).toBe(false);
		expect(sub0Conn?.state).toBe("connected");
		expect(sub0Conn?.tools.map((t) => t.name)).toEqual(["echo"]);
		expect(launcher.transportCount).toBe(1);

		// Closing all 4 subagents leaves main connected and working.
		await Promise.all(subagents.map((sub, i) => scopes[i].run(() => sub.close())));
		expect(launcher.closedCount).toBe(0);
		expect(main.state.findServer("shared_srv")?.connection?.state).toBe("connected");
		const afterSubsReply = await main.call(toolName, { tag: "main-after-subs" });
		expect(afterSubsReply?.content?.[0]).toMatchObject({ type: "text", text: "reply:main-after-subs" });

		// Closing main (the last active lease) closes the single underlying transport.
		await main.close();
		expect(launcher.closedCount).toBe(1);
		expect(sharedStdioHubCount()).toBe(0);
	});

	it.each(["stop", "close"] as const)("cancels only the departing lease's pending requests on %s", async (action) => {
		const { launcher, createSession } = createProcessEnv();
		const main = createSession();
		await main.start();
		await main.prompt();
		const scope = createMcpSessionScope();
		const sub = scope.run(() => createSession());
		await scope.run(async () => {
			await sub.start();
			await sub.prompt();
		});
		const conn = sub.state.findServer("shared_srv")!.connection!;
		const pending = conn.callTool("echo", { tag: "pending" }, { timeoutMs: 1000 }).catch((err: Error) => err);
		await launcher.received;
		const sibling = main.state.findServer("shared_srv")!.connection!.callTool("echo", { tag: "main" }, {});
		await conn[action]();
		expect(await pending).toBeInstanceOf(McpAbortError);
		expect((await sibling).content[0]).toMatchObject({ text: "reply:main" });
		expect(launcher.closedCount).toBe(0);
		if (action === "stop") {
			await conn.reconnect();
			expect((await conn.callTool("echo", { tag: "again" }, {})).content[0]).toMatchObject({ text: "reply:again" });
		}
	});

	it("shares a single restart across concurrent agents and client waits", async () => {
		const { launcher, createSession } = createProcessEnv();
		const main = createSession();
		await main.start();
		await main.prompt();
		const scope = createMcpSessionScope();
		const sub = scope.run(() => createSession());
		await scope.run(async () => {
			await sub.start();
			await sub.prompt();
		});
		const a = main.state.findServer("shared_srv")!.connection!;
		const b = sub.state.findServer("shared_srv")!.connection!;
		await Promise.all([a.stop(), b.stop()]);
		const restart = Promise.all([a.reconnect(), b.reconnect()]);
		const clients = await Promise.all(Array.from({ length: 100 }, (_, i) => (i % 2 ? a : b).getClient()));
		await restart;
		expect(launcher.transportCount).toBe(2);
		expect(new Set(clients).size).toBe(1);
		expect(clients[0].connectionState).toBe("connected");

		// A stopped sibling still holds a lease, but no one needs a new server.
		await Promise.all([a.stop(), b.stop()]);
		await Promise.all([a.reconnect(), a.close()]);
		expect(launcher.transportCount).toBe(2);
		expect(launcher.closedCount).toBe(2);
	});

	it("does not launch a queued restart after the last agent stops", async () => {
		const { launcher, createSession } = createProcessEnv();
		const main = createSession();
		await main.start();
		await main.prompt();
		const conn = main.state.findServer("shared_srv")!.connection!;
		await Promise.allSettled([conn.reconnect(), conn.stop()]);
		expect(launcher.transportCount).toBe(1);
		expect(conn.isStopped).toBe(true);
		expect(launcher.closedCount).toBe(1);
	});

	it("stopping while the previous transport closes prevents a replacement opening", async () => {
		const { launcher, createSession } = createProcessEnv();
		const main = createSession();
		await main.start();
		await main.prompt();
		const conn = main.state.findServer("shared_srv")!.connection!;
		const first = await conn.getClient();
		let stopping: Promise<void> | undefined;
		first.onClose(() => {
			stopping = conn.stop();
		});
		await expect(conn.reconnect()).rejects.toMatchObject({ name: "AbortError" });
		expect(stopping).toBeDefined();
		await stopping;
		expect(launcher.transportCount).toBe(1);
		expect(conn.isStopped).toBe(true);
		await conn.reconnect();
		expect(launcher.transportCount).toBe(2);
		expect(conn.state).toBe("connected");
	});

	it("does NOT share transports when cwd, projectTrusted, or preset.dispose differs", async () => {
		// 1. Different cwd
		{
			const { launcher, createSession } = createProcessEnv();
			const a = createSession({ cwd: tmp() });
			const b = createSession({ cwd: tmp() });
			await Promise.all([a.start(), b.start()]);
			await Promise.all([a.prompt(), b.prompt()]);
			expect(launcher.transportCount).toBe(2);
			await Promise.all([a.close(), b.close()]);
			expect(launcher.closedCount).toBe(2);
		}

		// 2. Different projectTrusted
		{
			const { launcher, createSession } = createProcessEnv();
			const trusted = createSession({ trusted: true });
			const untrusted = createSession({ trusted: false });
			await Promise.all([trusted.start(), untrusted.start()]);
			await Promise.all([trusted.prompt(), untrusted.prompt()]);
			expect(launcher.transportCount).toBe(2);
			await Promise.all([trusted.close(), untrusted.close()]);
			expect(launcher.closedCount).toBe(2);
		}

		// 3. Preset with dispose (stateful/session-owned preset)
		{
			let disposeCalls = 0;
			const statefulPreset: McpServerPreset = {
				name: "stateful_srv",
				dispose: () => {
					disposeCalls++;
				},
			};
			const { launcher, createSession } = createProcessEnv([statefulPreset]);
			const entry = stdioEntry("stateful_srv");
			const a = createSession({ servers: [entry] });
			const scope = createMcpSessionScope();
			const b = scope.run(() => createSession({ servers: [entry] }));
			await Promise.all([
				(async () => {
					await a.start();
					await a.prompt();
				})(),
				scope.run(async () => {
					await b.start();
					await b.prompt();
				}),
			]);
			expect(launcher.transportCount).toBe(2);
			await Promise.all([a.close(), scope.run(() => b.close())]);
			expect(launcher.closedCount).toBe(2);
			expect(disposeCalls).toBe(2);
		}
	});

	it("isolates main session handover from in-process subagent start and shutdown", async () => {
		const { launcher, createSession } = createProcessEnv();

		// Main session starts and then switches via /new -> connection is held in handover.
		const main1 = createSession();
		await main1.start();
		await main1.prompt();
		const handedConn = main1.state.findServer("shared_srv")?.connection;
		expect(handedConn?.state).toBe("connected");
		expect(launcher.transportCount).toBe(1);

		await main1.fire("session_shutdown", { type: "session_shutdown", reason: "new" }, main1.ctx);
		expect(handedCount()).toBe(1);
		expect(launcher.closedCount).toBe(0);

		// An in-process subagent starts and shuts down while main's connection is handed over.
		const subScope = createMcpSessionScope();
		const sub = subScope.run(() => createSession());
		await subScope.run(async () => {
			await sub.start();
			await sub.prompt();
		});
		// Subagent MUST NOT have stolen or cleared main's handed connection.
		expect(handedCount()).toBe(1);
		// Subagent shares the live hub rather than spawning a second transport.
		expect(launcher.transportCount).toBe(1);

		await subScope.run(() => sub.close());
		// Subagent shutdown MUST NOT close or clear main's handed connection.
		expect(handedCount()).toBe(1);
		expect(launcher.closedCount).toBe(0);

		// Next main session starts and adopts the handed connection cleanly.
		const main2 = createSession();
		await main2.start();
		await main2.prompt();
		expect(handedCount()).toBe(0);
		expect(launcher.transportCount).toBe(1);
		expect(main2.state.findServer("shared_srv")?.connection).toBe(handedConn);
		expect(main2.state.findServer("shared_srv")?.connection?.state).toBe("connected");

		const toolName = [...main2.tools.keys()].find((name) => name.endsWith("echo"))!;
		const reply = await main2.call(toolName, { tag: "after-handover" });
		expect(reply?.content?.[0]).toMatchObject({ type: "text", text: "reply:after-handover" });

		// Quitting the final main session closes the underlying transport cleanly.
		await main2.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, main2.ctx);
		expect(handedCount()).toBe(0);
		expect(launcher.closedCount).toBe(1);
		expect(sharedStdioHubCount()).toBe(0);
	});

	it("isolates concurrent withCallContext chains on the same underlying connection", async () => {
		const sharedConnection = {};
		const ctxA = { cwd: "/tmp/a" } as unknown as McpContext;
		const ctxB = { cwd: "/tmp/b" } as unknown as McpContext;

		let releaseA!: () => void;
		let releaseB!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		const gateB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});

		let enteredA!: () => void;
		let enteredB!: () => void;
		const bothEntered = Promise.all([
			new Promise<void>((resolve) => {
				enteredA = resolve;
			}),
			new Promise<void>((resolve) => {
				enteredB = resolve;
			}),
		]);

		let seenABefore: McpContext | undefined;
		let seenBBefore: McpContext | undefined;
		let seenBAfterAFinished: McpContext | undefined;
		let signalBAbortedAfterAFinished: boolean | undefined;

		const runA = withCallContext(sharedConnection, ctxA, async () => {
			enteredA();
			await gateA;
			seenABefore = callContext(sharedConnection)?.ctx;
		});

		const runB = withCallContext(sharedConnection, ctxB, async () => {
			enteredB();
			await gateB;
			const active = callContext(sharedConnection);
			seenBBefore = active?.ctx;
			seenBAfterAFinished = active?.ctx;
			signalBAbortedAfterAFinished = active?.signal.aborted;
		});

		await bothEntered;
		// Let A finish while B is still in flight; A must see ctxA and must not abort or erase B's context.
		releaseA();
		await runA;

		releaseB();
		await runB;

		expect(seenABefore).toBe(ctxA);
		expect(seenBBefore).toBe(ctxB);
		expect(seenBAfterAFinished).toBe(ctxB);
		expect(signalBAbortedAfterAFinished).toBe(false);
		expect(callContext(sharedConnection)).toBeUndefined();
	});

	it("avoids tearing down a healthy multi-lease shared hub on reconnect(), but reconnects when sole active lease", async () => {
		const { launcher, createSession } = createProcessEnv();

		const main = createSession();
		await main.start();
		await main.prompt();

		const subScope = createMcpSessionScope();
		const sub = subScope.run(() => createSession());
		await subScope.run(async () => {
			await sub.start();
			await sub.prompt();
		});

		expect(launcher.transportCount).toBe(1);
		expect(launcher.closedCount).toBe(0);

		const mainConn = main.state.findServer("shared_srv")!.connection!;
		const subConn = sub.state.findServer("shared_srv")!.connection!;

		// Calling reconnect() on one lease while another healthy lease is active re-notifies without tearing down the hub.
		await subScope.run(() => subConn.reconnect());
		expect(launcher.transportCount).toBe(1);
		expect(launcher.closedCount).toBe(0);
		expect(mainConn.state).toBe("connected");
		expect(subConn.state).toBe("connected");
		expect(subConn.tools.map((t) => t.name)).toEqual(["echo"]);

		// Once sibling lease is stopped, main is the sole healthy lease -> reconnect() tears down and respawns the transport.
		await subScope.run(() => subConn.stop());
		await mainConn.reconnect();
		expect(launcher.transportCount).toBe(2);
		expect(launcher.closedCount).toBe(1);
		expect(mainConn.state).toBe("connected");

		await Promise.all([subScope.run(() => sub.close()), main.close()]);
		expect(launcher.closedCount).toBe(2);
		expect(sharedStdioHubCount()).toBe(0);
	});

	it("stops the underlying transport when the last healthy lease stops, and restarts it on reconnect or a new subagent lease", async () => {
		const { launcher, createSession } = createProcessEnv();

		const main = createSession();
		await main.start();
		await main.prompt();
		const mainConn = main.state.findServer("shared_srv")!.connection!;
		expect(launcher.transportCount).toBe(1);
		expect(launcher.closedCount).toBe(0);

		// Sole lease stop() actually stops the underlying stdio process.
		await mainConn.stop();
		expect(launcher.closedCount).toBe(1);
		expect(mainConn.state).toBe("disconnected");
		expect(mainConn.isStopped).toBe(true);

		// A fresh subagent lease acquired while main is stopped starts the hub cleanly without unstopping main.
		const subScope = createMcpSessionScope();
		const sub = subScope.run(() => createSession());
		await subScope.run(async () => {
			await sub.start();
			await sub.prompt();
		});
		expect(launcher.transportCount).toBe(2);
		expect(mainConn.isStopped).toBe(true);
		expect(mainConn.tools).toEqual([]);
		await subScope.run(() => sub.close());
		expect(launcher.closedCount).toBe(2);

		// Stop main again when sole lease -> stop + reconnect spawns a fresh transport each cycle.
		await mainConn.reconnect();
		expect(launcher.transportCount).toBe(3);
		expect(mainConn.state).toBe("connected");
		await mainConn.stop();
		expect(launcher.closedCount).toBe(3);
		await mainConn.reconnect();
		expect(launcher.transportCount).toBe(4);
		expect(mainConn.state).toBe("connected");

		await main.close();
		expect(launcher.closedCount).toBe(4);
		expect(sharedStdioHubCount()).toBe(0);
	});

	it("stops the underlying transport on release() when only stopped leases remain, and avoids stale AsyncLocalStorage elicitation capture", async () => {
		const { launcher, createSession } = createProcessEnv();

		const main = createSession();
		const subScope = createMcpSessionScope();
		const sub = subScope.run(() => createSession());
		await Promise.all([
			(async () => {
				await main.start();
				await main.prompt();
			})(),
			subScope.run(async () => {
				await sub.start();
				await sub.prompt();
			}),
		]);
		expect(launcher.transportCount).toBe(1);
		expect(launcher.closedCount).toBe(0);

		// Subagent stops its lease while main remains healthy -> underlying stays up.
		const subConn = sub.state.findServer("shared_srv")!.connection!;
		await subScope.run(() => subConn.stop());
		expect(launcher.closedCount).toBe(0);

		// Main closes its healthy lease while only stopped subagent lease remains -> underlying stops immediately.
		await main.close();
		expect(launcher.closedCount).toBe(1);
		await subScope.run(() => sub.close());
		expect(sharedStdioHubCount()).toBe(0);

		// Verify persistent EventEmitter (simulating ChildProcess.stdout spawned inside session A's withCallContext)
		// never attributes a later session B's elicitation to session A's aborted call context.
		const sharedConn = {};
		const ctxA = { cwd: "/tmp/session-a" } as unknown as McpContext;
		const ctxB = { cwd: "/tmp/session-b" } as unknown as McpContext;
		let stdout!: EventEmitter;
		let seenFromListener: { ctx: McpContext; aborted: boolean } | undefined;

		await withCallContext(sharedConn, ctxA, async () => {
			// Even WITHOUT detachCallContext, an ended call's aborted signal is ignored; WITH detachCallContext,
			// the emitter never captures ctxA in the first place.
			stdout = detachCallContext(() => new EventEmitter());
			stdout.on("data", () => {
				const active = callContext(sharedConn);
				if (active) seenFromListener = { ctx: active.ctx, aborted: active.signal.aborted };
			});
		});

		await withCallContext(sharedConn, ctxB, async () => {
			stdout.emit("data", "elicitation/create");
		});
		expect(seenFromListener).toEqual({ ctx: ctxB, aborted: false });
	});

	it("aborts an unfinished reconnect immediately on stop() and close() without hanging opChain", async () => {
		const { launcher, defaultCwd } = createProcessEnv();
		let hangRelaunch = false;
		const hangTransport: McpTransportFactory = (entry, cwd, log) => {
			if (!hangRelaunch) return launcher.createTransport(entry, cwd, log);
			const pair = createInMemoryTransportPair();
			void pair.server.start();
			return pair.client;
		};
		const host = mcpHost({
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			logPath: `${defaultCwd}/mcp.log`,
			cwd: defaultCwd,
			servers: [stdioEntry("hang_srv")],
			createTransport: hangTransport,
		});
		hosts.push(host);
		await host.start();
		await host.prompt();
		const conn = host.state.findServer("hang_srv")!.connection!;
		expect(conn.state).toBe("connected");

		hangRelaunch = true;
		const pendingReconnect = conn.reconnect();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(conn.state).toBe("connecting");

		// stop() while reconnect is hung must abort opening immediately instead of deadlocking opChain.
		await conn.stop();
		await pendingReconnect.catch(() => undefined);
		expect(conn.state).toBe("disconnected");

		// Start another hung reconnect and close the host: teardown must finish immediately.
		const pendingReconnect2 = conn.reconnect();
		await new Promise((resolve) => setTimeout(resolve, 20));
		await host.close();
		await pendingReconnect2.catch(() => undefined);
		expect(sharedStdioHubCount()).toBe(0);
	});
});
