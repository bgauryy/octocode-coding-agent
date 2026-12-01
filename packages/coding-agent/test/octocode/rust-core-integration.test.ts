import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasRustCoreBinary, resolveRustCoreBinary } from "../../src/core/rust-core/binary.ts";
import { type RustAgentLoopEvent, RustCoreSessionClient } from "../../src/core/rust-core/client.ts";
import { loadSessionFile } from "../../src/core/session-manager/file-reader.ts";
import { SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-rust-e2e-"));
	tempDirs.push(dir);
	return dir;
}

async function startMockSseModelServer(): Promise<{ url: string; getHits: () => number }> {
	let hits = 0;
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			hits += 1;
			const raw = Buffer.concat(chunks).toString("utf8");
			const parsed = JSON.parse(raw) as {
				messages?: Array<{ content?: Array<{ type?: string }> }>;
			};
			const hasToolResult = Boolean(parsed.messages?.some((m) => m.content?.some((b) => b.type === "tool_result")));
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			if (hasToolResult) {
				res.end(
					[
						'data: {"type":"message_start","message":{"usage":{"input_tokens":64,"cache_read_input_tokens":48,"cache_creation_input_tokens":0}}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done\\nVerified workspace target in Rust."}}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":14}}',
						"",
						"",
					].join("\n"),
				);
			} else {
				res.end(
					[
						'data: {"type":"message_start","message":{"usage":{"input_tokens":32,"cache_read_input_tokens":0,"cache_creation_input_tokens":32}}}',
						"",
						'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_r1","name":"read"}}',
						"",
						'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"sample.ts\\"}"}}',
						"",
						'data: {"type":"content_block_stop","index":0}',
						"",
						'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}',
						"",
						"",
					].join("\n"),
				);
			}
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/v1/messages`,
		getHits: () => hits,
	};
}

afterEach(async () => {
	while (servers.length > 0) {
		const srv = servers.pop()!;
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Rust octocode-core <-> Node TUI & 100-agent pool e2e integration", () => {
	it("discovers the compiled octocode-core binary inside this repository", () => {
		expect(hasRustCoreBinary()).toBe(true);
		const bin = resolveRustCoreBinary();
		expect(bin).toBeDefined();
		expect(fs.existsSync(bin!)).toBe(true);
	});

	it("streams live AgentLoopEvents from `octocode-core rpc` to Node TUI and writes TS-readable v3 JSONL", async () => {
		const mock = await startMockSseModelServer();
		const dir = makeTempDir();
		fs.writeFileSync(path.join(dir, "sample.ts"), "export const rustCore = true;\n", "utf8");
		const sessionDir = path.join(dir, "sessions");

		const client = new RustCoreSessionClient({ shellConcurrency: 4 });
		const observed: RustAgentLoopEvent["type"][] = [];
		const unsubscribe = client.subscribe((ev) => {
			observed.push(ev.type);
		});

		try {
			const ready = await client.initSession({
				sessionId: "node-tui-session-01",
				cwd: dir,
				sessionDir,
				systemPrompt: "You are Octocode running on the Rust core.",
				endpoint: {
					api: "anthropic-messages",
					url: mock.url,
					model: "claude-sonnet-4-5",
					provider: "anthropic",
				},
				earlyStart: true,
			});

			const settled = await client.promptAndWait("Inspect sample.ts");
			expect(settled.error).toBeUndefined();
			expect(settled.turns).toBe(2);
			expect(settled.usage.totalTokens).toBeGreaterThan(0);

			expect(observed).toContain("agent_start");
			expect(observed).toContain("tool_call_early_start");
			expect(observed).toContain("tool_execution_start");
			expect(observed).toContain("tool_execution_end");
			expect(observed).toContain("message_update");
			expect(observed).toContain("agent_settled");

			// Prove TypeScript `loadSessionFile` decodes the Rust-written v3 `.jsonl` transcript natively!
			const loaded = loadSessionFile(ready.sessionFile);
			const header = loaded.entries[0] as { type: string; version?: number; id?: string };
			expect(header.type).toBe("session");
			expect(header.version).toBe(3);
			expect(header.id).toBe("node-tui-session-01");
			expect(loaded.entries.length).toBe(5); // header + user + assistant(tool_use) + toolResult + assistant(done)
		} finally {
			unsubscribe();
			await client.close();
		}
	});

	it("multiplexes 100 concurrent multi-turn subagents onto ONE `octocode-core pool` process", async () => {
		const mock = await startMockSseModelServer();
		const dir = makeTempDir();
		fs.writeFileSync(path.join(dir, "sample.ts"), "export const wave = 100;\n", "utf8");

		const rustPool = new RustPoolExecutor({
			maxConcurrency: 64,
			shellConcurrency: 8,
			resolveRunInputs: () => ({
				endpoint: {
					api: "anthropic-messages",
					url: mock.url,
					model: "claude-sonnet-4-5",
					provider: "anthropic",
					promptCacheKey: "node-rust-wave-100",
				},
				systemPrompt: "Shared researcher prefix.",
				maxRequests: 10,
			}),
		});
		const router = new SubagentRouter({ mode: "rust-pool", rustPool });
		const leanProfile: AgentProfile = {
			name: "researcher",
			description: "Lean researcher",
			source: "built-in",
			prompt: "Investigate.",
			readOnly: true,
			lean: true,
		};

		const spawnedPids = new Set<number>();
		try {
			const outcomes = await Promise.all(
				Array.from({ length: 100 }, (_, idx) => {
					const agentId = `pool-agent-${String(idx).padStart(3, "0")}`;
					const scratch = path.join(dir, "scratch", agentId);
					return router.execute({
						task: `Audit slice ${idx}`,
						args: [],
						cwd: dir,
						profile: leanProfile,
						identity: {
							id: agentId,
							runId: `run-${idx}`,
							role: "researcher",
							goal: `Slice ${idx}`,
							scratch,
						},
						onSpawn: (pid) => {
							spawnedPids.add(pid);
						},
						onProgress: () => undefined,
					});
				}),
			);

			expect(outcomes).toHaveLength(100);
			// All 100 concurrent subagents shared ONE warm `octocode-core pool` OS process!
			expect(spawnedPids.size).toBe(1);
			// 100 subagents * 2 SSE turns each = 200 requests
			expect(mock.getHits()).toBe(200);
			for (const out of outcomes) {
				expect(out.error).toBeUndefined();
				expect(out.outcome).toBe("done");
				expect(out.text).toContain("Verified workspace target in Rust.");
			}

			// Verify a pooled subagent's v3 `.jsonl` written by Rust loads cleanly in TS `loadSessionFile`
			const sampleDir = path.join(dir, "scratch", "pool-agent-000", "session");
			const files = fs.readdirSync(sampleDir).filter((f) => f.endsWith(".jsonl"));
			expect(files).toHaveLength(1);
			const loadedChild = loadSessionFile(path.join(sampleDir, files[0]));
			const childHeader = loadedChild.entries[0] as { type: string; version?: number; id?: string };
			expect(childHeader.type).toBe("session");
			expect(childHeader.version).toBe(3);
			expect(loadedChild.entries.length).toBe(6); // header + session_info(goal) + user + assistant + toolResult + assistant
		} finally {
			await router.close();
		}
	});
});
