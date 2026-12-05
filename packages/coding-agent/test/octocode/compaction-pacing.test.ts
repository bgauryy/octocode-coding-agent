import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../src/core/compaction/index.ts";
import {
	contextTokens,
	needsDownshiftCompaction,
	toolDefinitionChars,
} from "../../src/octocode/compaction/context-size.ts";
import { CompactionPacing, THRASH_MESSAGE } from "../../src/octocode/compaction/pacing-state.ts";
import { compacted, RECOVERY_BAND, THRASH_STREAK, THRASH_TURNS, tripped } from "./compaction-pacing-helpers.ts";
import { COMPACTION_NOTE_TYPE } from "../../src/octocode/compaction/record.ts";
import { registerCompaction } from "../../src/octocode/compaction/register.ts";
import { reserveTokensFor } from "../../src/octocode/shared/tokens.ts";
import { CHARS_PER_TOKEN } from "@octocodeai/octocode-ai/utils/estimate";
import { asSetup } from "./fake-host.ts";

describe("thrash breaker", () => {
	const refill = (breaker: CompactionPacing, turns: number) => {
		for (let i = 0; i < turns; i++) breaker.turnEnded();
	};

	it(`trips after ${THRASH_STREAK} compactions in a row that each came within ${THRASH_TURNS} turns of the previous one`, () => {
		const breaker = new CompactionPacing();
		compacted(breaker);
		for (let i = 0; i < THRASH_STREAK; i++) {
			expect(tripped(breaker)).toBe(false);
			refill(breaker, THRASH_TURNS);
			compacted(breaker);
		}
		refill(breaker, 1);
		expect(tripped(breaker)).toBe(true);
		// Room to breathe: more turns than the window is not a refill.
		refill(breaker, THRASH_TURNS);
		expect(tripped(breaker)).toBe(false);
	});

	it("starts over after a slow refill, a manual compaction or a new session", () => {
		const breaker = new CompactionPacing();
		compacted(breaker);
		for (let i = 0; i < THRASH_STREAK; i++) {
			refill(breaker, 1);
			compacted(breaker);
		}
		compacted(breaker, true);
		refill(breaker, 1);
		expect(tripped(breaker)).toBe(false);
		for (let i = 0; i < THRASH_STREAK; i++) {
			refill(breaker, 1);
			compacted(breaker);
		}
		breaker.reset();
		expect(tripped(breaker)).toBe(false);
		refill(breaker, THRASH_TURNS + 1);
		compacted(breaker);
		refill(breaker, 1);
		expect(tripped(breaker)).toBe(false);
	});
});

describe("recovery band", () => {
	it(`counts a compaction as recovered only when the context ends at or below ${RECOVERY_BAND} of the trigger`, () => {
		// A 200 000 window with a 16 384 reserve compacts at 180 000: the band ends at 144 000.
		const after = (contextTokens?: number) =>
			new CompactionPacing().record(
				{ kind: "compacted", manual: false, item: false },
				{ contextWindow: 200_000, settings: { reserveTokens: 16_384 }, contextTokens },
			).recovered;
		expect(after(143_000)).toBe(true);
		expect(after(144_000)).toBe(true);
		expect(after(145_000)).toBe(false);
		expect(after(undefined)).toBe(true);
	});

	it("refuses the next automatic compaction right after one that left the context above the band", () => {
		const breaker = new CompactionPacing();
		compacted(breaker, false, false, false);
		expect(tripped(breaker)).toBe(true);
		breaker.turnEnded();
		expect(tripped(breaker)).toBe(true);
		for (let i = 0; i < THRASH_TURNS; i++) breaker.turnEnded();
		expect(tripped(breaker)).toBe(false);
	});

	it("never refuses an overflow compaction for a poor recovery", () => {
		const breaker = new CompactionPacing();
		compacted(breaker, false, false, false);
		expect(tripped(breaker, true)).toBe(false);
		expect(tripped(breaker)).toBe(true);
	});

	it("does not refuse after a recovered compaction, and a manual or later recovered one clears the refusal", () => {
		const breaker = new CompactionPacing();
		compacted(breaker, false, false, true);
		expect(tripped(breaker)).toBe(false);
		compacted(breaker, false, false, false);
		compacted(breaker, false, false, true);
		expect(tripped(breaker)).toBe(false);
		compacted(breaker, false, false, false);
		compacted(breaker, true, false, false);
		expect(tripped(breaker)).toBe(false);
	});
});

