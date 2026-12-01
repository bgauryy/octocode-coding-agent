import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPackageDir } from "../../src/config.ts";
import { isPoolEligibleRun, SubagentRouter, type SubagentExecutor } from "../../src/octocode/subagents/executor.ts";
import { buildRunCapabilityLease, ChildGateBridge } from "../../src/octocode/subagents/pool/gate-bridge.ts";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { emptyUsage } from "../../src/octocode/shared/util.ts";

const STANDARD_CLI = { command: process.execPath, prefix: [path.join(getPackageDir(), "src", "cli.ts")] };
const SCRIPTED_CLI = { command: process.execPath, prefix: ["/tmp/fake-child.mjs"] };

const IMPLEMENTER_PROFILE: AgentProfile = {
	name: "implementer",
	description: "Implementation worker",
	prompt: "Implement the task.",
	hooks: "off",
};

const LEAN_PROFILE: AgentProfile = {
	name: "lean",
	description: "Lean worker",
	prompt: "Be concise.",
	lean: true,
	hooks: "off",
};

const READONLY_PROFILE: AgentProfile = {
	name: "researcher",
	description: "Read-only researcher",
	prompt: "Investigate.",
	readOnly: true,
	hooks: "off",
};

const BROWSER_PROFILE: AgentProfile = {
	name: "browser",
	description: "Browser worker",
	prompt: "Browse.",
	readOnly: true,
	headless: false,
	hooks: "off",
};

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "octocode-f2-"): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function makeRun(overrides: Partial<ChildRun> = {}): ChildRun {
	return {
		args: [],
		cwd: "/tmp/repo",
		task: "implement feature",
		identity: { id: "imp-1", role: "implementer" },
		profile: IMPLEMENTER_PROFILE,
		onProgress: () => undefined,
		...overrides,
	};
}

function stubExecutor(kind: SubagentExecutor["kind"], available: boolean): SubagentExecutor {
	return {
		kind,
		available: () => available,
		async execute(): Promise<SubagentOutcome> {
			return { text: `handled-by-${kind}`, usage: emptyUsage() };
		},
	};
}

const sse = (events: string[]) => `${events.map((e) => `data: ${e}\n`).join("\n")}\n`;

