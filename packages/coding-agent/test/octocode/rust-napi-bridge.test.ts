import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import { isRustCoreNapiAvailable, loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";

const addon = loadRustCoreNapi();
describe("rust napi bridge loading", () => {
	it("caches the addon and agrees with availability", () => {
		expect(loadRustCoreNapi()).toBe(addon);
		expect(isRustCoreNapiAvailable()).toBe(addon !== undefined);
	});
});

describe.runIf(Boolean(addon))("rust napi addon in-process", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "napi-bridge-")));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("reports a version", () => {
		expect(addon?.version()).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("FileGuardHandle enforces read-before-write", () => {
		const file = path.join(dir, "a.txt");
		fs.writeFileSync(file, "hello\n");
		const guard = new (addon?.FileGuardHandle ?? Object)(dir) as NonNullable<
			typeof addon
		>["FileGuardHandle"]["prototype"];
		expect(guard.readerName).toBe("read");
		expect(() => guard.inspectMutation(file, "write")).toThrow(/not read/);
		guard.recordRead(file);
		const inspection = guard.inspectMutation(file, "write");
		expect(inspection.exists).toBe(true);
		expect(inspection.stale).toBe(false);
		fs.writeFileSync(file, "changed content\n");
		expect(() => guard.inspectMutation(file, "write")).toThrow(/changed on disk/);
		expect(guard.inspectMutation(path.join(dir, "new.txt"), "write").exists).toBe(false);
		const badMode: unknown = "bogus";
		expect(() => (guard.inspectMutation as (p: string, m: unknown) => unknown)(file, badMode)).toThrow(
			/unknown mutation mode/,
		);
	});

	it("SqliteMuxHandle writes, queries and closes", () => {
		const mux = new (addon?.SqliteMuxHandle ?? Object)(path.join(dir, "mux.db")) as NonNullable<
			typeof addon
		>["SqliteMuxHandle"]["prototype"];
		const row = (agentId: string, tokens: number) => ({
			agentId,
			runId: "r1",
			role: "worker",
			status: "running",
			phase: "requesting",
			requests: 2,
			totalTokens: tokens,
			updatedAtMs: 1000,
		});
		mux.write([row("b", 5), row("a", 7)], [{ runId: "r1", agentId: "a", kind: "start", detail: "", createdAtMs: 1 }]);
		mux.write([row("a", 9)]);
		const rows = mux.listPresence();
		expect(rows.map((r: { agentId: string; totalTokens: number }) => [r.agentId, r.totalTokens])).toEqual([
			["a", 9],
			["b", 5],
		]);
		mux.close();
		expect(() => mux.listPresence()).toThrow(/closed/);
	});

	it("NapiPoolHandle answers ping and shuts down", () => {
		const pool = new (addon?.NapiPoolHandle ?? Object)(4, 2) as NonNullable<
			typeof addon
		>["NapiPoolHandle"]["prototype"];
		expect(pool.maxConcurrency).toBe(4);
		expect(pool.sendCommand(JSON.stringify({ type: "ping", id: "p1" }))).toBe(true);
		const events = pool.drainEvents().map((e: string) => JSON.parse(e));
		expect(events).toEqual([{ type: "pong", id: "p1", activeRuns: 0 }]);
		pool.shutdown();
		expect(pool.sendCommand(JSON.stringify({ type: "shutdown" }))).toBe(false);
	});
});

const sse = (events: string[]) => `${events.map((e) => `data: ${e}\n`).join("\n")}\n`;

describe.runIf(Boolean(addon))("RustPoolExecutor in-process transport", () => {
	let dir: string;
	let server: http.Server | undefined;
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "napi-pool-")));
	});
	afterEach(async () => {
		if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("runs a multi-turn subagent through NapiPoolHandle", async () => {
		fs.writeFileSync(path.join(dir, "sample.ts"), "export const inProcess = true;\n");
		let hits = 0;
		server = http.createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				hits += 1;
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
					messages?: Array<{ content?: Array<{ type?: string }> }>;
				};
				const hasToolResult = body.messages?.some((m) => m.content?.some((b) => b.type === "tool_result"));
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					hasToolResult
						? sse([
								'{"type":"message_start","message":{"usage":{"input_tokens":8,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
								'{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done\\nin-process ok"}}',
								'{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
							])
						: sse([
								'{"type":"message_start","message":{"usage":{"input_tokens":8,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
								'{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"read"}}',
								'{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"sample.ts\\"}"}}',
								'{"type":"content_block_stop","index":0}',
								'{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}',
							]),
				);
			});
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
		const { port } = server.address() as AddressInfo;

		const pool = new RustPoolExecutor({
			maxConcurrency: 2,
			resolveRunInputs: () => ({
				endpoint: {
					api: "anthropic-messages",
					url: `http://127.0.0.1:${port}/v1/messages`,
					model: "claude-sonnet-4-5",
					provider: "anthropic",
				},
				systemPrompt: "In-process researcher.",
				maxRequests: 10,
			}),
		});
		expect(pool.available()).toBe(true);
		const pids: number[] = [];
		try {
			const outcome = await pool.execute({
				task: "Inspect sample.ts",
				args: [],
				cwd: dir,
				profile: { name: "researcher", description: "d", source: "built-in", prompt: "p", readOnly: true, lean: true },
				identity: {
					id: "napi-agent",
					runId: "napi-run",
					role: "researcher",
					goal: "g",
					scratch: path.join(dir, "scratch"),
				},
				onSpawn: (pid: number) => pids.push(pid),
				onProgress: () => undefined,
			} as never);
			expect(outcome.error).toBeUndefined();
			expect(outcome.outcome).toBe("done");
			expect(outcome.text).toContain("in-process ok");
			expect(hits).toBe(2);
			expect(pids).toEqual([process.pid]);
		} finally {
			await pool.close();
		}
	});
});
