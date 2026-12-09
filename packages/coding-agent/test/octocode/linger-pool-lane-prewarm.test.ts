import type { Context, SimpleStreamOptions } from "@octocodeai/octocode-ai";
import fs from "node:fs";
import path from "node:path";
import { type CachePreferenceLayer, mergeCachePreferences } from "@octocodeai/octocode-ai/utils/cache-policy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as NativeConfig from "../../src/config.ts";
import { defaultSubagentRouter } from "../../src/octocode/subagents/executor.ts";
import { Slots } from "../../src/octocode/subagents/slots.ts";
import { discardEarlySummary, startEarlySummary } from "../../src/octocode/compaction/early-summary.ts";
import { writeSummary } from "../../src/octocode/compaction/summary.ts";
import { registerAgentTool } from "../../src/octocode/subagents/tool.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { asSetup, fakeCtx, fakePermission, fakeHost, meteredBilling } from "./fake-host.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), "subagent-fake-host.cjs");
const savedArgv = process.argv[1];
const savedEnv = { ...process.env };

vi.mock("../../src/config.ts", async (original) => ({
	...(await original<typeof NativeConfig>()),
	getCliInvocation: () => ({ command: process.execPath, prefix: [process.argv[1]] }),
}));

beforeAll(() => {
	const root = tmp("octocode-agent-linger-asks-");
	resetOctocodeEnv();
	Object.assign(process.env, {
		OCTOCODE_HOME: path.join(root, "home"),
		OCTOCODE_AGENT_DB: path.join(root, "team.sqlite"),
	});
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.copyFileSync(FIXTURE, path.join(bin, "octocode"));
	process.argv[1] = path.join(bin, "octocode");
});

afterAll(() => {
	process.argv[1] = savedArgv!;
	process.env = savedEnv;
});

function setup() {
	const cwd = tmp();
	const f = fakeHost();
	const team = new Team(f.api);
	const control = registerAgentTool(f.api, { profiles: () => new Map(), team, permission: fakePermission("full") });
	const ctx = fakeCtx({ cwd });
	Object.assign(ctx, {
		model: { provider: "faux", id: "model" },
		modelRegistry: {
			...meteredBilling,
			getAvailable: () => [],
			find: () => undefined,
			getCachePolicy: (_model: unknown, settings: readonly CachePreferenceLayer[] = []) =>
				mergeCachePreferences(settings),
		},
	});
	team.start(ctx);
	const reports = () => f.sent.map((entry) => String(entry.message.content)).filter((text) => text.includes("LINGER"));
	const start = async (task: string) =>
		(
			await f.tools
				.get("agent")
				.execute("call-1", { task, goal: "linger test", background: true }, undefined, undefined, ctx)
		).details.id as string;
	const finish = async () => {
		await control.stopAll();
		team.stop();
	};
	return { cwd, team, control, ctx, reports, start, finish };
}

describe("resuming a lingering subagent that dispatches to the pool", () => {
	it("takes its slot from the pool lane, not the process lane", async () => {
		process.env.OCTOCODE_SUBAGENT_LINGER_SECONDS = "60";
		const t = setup();
		const lanes: Slots[] = [];
		const real = Slots.prototype.tryTake;
		const take = vi.spyOn(Slots.prototype, "tryTake").mockImplementation(function (this: Slots, ...args) {
			lanes.push(this);
			return real.apply(this, args);
		});
		const pooled = vi.spyOn(defaultSubagentRouter(), "willDispatchToPool").mockReturnValue(false);
		try {
			const id = await t.start("linger pooled");
			await t.control.settle();
			const spawnLane = lanes.at(-1);
			pooled.mockReturnValue(true);
			await t.team.send(id, "again", { replyRequired: false });
			expect(lanes.at(-1)).toBeDefined();
			expect(lanes.at(-1)).not.toBe(spawnLane);
			await t.control.settle();
		} finally {
			take.mockRestore();
			pooled.mockRestore();
			delete process.env.OCTOCODE_SUBAGENT_LINGER_SECONDS;
			await t.finish();
		}
	}, 30_000);
});