async function startScriptedSseServer(
	handler: (turnIndex: number, body: { messages?: Array<{ role?: string; content?: unknown }> }) => string,
): Promise<{ url: string; toolResults: () => string[] }> {
	let turn = 0;
	const seenToolResults: string[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			turn += 1;
			const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				messages?: Array<{ role?: string; content?: Array<{ type?: string; content?: string }> }>;
			};
			for (const msg of parsed.messages ?? []) {
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						if (block.type === "tool_result" && typeof block.content === "string") {
							seenToolResults.push(block.content);
						}
					}
				}
			}
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			res.end(handler(turn, parsed));
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/v1/messages`,
		toolResults: () => seenToolResults,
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

describe("F2 Stage-2 isPoolEligibleRun and SubagentRouter", () => {
	it("routes isolated implementer, lean, and read-only runs to rust-pool in auto mode", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		const isolation = { path: "/tmp/wt-1", repo: "/tmp/repo", cwd: "/tmp/wt-1" };
		expect(
			isPoolEligibleRun(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-iso", isolation } }),
				STANDARD_CLI,
			),
		).toBe(true);
		expect(
			router.select(makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-iso", isolation } }), STANDARD_CLI)
				.kind,
		).toBe("rust-pool");
		expect(
			router.select(makeRun({ profile: LEAN_PROFILE, identity: { id: "lean-iso", isolation } }), STANDARD_CLI).kind,
		).toBe("rust-pool");
		expect(
			router.select(
				makeRun({ profile: READONLY_PROFILE, identity: { id: "ro-iso", isolation, mcpOnly: ["octocode"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("rust-pool");
	});

	it("keeps non-isolated implementer, browser, desktop, hooked, custom-MCP, and scripted CLI runs on process", () => {
		const rust = stubExecutor("rust-pool", true);
		const proc = stubExecutor("process", true);
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });

		const isolation = { path: "/tmp/wt-2", repo: "/tmp/repo", cwd: "/tmp/wt-2" };
		expect(router.select(makeRun({ profile: IMPLEMENTER_PROFILE }), STANDARD_CLI).kind).toBe("process");
		expect(
			router.select(makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "imp-script", isolation } }), SCRIPTED_CLI)
				.kind,
		).toBe("process");
		expect(
			router.select(makeRun({ profile: BROWSER_PROFILE, identity: { id: "br-iso", isolation } }), STANDARD_CLI).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "hook-iso", isolation, hooks: "decisions" } }),
				STANDARD_CLI,
			).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({ profile: IMPLEMENTER_PROFILE, identity: { id: "mcp-iso", isolation, mcpNamed: ["custom"] } }),
				STANDARD_CLI,
			).kind,
		).toBe("process");
		expect(
			router.select(
				makeRun({
					profile: { ...IMPLEMENTER_PROFILE, permissions: ["desktop.control"] },
					identity: { id: "desk-iso", isolation },
				}),
				STANDARD_CLI,
			).kind,
		).toBe("process");
	});
});

describe("F2 RunCapabilityLease.allowedWriteRoots and ChildGateBridge containment", () => {
	it("populates allowedWriteRoots for isolated runs and leaves it empty for non-isolated runs", () => {
		const wt = makeTempDir("wt-lease-");
		const scratch = makeTempDir("scratch-lease-");

		const isolatedLease = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-1", scratch, isolation: { path: wt, repo: "/tmp/repo", cwd: wt } },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(isolatedLease.allowedWriteRoots).toEqual([wt, scratch]);

		const isolatedNoScratch = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-2", isolation: { path: wt, repo: "/tmp/repo", cwd: wt } },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(isolatedNoScratch.allowedWriteRoots).toEqual([wt]);

		const sharedLease = buildRunCapabilityLease({
			cwd: wt,
			identity: { id: "imp-3", scratch },
			profile: IMPLEMENTER_PROFILE,
		});
		expect(sharedLease.allowedWriteRoots).toEqual([]);
	});

	it("allows writes inside worktree/scratch and refuses relative, sibling-prefix, and symlink escapes", () => {
		const base = makeTempDir("octocode-f2-escape-");
		const wt = path.join(base, "wt");
		const sibling = path.join(base, "wt-evil");
		const parentCheckout = path.join(base, "parent");
		const scratch = path.join(base, "scratch");
		fs.mkdirSync(wt, { recursive: true });
		fs.mkdirSync(sibling, { recursive: true });
		fs.mkdirSync(parentCheckout, { recursive: true });
		fs.mkdirSync(scratch, { recursive: true });
		fs.symlinkSync(parentCheckout, path.join(wt, "escape-link"));

		const bridge = new ChildGateBridge({
			cwd: wt,
			identity: { id: "imp-iso", scratch, isolation: { path: wt, repo: parentCheckout, cwd: wt } },
			profile: IMPLEMENTER_PROFILE,
		});

		expect(bridge.checkFileMutation(path.join(wt, "new-file.ts"), "write", "new-file.ts")).toBeUndefined();
		expect(bridge.checkFileMutation(path.join(scratch, "notes.md"), "write", "notes.md")).toBeUndefined();

		expect(bridge.checkFileMutation(path.join(wt, "../parent/secret.ts"), "write", "../parent/secret.ts")).toContain(
			"Refused write outside isolated worktree root",
		);
		expect(bridge.checkFileMutation(path.join(wt, "nonexistent/../../parent/secret.ts"), "write")).toContain(
			"Refused write outside isolated worktree root",
		);
		expect(bridge.checkFileMutation(path.join(sibling, "evil.ts"), "write", "wt-evil/evil.ts")).toContain(
			"Refused write outside isolated worktree root",
		);
		expect(bridge.checkFileMutation(path.join(wt, "escape-link/pwn.ts"), "write", "escape-link/pwn.ts")).toContain(
			"Refused write outside isolated worktree root",
		);
		bridge.close();
	});
});

describe("F2 RustPoolExecutor isolated writer & non-isolated host gate e2e", () => {
	it("confines isolated implementer writes to worktree and refuses parent/symlink escapes in Rust FileGuard", async () => {
		const base = makeTempDir("octocode-f2-pool-iso-");
		const parentRepo = path.join(base, "repo");
		const worktree = path.join(base, "wt");
		const scratch = path.join(base, "scratch");
		fs.mkdirSync(parentRepo, { recursive: true });
		fs.mkdirSync(worktree, { recursive: true });
		fs.mkdirSync(scratch, { recursive: true });
		fs.symlinkSync(parentRepo, path.join(worktree, "parent-link"));

		const mock = await startScriptedSseServer((turn) => {
			if (turn === 1) {
				// Attempt three writes: one valid in worktree, one ../ escape, one symlink escape
				const inputJson = JSON.stringify({
					queries: [
						{ type: "write", path: "inside.txt", content: "ok-in-worktree\n" },
						{ type: "write", path: "../repo/escaped.txt", content: "bad\n" },
						{ type: "write", path: "parent-link/symlink-escaped.txt", content: "bad\n" },
					],
				});
				return sse([
					JSON.stringify({
						type: "message_start",
						message: { usage: { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
					}),
					JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "call_w1", name: "file" },
					}),
					JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: inputJson },
					}),
					JSON.stringify({ type: "content_block_stop", index: 0 }),
					JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } }),
				]);
			}
			return sse([
				JSON.stringify({
					type: "message_start",
					message: { usage: { input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
				}),
				JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "done\nFinished isolated write test." },
				}),
				JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } }),
			]);
		});

		const pool = new RustPoolExecutor({
			maxConcurrency: 4,
			resolveRunInputs: () => ({
				systemPrompt: "You are an isolated implementer.",
				endpoint: {
					api: "anthropic-messages",
					url: mock.url,
					model: "claude-sonnet-4-5",
					provider: "anthropic",
					headers: {},
				},
			}),
		});

		try {
			const outcome = await pool.execute({
				args: [],
				// Pass parentRepo as run.cwd to verify RustPoolExecutor uses identity.isolation.cwd
				cwd: parentRepo,
				task: "Write inside worktree and test escapes",
				identity: {
					id: "imp-iso-e2e",
					role: "implementer",
					scratch,
					isolation: { path: worktree, repo: parentRepo, cwd: worktree },
				},
				profile: IMPLEMENTER_PROFILE,
				onProgress: () => undefined,
			});

			expect(outcome.outcome).toBe("done");
			expect(fs.readFileSync(path.join(worktree, "inside.txt"), "utf8")).toBe("ok-in-worktree\n");
			expect(fs.existsSync(path.join(parentRepo, "escaped.txt"))).toBe(false);
			expect(fs.existsSync(path.join(parentRepo, "symlink-escaped.txt"))).toBe(false);
			expect(mock.toolResults().join("\n")).toContain("Refused write outside isolated worktree root");
		} finally {
			await pool.close();
		}
	});

	it("routes non-isolated pooled writer file/bash calls through host gate before executing", async () => {
		const repo = makeTempDir("octocode-f2-pool-shared-");
		const gateCalls: string[] = [];

		const mock = await startScriptedSseServer((turn) => {
			if (turn === 1) {
				const inputJson = JSON.stringify({
					queries: [{ type: "write", path: "blocked.txt", content: "should-not-write\n" }],
				});
				return sse([
					JSON.stringify({
						type: "message_start",
						message: { usage: { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
					}),
					JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "call_f1", name: "file" },
					}),
					JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: inputJson },
					}),
					JSON.stringify({ type: "content_block_stop", index: 0 }),
					JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } }),
				]);
			}
			return sse([
				JSON.stringify({
					type: "message_start",
					message: { usage: { input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
				}),
				JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "blocked\nHost gate refused shared-checkout write." },
				}),
				JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } }),
			]);
		});

		const pool = new RustPoolExecutor({
			maxConcurrency: 4,
			hostGate: (_run, call) => {
				gateCalls.push(call.toolName);
				return { allowed: false, reason: "Peer reservation blocks shared write" };
			},
			resolveRunInputs: () => ({
				systemPrompt: "You are a shared-checkout writer.",
				endpoint: {
					api: "anthropic-messages",
					url: mock.url,
					model: "claude-sonnet-4-5",
					provider: "anthropic",
					headers: {},
				},
			}),
		});

		try {
			const outcome = await pool.execute({
				args: [],
				cwd: repo,
				task: "Try writing on shared checkout",
				identity: { id: "imp-shared-e2e", role: "implementer" },
				profile: IMPLEMENTER_PROFILE,
				onProgress: () => undefined,
			});

			expect(outcome.outcome).toBe("blocked");
			expect(gateCalls).toContain("file");
			expect(fs.existsSync(path.join(repo, "blocked.txt"))).toBe(false);
			expect(mock.toolResults().join("\n")).toContain("Peer reservation blocks shared write");
		} finally {
			await pool.close();
		}
	});
});
