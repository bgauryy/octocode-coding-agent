import { getEventListeners } from "node:events";
import { get as httpGet } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient, StreamableHttpTransport } from "../../src/client/index.ts";
import { type ServedCall, type ServedTool, serveTools, type ToolServer } from "../../src/server/tool-server.ts";

const servers: ToolServer[] = [];
const clients: McpClient[] = [];

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.close()));
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

const READ: ServedTool = {
	name: "read",
	description: "Read a file",
	inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

/** A server whose calls the test answers by hand, and an MCP client connected to it with its token. */
async function connected(tools: ServedTool[] = [READ], headers?: Record<string, string>) {
	const calls: Array<ServedCall & { answer(text: string): void }> = [];
	let listed = tools;
	const server = await serveTools({
		name: "octocode",
		version: "1.0.0",
		tools: () => listed,
		call: (call) =>
			new Promise((resolve, reject) => {
				calls.push({ ...call, answer: (text) => resolve({ content: [{ type: "text", text }] }) });
				call.signal.addEventListener("abort", () => reject(call.signal.reason), { once: true });
			}),
	});
	servers.push(server);
	const client = new McpClient({ name: "scripted-client", version: "1.0.0" });
	clients.push(client);
	await client.connect(
		new StreamableHttpTransport({
			url: server.url,
			headers: headers ?? { ...server.headers },
			reconnect: { maxRetries: 0 },
		}),
	);
	return { server, client, calls, relist: (next: ServedTool[]) => (listed = next) };
}

const until = async (check: () => boolean) => {
	for (let tries = 0; tries < 200 && !check(); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(check()).toBe(true);
};

describe("the MCP tool server", () => {
	it("lists the host's tools and hands each call to the host, which answers it", async () => {
		const { client, calls } = await connected();
		expect((await client.listTools()).map((tool) => [tool.name, tool.description])).toEqual([["read", "Read a file"]]);
		const pending = client.callTool("read", { path: "src/app.ts" });
		await until(() => calls.length === 1);
		expect(calls[0]).toMatchObject({ name: "read", arguments: { path: "src/app.ts" } });
		calls[0].answer("export const answer = 42;");
		expect(await pending).toEqual({ content: [{ type: "text", text: "export const answer = 42;" }] });
	});

	it("answers an unknown tool and a failing host with an error result, never running anything", async () => {
		const server = await serveTools({
			name: "octocode",
			version: "1.0.0",
			tools: () => [READ],
			call: async () => {
				throw new Error("the gate refused it");
			},
		});
		servers.push(server);
		const client = new McpClient({ name: "scripted-client", version: "1.0.0" });
		clients.push(client);
		await client.connect(new StreamableHttpTransport({ url: server.url, headers: { ...server.headers } }));
		expect(await client.callTool("write", {})).toMatchObject({
			isError: true,
			content: [{ text: "Unknown tool: write" }],
		});
		expect(await client.callTool("read", { path: "x" })).toMatchObject({
			isError: true,
			content: [{ text: "the gate refused it" }],
		});
	});

	it("tells a connected client when the tool list changes", async () => {
		const { server, client, relist } = await connected();
		let changed = 0;
		client.onNotification("notifications/tools/list_changed", () => changed++);
		// The client opens its notification stream after the handshake; announce until it is there.
		relist([READ, { name: "write", inputSchema: { type: "object" } }]);
		await until(() => {
			server.toolsChanged();
			return changed > 0;
		});
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["read", "write"]);
	});

	it("aborts the host's call when the client cancels it", async () => {
		const { client, calls } = await connected();
		const controller = new AbortController();
		const pending = client.callTool("read", { path: "big" }, { signal: controller.signal });
		await until(() => calls.length === 1);
		controller.abort(new Error("user pressed Esc"));
		await expect(pending).rejects.toThrow();
		await until(() => calls[0].signal.aborted);
	});

	it("admits only its own token, on its own loopback host name, from no foreign web page", async () => {
		const { server } = await connected();
		const initialize = (headers: Record<string, string>) =>
			fetch(server.url, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } },
				}),
			});
		expect((await initialize({})).status).toBe(401);
		expect((await initialize({ authorization: "Bearer wrong" })).status).toBe(401);
		expect((await initialize({ ...server.headers, origin: "http://evil.example" })).status).toBe(403);
		const ok = await initialize({ ...server.headers });
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({
			result: { protocolVersion: "2025-06-18", serverInfo: { name: "octocode" } },
		});
		expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
	});

	it("ends calls in flight when it closes", async () => {
		const { server, client, calls } = await connected();
		const pending = client.callTool("read", { path: "x" });
		await until(() => calls.length === 1);
		await server.close();
		await until(() => calls[0].signal.aborted);
		await expect(pending).rejects.toThrow();
	});

	it("isolates concurrent calls sharing the same JSON-RPC id across sessions", async () => {
		const { server, calls } = await connected();
		const postJson = (body: unknown, sessionId?: string) =>
			fetch(server.url, {
				method: "POST",
				headers: {
					...server.headers,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					...(sessionId ? { "mcp-session-id": sessionId } : {}),
				},
				body: JSON.stringify(body),
			});
		const openSession = async () => {
			const res = await postJson({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "peer", version: "1.0.0" } },
			});
			expect(res.status).toBe(200);
			const id = res.headers.get("mcp-session-id");
			expect(id).toBeTruthy();
			return id!;
		};

		const sessionA = await openSession();
		const sessionB = await openSession();

		// Both clients call tools/call concurrently with id: 1.
		const pendingA = postJson(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "a.ts" } } },
			sessionA,
		);
		await until(() => calls.length === 1);
		const pendingB = postJson(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "b.ts" } } },
			sessionB,
		);
		await until(() => calls.length === 2);

		const callA = calls.find((c) => c.arguments.path === "a.ts")!;
		const callB = calls.find((c) => c.arguments.path === "b.ts")!;

		// Session A cancels id: 1 — only callA should abort, never callB.
		const cancelA = await postJson(
			{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
			sessionA,
		);
		expect(cancelA.status).toBe(202);
		await until(() => callA.signal.aborted);
		expect(callB.signal.aborted).toBe(false);

		callB.answer("contents-b");
		const [textA, textB] = await Promise.all([pendingA.then((r) => r.text()), pendingB.then((r) => r.text())]);
		expect(textA).toContain('"isError":true');
		expect(textB).toContain("contents-b");

		// Also verify one session finishing id: 2 does not delete the other session's id: 2 controller.
		const pendingA2 = postJson(
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { path: "a2.ts" } } },
			sessionA,
		);
		const pendingB2 = postJson(
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { path: "b2.ts" } } },
			sessionB,
		);
		await until(() => calls.length === 4);
		const callA2 = calls.find((c) => c.arguments.path === "a2.ts")!;
		const callB2 = calls.find((c) => c.arguments.path === "b2.ts")!;

		callA2.answer("contents-a2");
		expect(await pendingA2.then((r) => r.text())).toContain("contents-a2");

		// Session B's id: 2 must still be cancellable after Session A's id: 2 finished.
		await postJson({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }, sessionB);
		await until(() => callB2.signal.aborted);
		await pendingB2.then((r) => r.text());
	});

	it("removes the server lifetime abort listener when a GET notification stream closes", async () => {
		const server = await serveTools({
			name: "octocode",
			version: "1.0.0",
			tools: () => [READ],
			call: async () => ({ content: [] }),
		});
		servers.push(server);
		const init = await fetch(server.url, {
			method: "POST",
			headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sse", version: "1.0.0" } },
			}),
		});
		const sessionId = init.headers.get("mcp-session-id")!;
		expect(sessionId).toBeTruthy();

		let lifetimeSignal: AbortSignal | undefined;
		const originalAdd = AbortSignal.prototype.addEventListener;
		const capture = (signal: AbortSignal) => {
			lifetimeSignal ??= signal;
		};
		const spy = vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (
			this: AbortSignal,
			...args: Parameters<AbortSignal["addEventListener"]>
		) {
			if (args[0] === "abort") capture(this);
			return originalAdd.apply(this, args);
		});

		const openAndCloseStream = () =>
			new Promise<void>((resolve, reject) => {
				const req = httpGet(
					server.url,
					{
						headers: {
							...server.headers,
							"mcp-session-id": sessionId,
							accept: "text/event-stream",
						},
					},
					(res) => {
						expect(res.statusCode).toBe(200);
						if (lifetimeSignal) expect(getEventListeners(lifetimeSignal, "abort").length).toBeGreaterThanOrEqual(1);
						res.once("close", () => resolve());
						res.destroy();
					},
				);
				req.once("error", (err) => {
					if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
					else reject(err);
				});
			});

		try {
			await openAndCloseStream();
		} finally {
			spy.mockRestore();
		}
		expect(lifetimeSignal).toBeDefined();

		for (let i = 0; i < 5; i++) {
			await openAndCloseStream();
		}
		await until(() => getEventListeners(lifetimeSignal!, "abort").length === 0);
	});

	it("rejects missing or unknown mcp-session-id headers with 404 on non-initialize requests", async () => {
		const { server } = await connected();
		const post = (body: unknown, sessionId?: string) =>
			fetch(server.url, {
				method: "POST",
				headers: {
					...server.headers,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
				},
				body: JSON.stringify(body),
			});

		// Missing mcp-session-id on non-initialize POSTs (requests and notifications) -> 404
		expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
		expect(
			(await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { path: "x" } } }))
				.status,
		).toBe(404);
		expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(404);

		// Unknown mcp-session-id -> 404
		expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "missing-session")).status).toBe(404);

		// Missing or unknown mcp-session-id on GET / DELETE -> 404
		expect(
			(await fetch(server.url, { method: "GET", headers: { ...server.headers, accept: "text/event-stream" } })).status,
		).toBe(404);
		expect((await fetch(server.url, { method: "DELETE", headers: { ...server.headers } })).status).toBe(404);

		// Initialize creates a valid session, which succeeds until DELETE removes it
		const initRes = await post({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1.0.0" } },
		});
		expect(initRes.status).toBe(200);
		const sessionId = initRes.headers.get("mcp-session-id")!;
		expect((await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId)).status).toBe(200);

		expect(
			(await fetch(server.url, { method: "DELETE", headers: { ...server.headers, "mcp-session-id": sessionId } }))
				.status,
		).toBe(200);

		// After DELETE, neither the old sessionId nor omitting the header may bypass session validation
		expect((await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, sessionId)).status).toBe(404);
		expect((await post({ jsonrpc: "2.0", id: 4, method: "tools/list" })).status).toBe(404);
	});
});
