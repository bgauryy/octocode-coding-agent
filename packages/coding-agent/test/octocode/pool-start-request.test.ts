import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { hardLimit } from "../../src/octocode/subagents/budget.ts";
import { writeForkedSession } from "../../src/octocode/subagents/context-fork.ts";
import { SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import type { RustStartRunRequest } from "../../src/octocode/subagents/pool/rust-pool-types.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { childSession } from "../../src/octocode/subagents/process/session.ts";
import { STAGGER_MAX_WAIT_MS } from "../../src/octocode/subagents/stagger.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";

// The runtime is a recording fake: it keeps each `start_run` and settles the run at once. The run host in front of it
// is the real one (the child's session on the scripted model), so the request is what a real run would send.
const fake = vi.hoisted(() => {
	const state = {
		emit: undefined as ((line: string | null) => void) | undefined,
		started: [] as RustStartRunRequest[],
	};
	class FakePool {
		onEvent(callback: (line: string | null) => void): void {
			state.emit = callback;
		}
		sendCommand(json: string): boolean {
			const cmd = JSON.parse(json) as { type: string; run?: RustStartRunRequest };
			if (cmd.type === "start_run" && cmd.run) {
				state.started.push(cmd.run);
				const { runId } = cmd.run;
				queueMicrotask(() =>
					state.emit?.(
						JSON.stringify({
							type: "run_settled",
							runId,
							text: "ok",
							outcome: "done",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
							requests: 1,
							exposed: false,
							cancelled: false,
						}),
					),
				);
			}
			return true;
		}
		shutdown(): void {}
	}
	return { state, FakePool };
});
vi.mock("../../src/core/rust-core/napi-bridge.ts", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	const addon = { NapiPoolHandle: fake.FakePool, listProcessDescendants: async () => [] };
	return {
		...actual,
		isRustCoreNapiAvailable: () => true,
		loadRustCoreNapi: () => addon,
		requireRustCoreNapi: () => addon,
	};
});

const prepared: PreparedChild[] = [];
afterEach(() => {
	for (const each of prepared.splice(0)) each.cleanup();
	fake.state.started.length = 0;
});

/** Runs one child through a router wired like a session and returns the first `start_run` the runtime got. */
async function startRequest(
	options: {
		identity?: Partial<PreparedChild["identity"]>;
		settings?: { limits?: unknown };
		before?: (run: ChildRun) => void;
	} = {},
): Promise<RustStartRunRequest> {
	fake.state.started.length = 0;
	const child = await prepareChild("implementer", "implementer");
	prepared.push(child);
	const { feature } = fauxModel();
	setCurrentSession("parent-session-example", child.fx.cwd);
	// A foreground child (its parent waits) is one the pool takes; a team child that takes mail is a process child.
	const run = childRunOf(child, { identity: { parentWaits: true, ...options.identity } });
	options.before?.(run);
	const router = new SubagentRouter({ mode: "auto", env: {}, runHostParent: () => hostParentOf(child, feature) });
	if (options.settings) router.configureSession(undefined, () => options.settings);
	try {
		await router.execute(run);
	} finally {
		await router.close();
	}
	const first = fake.state.started[0];
	if (!first) throw new Error("the runtime never got a start_run");
	return first;
}