describe("downshift compaction", () => {
	it("compacts only when the context does not fit a smaller window less the reply room", () => {
		const big = { contextWindow: 1_000_000 };
		const small = { contextWindow: 200_000 };
		expect(needsDownshiftCompaction(big, small, 190_000, 16_384)).toBe(true);
		expect(needsDownshiftCompaction(big, small, 150_000, 16_384)).toBe(false);
		expect(needsDownshiftCompaction(small, big, 190_000, 16_384)).toBe(false);
		expect(needsDownshiftCompaction(undefined, small, 190_000, 16_384)).toBe(false);
		expect(needsDownshiftCompaction(big, small, null, 16_384)).toBe(false);
	});

	it("estimates the context when Octocode has no count (after a compaction, until the next reply)", () => {
		const projection = { entries: [{ messages: [{ role: "user", content: "x".repeat(400_000), timestamp: 0 }] }] };
		const ctx = (tokens: number | null) => ({
			getContextUsage: () => ({ tokens, contextWindow: 1_000_000, percent: null }),
			getSystemPrompt: () => "y".repeat(4_000),
			sessionManager: { buildSessionProjection: () => projection },
		});
		expect(contextTokens(ctx(42) as never)).toBe(42);
		expect(contextTokens(ctx(null) as never)).toBe(
			Math.ceil(4_000 / CHARS_PER_TOKEN) + Math.ceil(400_000 / CHARS_PER_TOKEN),
		);
		expect(contextTokens(ctx(null) as never, 3_000)).toBe(
			Math.ceil(7_000 / CHARS_PER_TOKEN) + Math.ceil(400_000 / CHARS_PER_TOKEN),
		);
		expect(contextTokens(ctx(42) as never, 3_000)).toBe(42);
		expect(
			needsDownshiftCompaction(
				{ contextWindow: 1_000_000 },
				{ contextWindow: 100_000 },
				contextTokens(ctx(null) as never),
				16_384,
			),
		).toBe(true);
	});
});

describe("context estimate without a count", () => {
	it("does not count the system prompt and tool definitions twice when the transcript holds them", () => {
		const system = {
			role: "system",
			content: "",
			sections: { base: "b".repeat(3_000) },
			toolsAdded: [{ name: "read", description: "d".repeat(600), parameters: {} }],
			timestamp: 0,
		};
		const user = { role: "user", content: "x".repeat(300), timestamp: 0 };
		const ctx = {
			getContextUsage: () => undefined,
			getSystemPrompt: () => "y".repeat(3_000),
			sessionManager: { buildSessionProjection: () => ({ entries: [{ messages: [system, user] }] }) },
		};
		const held = estimateTokens(system as never) + estimateTokens(user as never);
		expect(contextTokens(ctx as never, 5_000)).toBe(held);
	});
});

describe("tool definitions in the estimate", () => {
	const tool = (name: string) => ({
		name,
		description: `does ${name}`,
		parameters: { type: "object", properties: { q: { type: "string" } } },
		promptGuidelines: ["be careful"],
		exposure: "direct",
		sourceInfo: {},
	});
	it("serializes only the active tools", () => {
		const api = asSetup({ getActiveTools: () => ["a"], getAllTools: () => [tool("a"), tool("b")] });
		const { name, description, parameters, promptGuidelines } = tool("a");
		expect(toolDefinitionChars(api as never)).toBe(
			JSON.stringify({ name, description, parameters, promptGuidelines }).length,
		);
		expect(toolDefinitionChars(asSetup({ getActiveTools: () => [], getAllTools: () => [tool("a")] }) as never)).toBe(0);
	});
	it("counts as zero when Octocode cannot list them", () => {
		expect(
			toolDefinitionChars({
				tools: {
					getActive: () => {
						throw new Error("gone");
					},
					getAll: () => [],
				},
			}),
		).toBe(0);
	});
	it("shares one characters-per-token constant with the restore budget", () => {
		// Without a model: the densest family measured (Claude, 2.5 characters per token).
		expect(CHARS_PER_TOKEN).toBe(2.5);
	});
});

