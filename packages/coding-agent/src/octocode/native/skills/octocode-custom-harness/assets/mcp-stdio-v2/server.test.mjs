import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createServer, measureText } from "./server.mjs";

const entry = fileURLToPath(new URL("./server.mjs", import.meta.url));

test("imported factory is inert and pre-aborted pure work refuses to run", async () => {
	const server = createServer();
	await server.close();
	const controller = new AbortController();
	controller.abort();
	assert.throws(
		() => measureText("example", controller.signal),
		(error) => error === controller.signal.reason,
	);
	assert.deepEqual(measureText("é🙂A", new AbortController().signal), { utf8Bytes: 7 });
	// This tiny synchronous operation cannot demonstrate cancellation during active work.
});

test("real stdio schemas, valid and invalid calls", { timeout: 10000 }, async (t) => {
	const client = new Client({ name: "starter-test", version: "1" });
	const transport = new StdioClientTransport({ command: process.execPath, args: [entry], stderr: "pipe" });
	let errors = "";
	transport.stderr.on("data", (chunk) => {
		errors += chunk;
	});
	t.after(() => client.close());
	await client.connect(transport);
	const { tools } = await client.listTools();
	assert.deepEqual(
		tools.map((tool) => tool.name),
		["measure_text"],
	);
	const tool = tools[0];
	assert.equal(tool.inputSchema.additionalProperties, false);
	assert.equal(tool.outputSchema.additionalProperties, false);
	assert.deepEqual(tool.outputSchema.required, ["utf8Bytes"]);
	assert.equal(tool.annotations.readOnlyHint, true);
	const call = (input) => client.callTool({ name: "measure_text", arguments: input });
	for (const [text, expected] of [
		["", 0],
		["é🙂A", 7],
		["界".repeat(4096), 12288],
	]) {
		const result = await call({ text });
		assert.equal(result.isError, undefined, JSON.stringify(result));
		assert.deepEqual(result.structuredContent, { utf8Bytes: expected });
		assert.deepEqual(result.content, [{ type: "text", text: `${expected} UTF-8 bytes` }]);
	}
	for (const input of [{}, { text: 7 }, { text: "x", extra: true }, { text: "x".repeat(4097) }]) {
		const result = await call(input);
		assert.equal(result.isError, true, "invalid input must fail at the runtime schema boundary");
	}
	assert.deepEqual((await call({ text: "still working" })).structuredContent, { utf8Bytes: 13 });
	await client.close();
	assert.equal(errors, "");
});

for (const method of ["initialize", "server/discover"]) {
	test(`${method}, tool listing and clean EOF`, { timeout: 5000 }, async (t) => {
		const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
		const closed = once(child, "close");
		const lines = createInterface({ input: child.stdout });
		let errors = "";
		child.stderr.on("data", (chunk) => {
			errors += chunk;
		});
		t.after(async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await closed;
			lines.close();
		});
		const modern = method === "server/discover";
		const _meta = {
			"io.modelcontextprotocol/protocolVersion": "2026-07-28",
			"io.modelcontextprotocol/clientInfo": { name: "modern-test", version: "1" },
			"io.modelcontextprotocol/clientCapabilities": {},
		};
		async function request(id, name, params) {
			const response = once(lines, "line", { signal: AbortSignal.timeout(3000) });
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: name, params })}\n`);
			const [line] = await response;
			return JSON.parse(line);
		}
		const reply = await request(
			1,
			method,
			modern
				? { _meta }
				: {
						protocolVersion: "2025-11-25",
						capabilities: {},
						clientInfo: { name: "legacy-test", version: "1" },
					},
		);
		assert.equal(reply.id, 1);
		if (!modern) assert.equal(reply.result.protocolVersion, "2025-11-25");
		const identity = modern ? reply.result._meta["io.modelcontextprotocol/serverInfo"] : reply.result.serverInfo;
		assert.equal(identity.name, "text-measure");
		if (modern) assert.ok(reply.result.supportedVersions.includes("2026-07-28"));
		assert.match(reply.result.instructions, /UTF-8/);
		if (!modern) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		const listed = await request(2, "tools/list", modern ? { _meta } : {});
		assert.deepEqual(
			listed.result.tools.map((tool) => tool.name),
			["measure_text"],
		);
		child.stdin.end();
		assert.deepEqual(await closed, [0, null]);
		assert.equal(errors, "");
	});
}

test("help exits without starting a protocol session", { timeout: 5000 }, async (t) => {
	const child = spawn(process.execPath, [entry, "--help"], { stdio: ["ignore", "pipe", "pipe"] });
	const closed = once(child, "close");
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closed;
	});
	let output = "";
	let errors = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		errors += chunk;
	});
	assert.deepEqual(await closed, [0, null]);
	assert.match(output, /^Usage: node server\.mjs/);
	assert.equal(errors, "");
});