describe("start_run carries what the child's run host built", () => {
	it("names the host as the model transport, the scripted model, a prompt, the product's tools as host tools, and the lease", async () => {
		const req = await startRequest();
		expect(req.modelTransport).toBe("host");
		expect(req.hostModel).toMatchObject({ provider: "faux", id: "faux-1" });
		expect(req.systemPrompt.trim().length).toBeGreaterThan(0);
		expect(req.tools.length).toBeGreaterThan(0);
		expect(req.tools.every((tool) => tool.runner === "host")).toBe(true);
		expect(req.tools.map((tool) => tool.name)).toContain("file");
		expect(req.lease).toMatchObject({ agentId: "child-example", hooks: "off" });
		expect(req.maxRequests).toBeGreaterThan(0);
	});

	it("sends the task last, after no history for a child that has no saved session", async () => {
		const req = await startRequest();
		expect(req.historyMessages ?? 0).toBe(0);
		const last = JSON.stringify(req.initialMessages.at(-1));
		expect(req.initialMessages.at(-1)?.role).toBe("user");
		expect(last).toContain("t1");
	});

	it("sends the saved conversation as it is, then the new task last", async () => {
		const earlier = [
			{
				role: "user" as const,
				content: [
					{ type: "text" as const, text: "first task" },
					{ type: "image" as const, data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 1_764_590_400_000,
			},
			{
				role: "assistant" as const,
				content: [
					{ type: "thinking" as const, thinking: "hm", thinkingSignature: "SIGNED" },
					{ type: "text" as const, text: "first answer" },
				],
				api: "anthropic-messages" as const,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: 1_764_590_401_000,
			},
		];
		const req = await startRequest({
			before: (run) => writeForkedSession(childSession(run.identity), run.cwd, "parent-1", earlier),
		});
		expect(req.historyMessages).toBe(earlier.length);
		expect(req.initialMessages.slice(0, earlier.length)).toEqual(earlier);
		expect(req.initialMessages.length).toBeGreaterThan(earlier.length);
		expect(req.initialMessages.at(-1)?.role).toBe("user");
	});

	it("sends a compaction summary as a user turn the model can read, not as a role the runtime skips", async () => {
		const req = await startRequest({
			before: (run) => {
				const file = writeForkedSession(childSession(run.identity), run.cwd, "parent-1", [
					{ role: "user", content: "old task", timestamp: 1_764_590_400_000 },
				]);
				const first = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n")[1] ?? "{}") as { id: string };
				const compaction = {
					type: "compaction",
					id: "cmp00001",
					parentId: first.id,
					timestamp: new Date(1_764_590_500_000).toISOString(),
					summary: "SUMMARY-OF-EARLIER-WORK",
					firstKeptEntryId: first.id,
					tokensBefore: 1000,
				};
				fs.appendFileSync(file, `${JSON.stringify(compaction)}\n`);
			},
		});
		const messages = req.initialMessages as { role: string; content?: unknown }[];
		expect(messages.every((m) => ["user", "assistant", "toolResult", "custom"].includes(m.role))).toBe(true);
		expect(JSON.stringify(messages)).toContain("SUMMARY-OF-EARLIER-WORK");
	});
});

describe("start_run carries the policy TS decides", () => {
	it("sends a compaction threshold inside the model's window, the same with or without empty session settings", async () => {
		const req = await startRequest();
		expect(req.autoCompactTokens).toBeGreaterThan(100_000);
		expect(req.autoCompactTokens).toBeLessThan(200_000);
		const emptySettings = await startRequest({ settings: {} });
		expect(emptySettings.autoCompactTokens).toBe(req.autoCompactTokens);
	});

	it("applies the session's limits.compaction.trigger through the router's session settings", async () => {
		const baseline = await startRequest();
		const limited = await startRequest({ settings: { limits: { compaction: { trigger: 60_000 } } } });
		expect(limited.autoCompactTokens).toBe(60_000);
		expect(limited.autoCompactTokens).toBeLessThan(baseline.autoCompactTokens!);
	});

	it("sends prefixStagger only for a run that staggers, with its cache lifetime and the wait limit", async () => {
		const staggering = await startRequest({
			identity: { staggers: true, cacheTtlMs: 300_000, promptCacheKey: "shard-1" },
		});
		expect(staggering.prefixStagger).toEqual({ ttlMs: 300_000, maxWaitMs: STAGGER_MAX_WAIT_MS });
		const plain = await startRequest({ identity: { staggers: false, cacheTtlMs: 300_000, promptCacheKey: "shard-1" } });
		expect(plain.prefixStagger).toBeUndefined();
		const noKey = await startRequest({ identity: { staggers: true, cacheTtlMs: 300_000, promptCacheKey: undefined } });
		expect(noKey.prefixStagger).toBeUndefined();
	});

	it("sends the hard limit as the stop, and 0 for a budget that is off", async () => {
		const capped = await startRequest({ identity: { maxRequests: 10 } });
		expect(capped.maxRequests).toBe(hardLimit(10));
		const off = await startRequest({ identity: { maxRequests: 0 } });
		expect(off.maxRequests).toBe(0);
	});

	it("sends the model-visible texts rendered from Markdown", async () => {
		const req = await startRequest({ identity: { maxRequests: 10 } });
		expect(req.texts?.budgetWrapUp).toBe(renderPrompt("notices/subagents/budget-wrap-up.md", { left: 2 }));
		expect(req.texts?.truncatedTurn).toBe(
			renderPrompt("notices/subagents/pool-truncated-turn.md", { name: "{tool}", stopReason: "{stopReason}" }),
		);
		expect(req.texts?.unknownTool).toBe(renderPrompt("notices/subagents/pool-unknown-tool.md", { name: "{tool}" }));
		expect(req.texts?.truncatedTurn).toContain("{tool}");
		expect(req.texts?.unknownTool).toContain("{tool}");
	});
});