const sumModel = {
	provider: "p",
	id: "m",
	api: "anthropic-messages",
	maxTokens: 10_000,
	contextWindow: 200_000,
	reasoning: true,
};
const at = 1_700_000_000_000;
const ask = { role: "user", content: [{ type: "text", text: "fix the parser in src/a.ts" }], timestamp: at };
const call = {
	role: "assistant",
	content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } }],
	timestamp: at,
};
const result = {
	role: "toolResult",
	toolCallId: "c1",
	toolName: "read",
	content: [{ type: "text", text: "file body".repeat(4_000) }],
	isError: false,
	timestamp: at,
};
const sumEntry = (id: string, ...messages: unknown[]) => ({ sourceEntry: { id, type: "message" }, messages });
const entries = [sumEntry("e1", ask), sumEntry("e2", call), sumEntry("e3", result)];
const usage = {
	input: 100,
	output: 50,
	cacheRead: 9_000,
	cacheWrite: 10,
	totalTokens: 9_160,
	cost: { input: 0.1, output: 0.1, cacheRead: 0.01, cacheWrite: 0.01, total: 0.22 },
};

function summarySetup(replyAfter?: Promise<void>) {
	const calls: Array<{ context: Context; options: SimpleStreamOptions }> = [];
	const recordedUsage: unknown[] = [];
	const notes: string[] = [];
	const api = asSetup({
		getThinkingLevel: () => "high",
		createUsageRecorder: () => (message: unknown) => recordedUsage.push(message),
		getActiveTools: () => [],
		getHiddenDeclarations: () => [],
		getSettings: () => ({}),
		appendEntry: (_type: string, data: { kind: string; reason: string }) => notes.push(`${data.kind}: ${data.reason}`),
	}) as never;
	const ctx = {
		model: sumModel,
		modelRegistry: {
			getCachePolicy: () => ({ options: { cacheRetention: "short", instructionCacheRetention: "long" } }),
			streamSimple: (_model: unknown, context: Context, options: SimpleStreamOptions) => {
				calls.push({ context, options });
				const number = calls.length;
				return {
					result: async () => {
						await replyAfter;
						return {
							role: "assistant",
							provider: sumModel.provider,
							model: sumModel.id,
							api: sumModel.api,
							content: [{ type: "text", text: `## Goal\nsummary ${number}` }],
							stopReason: "stop",
							usage,
							timestamp: at,
						};
					},
				};
			},
		},
		sessionManager: {
			getSessionId: () => "sid-1",
			getHeader: () => null,
			getSessionFile: () => undefined,
			getBranch: () => [],
			buildSessionProjection: () => ({ entries, messages: entries.flatMap((item) => item.messages) }),
		},
		hasUI: false,
		ui: { notify: () => undefined },
	} as never;
	const preparation = {
		firstKeptEntryId: "e3",
		tokensBefore: 150_000,
		messagesToSummarize: [ask, call, result],
		turnPrefixMessages: [],
		isSplitTurn: false,
		fileOps: { read: new Set(["src/a.ts"]), written: new Set<string>(), edited: new Set<string>() },
		settings: { reserveTokens: 10_000 },
	};
	const early = new AbortController();
	const prewarm = { type: "session_compact_prewarm", preparation, branchEntries: [], signal: early.signal } as never;
	const compaction = (overrides: Record<string, unknown> = {}) =>
		({
			type: "session_before_compact",
			preparation,
			branchEntries: [],
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
			...overrides,
		}) as never;
	return { calls, recordedUsage, notes, api, ctx, preparation, early, prewarm, compaction };
}

describe("early summary prewarm", () => {
	it("discarding the early summary cancels its request", () => {
		const { calls, api, ctx, prewarm } = summarySetup();
		startEarlySummary(api, prewarm, ctx, false);
		const signal = calls[0].options.signal;
		expect(signal?.aborted).toBe(false);
		discardEarlySummary((ctx as { sessionManager: object }).sessionManager, "test", () => undefined);
		expect(signal?.aborted).toBe(true);
	});

	it("an item compaction without a focus reuses the early summary", async () => {
		const { calls, api, ctx, prewarm, compaction } = summarySetup();
		startEarlySummary(api, prewarm, ctx, false);
		await writeSummary(api, compaction({ reason: "manual", requestedBy: "item" }), ctx);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.signal?.aborted).toBe(false);
	});
});