describe("pacing wired into the session", () => {
	function session(tokens: number | null, tools: unknown[] = []) {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const notes: Array<{ customType: string; data: unknown }> = [];
		const api = asSetup({
			on: (name: string, handler: never) => {
				handlers.set(name, handler);
				return undefined;
			},
			appendEntry: (customType: string, data: unknown) => notes.push({ customType, data }),
			getSettings: () => ({ compaction: { reserveTokens: 10_000 } }),
			getThinkingLevel: () => "off",
			getActiveTools: () => tools.map((t) => (t as { name: string }).name),
			getAllTools: () => tools,
			sendMessage: vi.fn(),
		});
		registerCompaction(api, { restore: vi.fn(), forget: vi.fn(), record: vi.fn() } as never);
		const ctx = {
			cwd: "/w",
			hasUI: true,
			ui: { notify: vi.fn() },
			abort: vi.fn(),
			failRun: vi.fn(),
			compact: vi.fn(),
			model: undefined,
			getContextUsage: () => ({ tokens, contextWindow: 1, percent: 1 }),
			getSystemPrompt: () => "",
			getSystemPromptOptions: () => ({ contextFiles: [] }),
			sessionManager: {
				getSessionId: () => "s",
				getBranch: () => [],
				buildSessionProjection: () => ({ entries: [] }),
				getSessionFile: () => undefined,
			},
		};
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
		return { ctx, fire, notes };
	}
	const beforeCompact = (reason: string) => ({
		reason,
		preparation: {
			messagesToSummarize: [],
			turnPrefixMessages: [],
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		},
		branchEntries: [],
		signal: new AbortController().signal,
	});
	const turnEnd = {
		message: { role: "assistant" },
		messageEntryId: "m",
		entries: [],
		context: { contextEntries: [] },
	};

	const trip = async (fire: (name: string, event?: unknown) => Promise<unknown>) => {
		await fire("session_compact", { reason: "threshold" });
		for (let i = 0; i < THRASH_STREAK; i++) {
			await fire("turn_end", turnEnd);
			await fire("session_compact", { reason: "threshold" });
		}
		await fire("turn_end", turnEnd);
	};

	it("refuses an automatic compaction as a visible failure without stopping the run while the context still fits the window", async () => {
		// One token of a one-token window: above the threshold, but the prompt can still be sent.
		const { ctx, fire, notes } = session(1);
		await trip(fire);
		expect(await fire("session_before_compact", beforeCompact("threshold"))).toEqual({
			cancel: true,
			failure: THRASH_MESSAGE,
		});
		expect(ctx.abort).not.toHaveBeenCalled();
		expect(notes).toEqual([
			{ customType: COMPACTION_NOTE_TYPE, data: { kind: "thrash-stop", reason: THRASH_MESSAGE } },
		]);
	});

	it("clears once runs settle without a turn (a prompt dropped by the refusal counts)", async () => {
		const { fire } = session(2);
		await trip(fire);
		// The run whose turn ended settles; then each new prompt is stopped by the refusal before its first turn.
		await fire("agent_settled", { aborted: false });
		for (let i = 0; i < THRASH_TURNS; i++) {
			expect(await fire("session_before_compact", beforeCompact("threshold"))).toEqual({ cancel: true });
			await fire("agent_settled", { aborted: true });
		}
		await expect(fire("session_before_compact", beforeCompact("threshold"))).resolves.not.toEqual({ cancel: true });
	});

	it("does not count a settled run twice when its turns already ended", async () => {
		const { fire } = session(2);
		await trip(fire);
		// Each run settles after its one turn: three turns since the compaction, still within the refill window.
		await fire("agent_settled", { aborted: false });
		for (let i = 1; i < THRASH_TURNS; i++) {
			await fire("turn_end", turnEnd);
			await fire("agent_settled", { aborted: false });
		}
		expect(await fire("session_before_compact", beforeCompact("threshold"))).toEqual({ cancel: true });
	});

	it("cancels an automatic compaction and stops the run once the context keeps refilling past the window; a manual one still runs", async () => {
		// Two tokens of a one-token window: the prompt cannot be sent, so the run stops.
		const { ctx, fire, notes } = session(2);
		await fire("session_compact", { reason: "threshold" });
		for (let i = 0; i < THRASH_STREAK; i++) {
			await fire("turn_end", turnEnd);
			await fire("session_compact", { reason: "threshold" });
		}
		await fire("turn_end", turnEnd);
		expect(await fire("session_before_compact", beforeCompact("threshold"))).toEqual({ cancel: true });
		expect(ctx.abort).toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Automatic compaction stopped/), "error");
		// The refusal is also durable: one session entry, with the same reason the user saw.
		expect(notes).toEqual([
			{
				customType: COMPACTION_NOTE_TYPE,
				data: { kind: "thrash-stop", reason: expect.stringMatching(/Automatic compaction stopped/) },
			},
		]);
		expect(await fire("session_before_compact", beforeCompact("manual"))).toBeUndefined();
	});

	it("records the thrash stop as the run's failure without a UI, where nothing else says why the run ended", async () => {
		const { ctx, fire } = session(2);
		ctx.hasUI = false;
		await trip(fire);
		expect(await fire("session_before_compact", beforeCompact("overflow"))).toEqual({ cancel: true });
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(ctx.failRun).toHaveBeenCalledWith(THRASH_MESSAGE);
		expect(ctx.abort).toHaveBeenCalledWith("internal");
	});

	it("compacts before switching to a model whose window the context does not fit", async () => {
		const { ctx, fire, notes } = session(150_000);
		await fire("model_select", {
			model: { id: "small", contextWindow: 128_000 },
			previousModel: { id: "big", contextWindow: 1_000_000 },
			source: "set",
		});
		expect(ctx.compact).toHaveBeenCalledTimes(1);
		expect(notes).toEqual([
			{
				customType: COMPACTION_NOTE_TYPE,
				data: { kind: "downshift", reason: "The context does not fit small's window; compacting first on big." },
			},
		]);
		await fire("model_select", {
			model: { id: "big", contextWindow: 1_000_000 },
			previousModel: { id: "small", contextWindow: 128_000 },
			source: "set",
		});
		expect(ctx.compact).toHaveBeenCalledTimes(1);
	});

	it("compacts when the active tools push an uncounted context past the new window", async () => {
		const bulky = { name: "bulky", description: "x".repeat(300_000), parameters: {}, promptGuidelines: [] };
		const select = {
			model: { id: "small", contextWindow: 100_000 },
			previousModel: { id: "big", contextWindow: 1_000_000 },
			source: "set",
		};
		const without = session(null);
		await without.fire("model_select", select);
		expect(without.ctx.compact).not.toHaveBeenCalled();
		const withTools = session(null, [bulky]);
		await withTools.fire("model_select", select);
		expect(withTools.ctx.compact).toHaveBeenCalledTimes(1);
	});
});

describe("built-in compaction reserve", () => {
	it("scales the reserve with the model context window", () => {
		expect(reserveTokensFor({ provider: "p", id: "m" })).toBe(16_384);
		expect(reserveTokensFor({ provider: "p", id: "m", contextWindow: 32_768 })).toBe(4_096);
		expect(reserveTokensFor({ provider: "p", id: "m", contextWindow: 200_000 })).toBe(24_576);
		// A child's window is its budget, below the model's capacity; it still leaves summary room.
		expect(reserveTokensFor({ provider: "p", id: "m", contextWindow: 300_000 })).toBe(24_576);
	});
});
