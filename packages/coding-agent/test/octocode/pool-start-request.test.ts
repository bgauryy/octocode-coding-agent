import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import { writeCacheFacts } from "../../src/octocode/subagents/pool/cache-facts.ts";
import type { RustCacheFacts } from "../../src/octocode/subagents/pool/rust-pool-types.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { childSession } from "../../src/octocode/subagents/process/session.ts";
import { STAGGER_MAX_WAIT_MS } from "../../src/octocode/subagents/stagger.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";

/** What a `start_run` of a child's agent carries (the fields these tests read). */
interface StartRun {
	runId: string;
	lane?: string;
	lease: { agentId: string };
	modelTransport?: unknown;
	hostModel: { provider: string; id: string };
	hostTurns?: { input: unknown[]; toolExecution?: string };
	endpoint: { promptCacheKey?: string; cacheRetention?: string };
	cache?: { lifetimeMs?: number; prior?: RustCacheFacts };
	prefixStagger?: { ttlMs: number; maxWaitMs: number };
	texts?: { truncatedTurn?: string; unknownTool?: string };
}

// The runtime is a recording fake: it keeps each `start_run` and settles the run at once. The child in front of it is
// the real one (its session on the scripted model, running its own agent), so the request is what a real run would send.
const fake = vi.hoisted(() => {
	const state = {
		emit: undefined as ((line: string | null) => void) | undefined,
		started: [] as StartRun[],
	};
	class FakePool {
		onEvent(callback: (line: string | null) => void): void {
			state.emit = callback;
		}
		sendCommand(json: string): boolean {
			const cmd = JSON.parse(json) as { type: string; run?: StartRun };
			if (cmd.type === "start_run" && cmd.run) {
				state.started.push(cmd.run);
				const { runId } = cmd.run;
				queueMicrotask(() =>
					state.emit?.(
						JSON.stringify({
							type: "run_settled",
							runId,
							text: "ok",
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
	// The pool is the fake; the model planner and the file guard (the child's tools build one) are the real addon's.
	const real = (
		actual.loadRustCoreNapi as () => { modelPlan: (kind: string, facts: string) => string; FileGuardHandle: unknown }
	)();
	const addon = {
		NapiPoolHandle: fake.FakePool,
		listProcessDescendants: async () => [],
		modelPlan: real.modelPlan.bind(real),
		FileGuardHandle: real.FileGuardHandle,
	};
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
		before?: (run: ChildRun) => void;
	} = {},
): Promise<StartRun> {
	fake.state.started.length = 0;
	const child = await prepareChild("implementer", "implementer");
	prepared.push(child);
	const { feature } = fauxModel();
	setCurrentSession("parent-session-example", child.fx.cwd);
	// A foreground child (its parent waits) is one the pool takes; a team child that takes mail is a process child.
	const run = childRunOf(child, { identity: { parentWaits: true, ...options.identity } });
	options.before?.(run);
	const router = new SubagentRouter({ mode: "auto", env: {}, runHostParent: () => hostParentOf(child, feature) });
	try {
		await router.execute(run);
	} finally {
		await router.close();
	}
	const first = fake.state.started[0];
	if (!first) throw new Error("the runtime never got a start_run");
	return first;
}

describe("start_run carries what the child's own run needs", () => {
	it("names the scripted model, the subagent lane and the lease, and says nothing of who runs a tool or streams the model", async () => {
		const req = await startRequest();
		// Every run is host-backed: the old per-run choice of tool runner and model transport is gone from the wire.
		expect(req.modelTransport).toBeUndefined();
		expect(req.hostModel).toMatchObject({ provider: "faux", id: "faux-1" });
		expect(req.lease).toMatchObject({ agentId: "child-example" });
		// The child's runs take a permit of the one subagent limit: a main-session run is the one with no `lane` set.
		expect(req.lane).not.toBe("main");
	});

	it("names the child's model to the runtime by the host's own model and sends no wire protocol or url: the session sends every request", async () => {
		const req = await startRequest();
		expect(req.hostModel).toMatchObject({
			provider: expect.any(String),
			id: expect.any(String),
			api: expect.any(String),
		});
		expect(req.endpoint).not.toHaveProperty("api");
		expect(req.endpoint).not.toHaveProperty("url");
	});

	it("leaves the conversation, the prompt and the tools to the child's session: the runtime is sent none of them", async () => {
		const req = await startRequest();
		for (const field of ["systemPrompt", "initialMessages", "historyMessages", "tools"])
			expect(req).not.toHaveProperty(field);
		// The agent drives the turns over the ports, in parallel tool batches as the main session's runs do.
		expect(req.hostTurns).toMatchObject({ toolExecution: "parallel" });
		// The run starts from the task (and what `before_agent_start` handlers added to it), which the host commits itself.
		expect(JSON.stringify(req.hostTurns?.input)).toContain("t1");
	});

	it("sends the child's cache ledger its lifetime and, for a resumed child, the facts its earlier run saved", async () => {
		const fresh = await startRequest({ identity: { promptCacheKey: "shard-1" } });
		expect(fresh.endpoint.promptCacheKey).toBe("shard-1");
		expect(fresh.cache?.lifetimeMs).toBeGreaterThan(0);
		expect(fresh.cache?.prior).toBeUndefined();

		const saved: RustCacheFacts = {
			provider: "faux",
			model: "faux-1",
			cacheKey: "shard-1",
			lifetimeMs: 300_000,
			requestAtMs: 1_000_000,
			promptTokens: 4_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 4_000,
			requests: 1,
			reportedCache: true,
		};
		const resumed = await startRequest({
			identity: { promptCacheKey: "shard-1" },
			before: (run) => writeCacheFacts(childSession(run.identity), saved),
		});
		expect(resumed.cache?.prior).toEqual(saved);
	});
});

describe("start_run carries the policy TS decides", () => {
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

	it("sends the runtime no request limit, whatever the run's budget: the limit is TypeScript's RequestBudget alone", async () => {
		for (const maxRequests of [10, 0, undefined])
			expect(await startRequest({ identity: { maxRequests } })).not.toHaveProperty("maxRequests");
	});

	it("sends the model-visible texts rendered from Markdown", async () => {
		const req = await startRequest({ identity: { maxRequests: 10 } });
		// The runtime adds no budget note of its own: the steer at the soft limit and the final request are TypeScript's.
		expect(req.texts).not.toHaveProperty("budgetWrapUp");
		expect(req.texts?.truncatedTurn).toBe(
			renderPrompt("notices/subagents/pool-truncated-turn.md", { name: "{tool}", stopReason: "{stopReason}" }),
		);
		expect(req.texts?.unknownTool).toBe(renderPrompt("notices/subagents/pool-unknown-tool.md", { name: "{tool}" }));
		expect(req.texts?.truncatedTurn).toContain("{tool}");
		expect(req.texts?.unknownTool).toContain("{tool}");
	});
});
