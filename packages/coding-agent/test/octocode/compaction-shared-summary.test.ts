import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context, SimpleStreamOptions } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { SUMMARIZER_RESULT_CHARS } from "../../src/octocode/compaction/checkpoint-text.ts";
import { COMPACTION_NOTE_TYPE } from "../../src/octocode/compaction/record.ts";
import { sharedSummary } from "../../src/octocode/compaction/shared-summary.ts";
import { SUMMARY_METHOD_DETAILS, writeSummary } from "../../src/octocode/compaction/summary.ts";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { CLEARED_RESULTS_TYPE } from "../../src/octocode/files/reads.ts";
import { CHARS_PER_TOKEN, charsToTokens } from "@octocodeai/octocode-ai/utils/estimate";
import { inlineSummaryTokens, summaryTargetTokens } from "../../src/core/compaction/checkpoint.ts";
import { builtInCompactionSettings, DEFAULT_SUMMARY_CHARS } from "../../src/core/compaction/settings.ts";
import { summarySizeTarget } from "../../src/core/compaction/summary-format.ts";
import { asSetup } from "./fake-host.ts";

const model = {
	provider: "p",
	id: "m",
	api: "anthropic-messages",
	maxTokens: 10_000,
	contextWindow: 200_000,
	reasoning: true,
};
const at = 1_700_000_000_000;
const system = { role: "system", content: "You are the agent.", toolsAdded: [{ name: "read" }], timestamp: at };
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
	content: [{ type: "text", text: "file body".repeat(50) }],
	isError: false,
	timestamp: at,
};
const answer = { role: "assistant", content: [{ type: "text", text: "Done, the parser is fixed." }], timestamp: at };
const entry = (id: string, ...messages: unknown[]) => ({ sourceEntry: { id, type: "message" }, messages });
const entries = [entry("e0", system), entry("e1", ask), entry("e2", call), entry("e3", result), entry("e4", answer)];
const usage = { input: 100, output: 50, cacheRead: 9_000, cacheWrite: 10, totalTokens: 9_160 };
const reply = (content: unknown[], stopReason = "stop", output = usage.output) => ({
	role: "assistant",
	content,
	stopReason,
	usage: { ...usage, output },
	timestamp: at,
});
const text = (value: string) => ({ type: "text", text: value });

interface Setup {
	reply?: (call: number) => unknown;
	thinking?: string;
	settings?: Record<string, unknown>;
	branch?: unknown[];
	projection?: () => unknown;
	sessionFile?: string;
	firstKeptEntryId?: string;
	previousSummary?: string;
	customInstructions?: string;
	requestedBy?: "user" | "agent";
	signal?: { aborted: boolean };
}

function setup(options: Setup = {}) {
	const calls: Array<{ model: unknown; context: Context; options: SimpleStreamOptions }> = [];
	const notices: string[] = [];
	const notes: Array<{ customType: string; data: unknown }> = [];
	const recordedUsage: unknown[] = [];
	const api = asSetup({
		getThinkingLevel: () => options.thinking ?? "high",
		createUsageRecorder: () => (message: unknown) => recordedUsage.push(message),
		getActiveTools: () => [],
		getHiddenDeclarations: () => [],
		getSettings: () => options.settings ?? { thinkingBudgets: { high: 4_000 }, transport: "sse" },
		appendEntry: (customType: string, data: unknown) => notes.push({ customType, data }),
	}) as never;
	const ctx = {
		model,
		modelRegistry: {
			getCachePolicy: (_model: unknown, layers: Array<{ values: Record<string, unknown> }>) => ({
				options: {
					cacheRetention: layers[0]?.values.cacheRetention ?? "short",
					instructionCacheRetention: layers[0]?.values.instructionCacheRetention ?? "long",
				},
			}),
			streamSimple: (requested: unknown, context: Context, requestOptions: SimpleStreamOptions) => {
				calls.push({ model: requested, context, options: requestOptions });
				return {
					result: async () => (options.reply ?? (() => reply([text("## Goal\nfix the parser")])))(calls.length),
				};
			},
		},
		sessionManager: {
			getSessionId: () => "sid-1",
			getHeader: () => null,
			getSessionFile: () => options.sessionFile,
			getBranch: () => options.branch ?? [],
			buildSessionProjection:
				options.projection ?? (() => ({ entries, messages: entries.flatMap((item) => item.messages) })),
		},
		hasUI: true,
		ui: { notify: (message: string) => notices.push(message) },
	} as never;
	const fileOps = {
		read: new Set(["src/a.ts", "src/b.ts"]),
		written: new Set(["src/new.ts"]),
		edited: new Set(["src/b.ts"]),
	};
	const event = {
		preparation: {
			firstKeptEntryId: options.firstKeptEntryId ?? "e3",
			tokensBefore: 12_345,
			messagesToSummarize: [ask, call],
			turnPrefixMessages: [],
			previousSummary: options.previousSummary,
			isSplitTurn: false,
			fileOps,
			settings: { reserveTokens: 10_000 },
		},
		branchEntries: [],
		customInstructions: options.customInstructions,
		...(options.requestedBy ? { reason: "manual", requestedBy: options.requestedBy } : {}),
		signal: options.signal ?? { aborted: false },
	} as never;
	return { calls, notices, notes, api, ctx, event, fileOps, recordedUsage };
}

const finalPrompt = (call: { context: Context }): string => {
	const last = call.context.messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string")
		throw new Error("the request does not end with a user message that has parts");
	return last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

describe("cache-sharing compaction summary", () => {
	it("sends the session request plus one final user message, with the session own model, thinking level and routing id", async () => {
		const { calls, api, ctx, event } = setup();
		const out = await sharedSummary(api, event, ctx, model as never, "Focus on parsing.");
		expect(out).toBeDefined();
		expect(calls).toHaveLength(1);
		const [{ context, options, model: requested }] = calls;
		expect(requested).toBe(model);
		// The conversation as Octocode sends it (system message included, same order) then exactly one new user message.
		expect(context.messages.slice(0, -1)).toEqual(entries.flatMap((item) => item.messages));
		expect(context.messages.at(-1)?.role).toBe("user");
		expect(finalPrompt(calls[0])).toContain("Focus on parsing.");
		expect(options).toMatchObject({
			reasoning: "high",
			sessionId: "sid-1",
			thinkingBudgets: { high: 4_000 },
			transport: "sse",
			maxTokens: 8_000,
			requestPriority: "compaction",
		});
		expect(options.signal).toBeDefined();
		// No cache write opt-out (that would drop the read too), no tool choice, no tools replaced.
		expect(options).toMatchObject({ cacheRetention: "short", instructionCacheRetention: "long" });
		expect(options).not.toHaveProperty("toolChoice");
		expect(context).not.toHaveProperty("tools");
		expect(context).not.toHaveProperty("systemPrompt");
	});

	it("asks for what an image shows on the shared request, and says images do not arrive only on the standalone one", async () => {
		const preservation = renderPrompt("workflows/compaction/preservation.md");
		const sharedImages = renderPrompt("workflows/compaction/focus-images-shared.md");
		const shared = setup();
		await writeSummary(shared.api, shared.event, shared.ctx);
		expect(finalPrompt(shared.calls[0])).toContain(sharedImages);
		// The preservation rules are part of the required request, never an optional focus.
		expect(finalPrompt(shared.calls[0])).toContain(preservation);
		expect(finalPrompt(shared.calls[0])).not.toMatch(/Additional focus from/);
		const standalone = setup();
		await writeSummary(standalone.api, standalone.event, standalone.ctx, { ...model, id: "previous" } as never);
		const standaloneText = JSON.stringify(standalone.calls[0].context.messages);
		expect(standaloneText).toContain(renderPrompt("workflows/compaction/focus-images-standalone.md"));
		expect(standaloneText).toContain(JSON.stringify(preservation).slice(1, -1));
		expect(standaloneText).not.toContain(sharedImages);
	});

	it("fails the compaction at the model's own output limit instead of writing Octocode's default summary", async () => {
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const cut = setup({
			reply: () => {
				const message = reply([text("## Goal\nfix the par")], "length", 10_000);
				return { ...message, usage: { ...message.usage, cost } };
			},
		});
		const out = await writeSummary(cut.api, cut.event, cut.ctx, undefined, {
			hold: () => {
				throw new Error("the default summary's sections were built");
			},
			discard: () => undefined,
		} as never);
		// The shared request, then the standalone one with its shrinking retries; no default summary after them.
		expect(cut.calls).toHaveLength(5);
		expect(out).toMatchObject({ cancel: true, failure: expect.stringMatching(/m's own output limit/) });
		expect(cut.notes.map((note) => JSON.stringify(note.data))).not.toContainEqual(
			expect.stringMatching(/default-summary/),
		);
	});

	it("sends the session's prefix-group cache key on OpenAI's API, so the summary reads the session's cache", async () => {
		const openai = {
			...model,
			provider: "openai",
			id: "gpt-5.5",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
		};
		const { calls, api, ctx, event } = setup();
		await sharedSummary(api, event, { ...(ctx as object), cwd: "/w" } as never, openai as never, "");
		expect(calls[0].options.promptCacheKey).toMatch(/^octocode-[0-9a-f]{40}/);
	});

	it("carries the earlier checkpoint's constraints on the shared request, and writes back the ones the reply left out", async () => {
		const previousSummary =
			"## Goal\nship\n\n## Constraints & Preferences\n- [C1] Never push to main\n- [C2] Ask before deleting";
		const { calls, api, ctx, event } = setup({
			previousSummary,
			reply: () =>
				reply([text("## Goal\nship more\n\n## Constraints & Preferences\n- Lifted [C2]: the user allowed it")]),
		});
		const out = await sharedSummary(api, event, ctx, model as never, "");
		expect(finalPrompt(calls[0])).toContain("<carried-constraints>\n[C1] Never push to main\n[C2] Ask before deleting");
		expect(out?.summary).toMatch(
			/^## Goal\nship more\n\n## Constraints & Preferences\n- \[C1\] Never push to main\n\n<read-files>/,
		);
		expect(out?.details).toMatchObject({
			lifted: [{ id: "C2", text: "Ask before deleting", reason: "the user allowed it" }],
		});
	});

	it("labels the agent's own focus as the agent's, and the user's as the user's, on both requests", async () => {
		const focus = "next: wire the parser tests";
		const agent = setup({ customInstructions: focus, requestedBy: "agent" });
		const written = await writeSummary(agent.api, agent.event, agent.ctx);
		const prompt = finalPrompt(agent.calls[0]);
		expect(prompt).toMatch(/Additional focus from the agent[^\n]*\n[\s\S]*next: wire the parser tests$/);
		expect(prompt).not.toMatch(/focus from the user/);
		expect(written?.compaction?.details).toMatchObject({ focus: { delivery: "summary" } });
		const user = setup({ customInstructions: focus });
		await writeSummary(user.api, user.event, user.ctx, { ...model, id: "previous" } as never);
		const standalone = JSON.stringify(user.calls[0].context.messages);
		expect(standalone).toContain("Additional focus from the user:");
		expect(standalone).not.toContain("focus from the agent");
	});

	describe("with a cold prompt cache", () => {
		const TTL = 300_000;
		const replyAt = (timestamp: number) => [
			{
				type: "message",
				id: "r",
				message: { role: "assistant", timestamp, usage: { cacheRead: 100, cacheWrite: 0 }, stopReason: "stop" },
			},
		];

		it("sends no markers when history and instructions are both cold", async () => {
			const { calls, api, ctx, event } = setup({ branch: replyAt(Date.now() - TTL - 1_000) });
			await writeSummary(api, event, ctx, undefined, undefined, undefined, TTL);
			expect(calls[0].options).toMatchObject({ cacheRetention: "none" });
			expect(calls[0].options.keepInstructionCache).toBeUndefined();
			expect(calls[0].options.sessionId).toBe("sid-1");
		});

		it("marks the long instruction layer of a cold history while its own entry is live", async () => {
			const { calls, api, ctx, event } = setup({ branch: replyAt(Date.now() - TTL - 1_000) });
			await writeSummary(api, event, ctx, undefined, undefined, undefined, TTL, undefined, 3_600_000);
			expect(calls[0].options).toMatchObject({
				cacheRetention: "none",
				instructionCacheRetention: "long",
				keepInstructionCache: true,
			});
		});

		it("sends no markers once the instruction entry has expired too", async () => {
			const { calls, api, ctx, event } = setup({ branch: replyAt(Date.now() - 3_600_000 - 1_000) });
			await writeSummary(api, event, ctx, undefined, undefined, undefined, TTL, undefined, 3_600_000);
			expect(calls[0].options).toMatchObject({ cacheRetention: "none" });
			expect(calls[0].options.keepInstructionCache).toBeUndefined();
		});

		it("does not keep short instructions under a cold history", async () => {
			const { calls, api, ctx, event } = setup({
				branch: replyAt(Date.now() - TTL - 1_000),
				settings: { cacheRetention: "short", instructionCacheRetention: "short" },
			});
			await writeSummary(api, event, ctx, undefined, undefined, undefined, TTL, undefined, 3_600_000);
			expect(calls[0].options).toMatchObject({ cacheRetention: "none" });
			expect(calls[0].options.keepInstructionCache).toBeUndefined();
		});

		it("leaves a warm request unchanged, and an unknown lifetime or an empty clock", async () => {
			for (const [branch, ttl] of [
				[replyAt(Date.now() - 1_000), TTL],
				[replyAt(Date.now() - TTL - 1_000), undefined],
				[[], TTL],
			] as const) {
				const { calls, api, ctx, event } = setup({ branch: [...branch] });
				await writeSummary(api, event, ctx, undefined, undefined, undefined, ttl);
				expect(calls[0].options).toMatchObject({ cacheRetention: "short", instructionCacheRetention: "long" });
			}
		});

		it("sends the standalone request without a cache write, as it does on a warm cache", async () => {
			const { calls, api, ctx, event } = setup({ branch: replyAt(Date.now() - TTL - 1_000) });
			await writeSummary(api, event, ctx, { ...model, id: "previous" } as never, undefined, undefined, TTL);
			expect(calls[0].options.cacheRetention).toBe("none");
			expect(calls[0].options.keepInstructionCache).toBeUndefined();
		});
	});

	it("uses the session cache preferences for the summary request", async () => {
		const { calls, api, ctx, event } = setup({
			settings: { cacheRetention: "long", instructionCacheRetention: "short" },
		});
		await sharedSummary(api, event, ctx, model as never, "");
		expect(calls[0]?.options).toMatchObject({ cacheRetention: "long", instructionCacheRetention: "short" });
	});

	it("leaves reasoning off when the session thinking level is off", async () => {
		const { calls, api, ctx, event } = setup({ thinking: "off" });
		await sharedSummary(api, event, ctx, model as never, "x");
		expect(calls[0].options.reasoning).toBeUndefined();
	});

	it("shows the results cleared on the branch as the placeholders the real requests carry", async () => {
		const branch = [
			{
				type: "custom",
				customType: CLEARED_RESULTS_TYPE,
				data: { results: [{ id: "c1", saved: "/tmp/saved.txt" }] },
			},
		];
		const { calls, api, ctx, event } = setup({ branch });
		await sharedSummary(api, event, ctx, model as never, "x");
		const sent = calls[0].context.messages.find((message) => message.role === "toolResult");
		expect(sent?.content[0]).toMatchObject({
			text: expect.stringMatching(/^\[Old tool result cleared .*\/tmp\/saved\.txt/),
		});
	});

	it("leaves out, as the real requests do, thinking older than a summary before it for a model that binds thinking to its prefix", async () => {
		const earlier = {
			role: "compactionSummary",
			summary: "## Goal\nolder work",
			tokensBefore: 9_000,
			timestamp: at + 50,
		};
		const stale = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: "sig" },
				{ type: "text", text: "kept turn" },
			],
			timestamp: at,
		};
		const projected = [entry("e0", earlier), entry("e1", stale), entry("e2", ask)];
		const projection = () => ({ entries: projected, messages: projected.flatMap((item) => item.messages) });
		const binding = { ...model, compat: { supportsMidConvoEffort: true } };
		const strips = setup({ firstKeptEntryId: "e2", projection });
		await sharedSummary(strips.api, strips.event, strips.ctx, binding as never, "x");
		const sent = (call: { context: Context }) =>
			call.context.messages.find((message) => message.role === "assistant")?.content;
		expect(sent(strips.calls[0])).toEqual([{ type: "text", text: "kept turn" }]);
		const keeps = setup({ firstKeptEntryId: "e2", projection });
		await sharedSummary(keeps.api, keeps.event, keeps.ctx, model as never, "x");
		expect(sent(keeps.calls[0])).toHaveLength(2);
	});

	it("returns Octocode-shaped compaction: summary with file lists, details, usage, cut point and size before", async () => {
		const { api, ctx, event } = setup();
		const out = await sharedSummary(api, event, ctx, model as never, "x");
		expect(out).toEqual({
			summary:
				"## Goal\nfix the parser\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\nsrc/new.ts\n</modified-files>",
			firstKeptEntryId: "e3",
			tokensBefore: 12_345,
			usage,
			details: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts", "src/new.ts"] },
		});
	});

	it("omits file blocks when no file was touched", async () => {
		const { api, ctx, event, fileOps } = setup();
		fileOps.read.clear();
		fileOps.written.clear();
		fileOps.edited.clear();
		const out = await sharedSummary(api, event, ctx, model as never, "x");
		expect(out?.summary).toBe("## Goal\nfix the parser");
		expect(out?.details).toEqual({ readFiles: [], modifiedFiles: [] });
	});

	it("names where the kept messages begin so the model summarizes what comes before", async () => {
		const { calls, api, ctx, event } = setup({ firstKeptEntryId: "e3" });
		await sharedSummary(api, event, ctx, model as never, "x");
		expect(finalPrompt(calls[0])).toMatch(/result of the read tool call/);
		const other = setup({ firstKeptEntryId: "e1" });
		await sharedSummary(other.api, other.event, other.ctx, model as never, "x");
		expect(finalPrompt(other.calls[0])).toContain('user message beginning "fix the parser in src/a.ts"');
		const call2 = setup({ firstKeptEntryId: "e2" });
		await sharedSummary(call2.api, call2.event, call2.ctx, model as never, "x");
		expect(finalPrompt(call2.calls[0])).toContain(
			'assistant message that calls the read tool with {"path":"src/a.ts"}',
		);
		const unknown = setup({ firstKeptEntryId: "missing" });
		await sharedSummary(unknown.api, unknown.event, unknown.ctx, model as never, "x");
		expect(finalPrompt(unknown.calls[0])).not.toMatch(/stay in the conversation/);
	});

	it("quotes the start of a long message without splitting a surrogate pair at the cut", async () => {
		// The emoji straddles the 120-character cut: a plain slice would leave a lone high surrogate before the ellipsis.
		const long = { role: "user", content: `${"a".repeat(119)}😀 and more text after it`, timestamp: at };
		const projected = [entry("e0", system), entry("e1", long), entry("e2", answer)];
		const { calls, api, ctx, event } = setup({
			firstKeptEntryId: "e1",
			projection: () => ({ entries: projected, messages: projected.flatMap((item) => item.messages) }),
		});
		await sharedSummary(api, event, ctx, model as never, "x");
		const prompt = finalPrompt(calls[0]);
		expect(prompt).toContain(`user message beginning "${"a".repeat(119)}…"`);
		expect(prompt).not.toMatch(/\p{Surrogate}/u);
	});

	it("uses the cached transcript when 17,952 tokens remain below a 22,937-token output ceiling", async () => {
		const { calls, api, ctx, event, notices } = setup();
		const preparation = (event as { preparation: { tokensBefore: number; settings: { reserveTokens: number } } })
			.preparation;
		preparation.settings.reserveTokens = 28_672;
		const window = preparation.tokensBefore + 4_096 + 17_952;
		// Keep the same model identity: a downshift deliberately uses a standalone request.
		Object.assign(ctx, { model: { ...model, contextWindow: window, maxTokens: 64_000 } });
		const result = await writeSummary(api, event, ctx);
		expect(result?.compaction?.details).toMatchObject({ [SUMMARY_METHOD_DETAILS]: { method: "cache-shared" } });
		expect(calls).toHaveLength(1);
		expect(calls[0].options.maxTokens).toBeLessThan(17_952);
		expect(calls[0].options.maxTokens).toBeGreaterThanOrEqual(summaryTargetTokens(inlineSummaryTokens(28_672)));
		expect(notices).toEqual([]);
	});

	it("budgets the instructions added to the request against the model's input limit", async () => {
		const { calls, api, ctx, event } = setup();
		const limited = { ...model, inputLimits: { maxInputTokens: 15_000 } };
		const reasons: string[] = [];
		const result = await sharedSummary(api, event, ctx, limited as never, "focus ".repeat(10_000), (reason) =>
			reasons.push(reason),
		);
		expect(result).toBeUndefined();
		expect(calls).toHaveLength(0);
		expect(reasons[0]).toContain("input limit");
	});

	it("skips the shared request when the checkpoint prompt consumes the remaining output room", async () => {
		const { calls, api, ctx, event } = setup();
		const full = { ...model, contextWindow: 12_345 + 4_096 + 100 };
		const reasons: string[] = [];
		expect(await sharedSummary(api, event, ctx, full as never, "x", (why) => reasons.push(why))).toBeUndefined();
		expect(calls).toHaveLength(0);
		expect(reasons).toEqual([expect.stringMatching(/window leaves 0 output tokens/)]);
	});

	// A main session has the model's whole window; a child's window is its context budget, below the model's capacity.
	it.each([
		["a main session", 1_000_000, "high"],
		["a main session without thinking", 200_000, "off"],
		["a child with a 300k budget", 300_000, "high"],
		["a child with a 300k budget without thinking", 300_000, "off"],
		["a child with a 200k budget", 200_000, "low"],
	] as const)("writes the summary in the cached request at the threshold for %s", async (_name, window, level) => {
		const { calls, api, ctx, event } = setup();
		const { reserveTokens } = builtInCompactionSettings({ contextWindow: window, reasoning: true }, { level });
		const atThreshold = window - reserveTokens + 1;
		const preparation = (event as { preparation: { tokensBefore: number; settings: { reserveTokens: number } } })
			.preparation;
		preparation.tokensBefore = atThreshold;
		preparation.settings = { reserveTokens };
		const budgeted = { ...model, maxTokens: 64_000, contextWindow: window };
		const reasons: string[] = [];
		const result = await sharedSummary(api, event, ctx, budgeted as never, "x", (why) => reasons.push(why));
		expect(reasons).toEqual([]);
		expect(result).toBeDefined();
		expect(calls).toHaveLength(1);
		const room = window - atThreshold - 4_096 - charsToTokens(finalPrompt(calls[0]).length, budgeted);
		expect(calls[0].options.maxTokens).toBe(Math.min(inlineSummaryTokens(reserveTokens), room));
	});

	it("asks every summary, the first one too, to stay under the computed size target", async () => {
		const first = setup();
		await sharedSummary(first.api, first.event, first.ctx, model as never, "x");
		const next = setup({ previousSummary: "## Goal\nold" });
		await sharedSummary(next.api, next.event, next.ctx, model as never, "x");
		const target = summarySizeTarget(
			Math.min(summaryTargetTokens(next.calls[0].options.maxTokens!) * CHARS_PER_TOKEN, DEFAULT_SUMMARY_CHARS),
		);
		expect(target).not.toBe("");
		expect(finalPrompt(next.calls[0])).toContain(target);
		expect(finalPrompt(first.calls[0])).toContain(target);
	});

	it("gives the complete text of an earlier checkpoint that was saved to a file, keeping the cached messages as they are", async () => {
		const full = "## Goal\nship the parser rewrite\n\n## Key Decisions\n- keep the old tokenizer";
		const reference = { role: "compactionSummary", summary: "The complete context checkpoint is saved at /s.md." };
		const compaction = {
			sourceEntry: {
				id: "c0",
				type: "compaction",
				summary: reference.summary,
				details: { checkpointArchive: { path: "/s.md", summary: full } },
			},
			messages: [reference],
		};
		const projected = [compaction, ...entries.slice(1)];
		const { calls, api, ctx, event } = setup({
			previousSummary: full,
			projection: () => ({ entries: projected, messages: projected.flatMap((item) => item.messages) }),
		});
		await sharedSummary(api, event, ctx, model as never, "x");
		const prompt = finalPrompt(calls[0]);
		expect(prompt).toContain("ship the parser rewrite");
		expect(prompt).toContain("keep the old tokenizer");
		// The cached prefix is unchanged: the reference stays where the session put it.
		const plain = [{ ...compaction, sourceEntry: { ...compaction.sourceEntry, details: {} } }, ...entries.slice(1)];
		const without = setup({
			previousSummary: reference.summary,
			projection: () => ({ entries: plain, messages: plain.flatMap((item) => item.messages) }),
		});
		await sharedSummary(without.api, without.event, without.ctx, model as never, "x");
		expect(finalPrompt(without.calls[0])).not.toContain("<previous-summary>");
		expect(calls[0].context.messages.slice(0, -1)).toEqual(without.calls[0].context.messages.slice(0, -1));
	});

	it.each([
		["an error", () => reply([], "error")],
		["a length stop", () => reply([text("## Goal\ncut")], "length")],
		["an aborted stop", () => reply([], "aborted")],
		["empty text", () => reply([text("  ")])],
		["only thinking", () => reply([{ type: "thinking", thinking: "hmm" }])],
		["a tool call", () => reply([{ type: "toolCall", id: "x", name: "read", arguments: {} }], "toolUse")],
		[
			"text and a tool call",
			() => reply([text("## Goal\nx"), { type: "toolCall", id: "x", name: "read", arguments: {} }], "toolUse"),
		],
		["a summary over the cap", () => reply([text("x".repeat(8_000 * CHARS_PER_TOKEN + 100))], "stop", 8_001)],
		[
			"a summary over the cap in characters when the usage has no output count",
			() => reply([text("x".repeat(8_000 * CHARS_PER_TOKEN + 100))], "stop", 0),
		],
	])("gives up on %s", async (_name, build) => {
		const { api, ctx, event } = setup({ reply: build });
		expect(await sharedSummary(api, event, ctx, model as never, "x")).toBeUndefined();
	});

	it("judges the cap by the provider's output tokens: a reply at the cap whose text exceeds the character estimate is accepted", async () => {
		const long = text("y".repeat(8_000 * CHARS_PER_TOKEN + 100));
		const atCap = setup({ reply: () => reply([long], "stop", 8_000) });
		expect(await sharedSummary(atCap.api, atCap.event, atCap.ctx, model as never, "x")).toBeDefined();
		// Without a count, the character estimate decides: the same text is over it.
		const unknown = setup({ reply: () => ({ ...reply([long]), usage: { ...usage, output: undefined } }) });
		expect(await sharedSummary(unknown.api, unknown.event, unknown.ctx, model as never, "x")).toBeUndefined();
	});

	it.each([
		[
			"a stop other than stop",
			() => reply([text("## Goal\ncut")], "length"),
			"the reply stopped with length (output 50 tokens, cap 8000)",
		],
		[
			"a tool call",
			() => reply([{ type: "toolCall", id: "x", name: "read", arguments: {} }], "toolUse"),
			"the reply stopped with toolUse",
		],
		[
			"an error reply, naming the error",
			() => ({ ...reply([], "error"), errorMessage: "compaction request shed for kimi: shared capacity is 10%." }),
			"the reply stopped with error (compaction request shed for kimi: shared capacity is 10%.)",
		],
		[
			"a tool call after a normal stop",
			() => reply([{ type: "toolCall", id: "x", name: "read", arguments: {} }]),
			"the reply called a tool",
		],
		["empty text", () => reply([text(" ")]), "the reply was empty"],
		[
			"a summary over the cap",
			() => reply([text("x".repeat(8_000 * CHARS_PER_TOKEN + 100))], "stop", 8_001),
			"the reply was longer than the cap",
		],
		[
			"a failing call",
			() => {
				throw new Error("down");
			},
			"down",
		],
	])("says why it gave up on %s", async (_name, build, reason) => {
		const { api, ctx, event } = setup({ reply: build });
		const reasons: string[] = [];
		expect(await sharedSummary(api, event, ctx, model as never, "x", (why) => reasons.push(why))).toBeUndefined();
		expect(reasons).toEqual([reason]);
	});

	it("reports blocked images as the user's own choice, and says nothing when the compaction was cancelled", async () => {
		const reasons: Array<[string, boolean | undefined]> = [];
		const blocked = setup({ settings: { images: { blockImages: true } } });
		await sharedSummary(blocked.api, blocked.event, blocked.ctx, model as never, "x", (why, userChoice) =>
			reasons.push([why, userChoice]),
		);
		expect(reasons).toEqual([["images are blocked in settings", true]]);
		const cancelled = setup({
			reply: () => {
				throw new Error("aborted");
			},
			signal: { aborted: true },
		});
		await sharedSummary(cancelled.api, cancelled.event, cancelled.ctx, model as never, "x", (why, userChoice) =>
			reasons.push([why, userChoice]),
		);
		expect(reasons).toHaveLength(1);
	});

	it("gives up when the call or the projection throws, or images are blocked", async () => {
		const throwing = setup({
			reply: () => {
				throw new Error("down");
			},
		});
		expect(await sharedSummary(throwing.api, throwing.event, throwing.ctx, model as never, "x")).toBeUndefined();
		const broken = setup({
			projection: () => {
				throw new Error("no projection");
			},
		});
		expect(await sharedSummary(broken.api, broken.event, broken.ctx, model as never, "x")).toBeUndefined();
		const blocked = setup({ settings: { images: { blockImages: true } } });
		expect(await sharedSummary(blocked.api, blocked.event, blocked.ctx, model as never, "x")).toBeUndefined();
		expect(blocked.calls).toHaveLength(0);
	});

	it("keeps the summary within the model cap when the model has none", async () => {
		const { calls, api, ctx, event } = setup();
		await sharedSummary(api, event, ctx, { ...model, maxTokens: 0 } as never, "x");
		expect(calls[0].options.maxTokens).toBe(8_000);
	});
});

describe("writeSummary with the shared path", () => {
	it("summarizes revised messages even when their count, cut point and token estimate are unchanged", async () => {
		const { calls, api, ctx, event } = setup({ reply: (n) => reply([text(`## Goal\nrevision ${n}`)]) });
		const first = await writeSummary(api, event, ctx, model as never);
		const preparation = (event as { preparation: { messagesToSummarize: unknown[] } }).preparation;
		preparation.messagesToSummarize = [
			{ ...ask, content: [{ type: "text", text: "fix the lexer in src/b.ts" }] },
			call,
		];
		const revised = await writeSummary(api, event, ctx, model as never);
		expect(calls).toHaveLength(2);
		expect(first?.compaction?.summary).toContain("revision 1");
		expect(revised?.compaction?.summary).toContain("revision 2");
		expect(finalPrompt(calls[1])).toContain("fix the lexer in src/b.ts");
		expect(finalPrompt(calls[1])).not.toContain("fix the parser in src/a.ts");
	});

	it("refreshes file evidence and output limits before reusing a paid summary", async () => {
		const { calls, api, ctx, event, fileOps } = setup();
		await writeSummary(api, event, ctx, model as never);
		fileOps.edited.add("src/later.ts");
		const revised = await writeSummary(api, event, ctx, model as never);
		expect(revised?.compaction?.details).toMatchObject({
			modifiedFiles: ["src/b.ts", "src/later.ts", "src/new.ts"],
		});
		const settings = (event as { preparation: { settings: { reserveTokens: number } } }).preparation.settings;
		settings.reserveTokens = 5_000;
		await writeSummary(api, event, ctx, model as never);
		expect(calls).toHaveLength(3);
	});

	it("keys paid summaries by manual focus and never carries that focus into automatic compaction", async () => {
		const { calls, api, ctx, event } = setup({ customInstructions: "Keep parser boundaries." });
		await writeSummary(api, event, ctx);
		await writeSummary(api, event, ctx);
		expect(calls).toHaveLength(1);
		Object.assign(event, { customInstructions: "Keep the release checklist." });
		await writeSummary(api, event, ctx);
		expect(calls).toHaveLength(2);
		expect(finalPrompt(calls[1])).toContain("Keep the release checklist.");
		expect(finalPrompt(calls[1])).not.toContain("Keep parser boundaries.");
		Object.assign(event, { customInstructions: undefined });
		await writeSummary(api, event, ctx);
		expect(calls).toHaveLength(3);
		expect(finalPrompt(calls[2])).not.toContain("Keep parser boundaries.");
		expect(finalPrompt(calls[2])).not.toContain("Keep the release checklist.");
	});

	it("uses the shared request for the session model and still appends the user messages and the note", async () => {
		const { calls, api, ctx, event, recordedUsage } = setup({ customInstructions: "Retain the release checklist." });
		const out = await writeSummary(api, event, ctx);
		expect(calls).toHaveLength(1);
		expect(finalPrompt(calls[0])).toContain("Retain the release checklist.");
		expect(calls[0].context.messages[0]).toBe(system);
		expect(out?.compaction?.summary).toMatch(/^## Goal\nfix the parser\n\n<read-files>/);
		expect(out?.compaction?.details).toEqual({
			readFiles: ["src/a.ts"],
			modifiedFiles: ["src/b.ts", "src/new.ts"],
			// `ms`: how long writing the summary held the turn, for the profiler.
			[SUMMARY_METHOD_DETAILS]: { method: "cache-shared", ms: expect.any(Number) },
			// The focus shaped this summary (not an early one written before it).
			focus: { delivery: "summary" },
		});
		expect(out?.compaction?.usage).toBeUndefined();
		expect(recordedUsage).toHaveLength(1);
		expect(recordedUsage[0]).toMatchObject({ usage });
		expect(out?.compaction?.summary).toContain("## User Messages (verbatim, oldest first)");
		expect(out?.compaction?.summary).toContain("fix the parser in src/a.ts");
	});

	it("falls back to the standalone summary request when the shared reply is unusable", async () => {
		const { calls, api, ctx, event, notices } = setup({
			customInstructions: "Retain the release checklist.",
			reply: (n) =>
				n === 1
					? reply([{ type: "toolCall", id: "x", name: "read", arguments: {} }], "toolUse")
					: reply([text("## Goal\nfallback")]),
		});
		const out = await writeSummary(api, event, ctx);
		expect(calls).toHaveLength(2);
		expect(finalPrompt(calls[1])).toContain("<conversation>");
		for (const call of calls) {
			expect(finalPrompt(call)).toContain("Retain the release checklist.");
		}
		expect(out?.compaction?.summary).toContain("fallback");
		// The extra cost is not silent: the user is told why the cache was not used.
		expect(notices).toEqual([
			expect.stringMatching(
				/could not write the compaction summary inside the session's cached request \(the reply stopped with toolUse\).*standalone request/,
			),
		]);
		// The session keeps it too: the method and the reason are in the compaction's own details.
		expect(out?.compaction?.details).toMatchObject({
			[SUMMARY_METHOD_DETAILS]: { method: "standalone", reason: "the reply stopped with toolUse" },
		});
	});

	it("sends the shared and the standalone request through the session's summary request policy", async () => {
		const timedOut = reply([], "error");
		const s = setup({
			// The retry backoff listens on the signal: a real one.
			signal: new AbortController().signal,
			reply: (n) =>
				n === 1
					? { ...timedOut, errorMessage: "The summary request timed out: nothing arrived for 5m" }
					: n === 2
						? reply([{ type: "toolCall", id: "x", name: "read", arguments: {} }], "toolUse")
						: n === 3
							? { ...timedOut, errorMessage: "terminated" }
							: reply([text("## Goal\nstandalone after a retry")]),
		});
		let watched = 0;
		const scheduled: string[] = [];
		const summaryRequest = {
			watch:
				(stream: (...args: unknown[]) => unknown) =>
				(...args: unknown[]) => {
					watched++;
					return stream(...args);
				},
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 },
			callbacks: {
				onRetryScheduled: (_a: number, _m: number, _d: number, error: string) => void scheduled.push(error),
			},
		};
		const out = await writeSummary(s.api, { ...(s.event as object), summaryRequest } as never, s.ctx);
		// The shared request is retried after its timeout (it reads the same cached prefix), then falls back as before;
		// the standalone request is retried by the same policy.
		expect(s.calls).toHaveLength(4);
		expect(watched).toBe(4);
		expect(scheduled).toEqual(["The summary request timed out: nothing arrived for 5m", "terminated"]);
		expect(finalPrompt(s.calls[1])).not.toContain("<conversation>");
		expect(finalPrompt(s.calls[3])).toContain("<conversation>");
		expect(out?.compaction?.summary).toContain("standalone after a retry");
		// Every attempt's usage is recorded, not only the last one's.
		expect(s.recordedUsage).toHaveLength(4);
	});

	it.each(["shared", "standalone"] as const)(
		"keeps a final 429 on the %s path from starting another request sequence",
		async (path) => {
			const message = "429 Too many requests";
			const s = setup({ reply: () => ({ ...reply([], "error"), errorMessage: message, retryAfterMs: 120_000 }) });
			const event = {
				...(s.event as object),
				summaryRequest: {
					watch: (stream: unknown) => stream,
					retry: { enabled: true, maxRetries: 2, maxAgentDelayMs: 100, baseDelayMs: 0 },
					callbacks: {},
				},
			};
			const result = await writeSummary(
				s.api,
				event as never,
				s.ctx,
				path === "standalone" ? (model as never) : undefined,
			);
			expect(result).toMatchObject({ cancel: true, failure: expect.stringContaining(message) });
			expect(s.calls).toHaveLength(1);
			expect(s.recordedUsage).toHaveLength(1);
			expect(s.notices).toEqual([]);
		},
	);

	it("ends compaction when the provider throws its throttle instead of returning an error message", async () => {
		const message = "429 Too many requests";
		const s = setup({
			reply: () => {
				throw new Error(message);
			},
		});
		expect(await writeSummary(s.api, s.event, s.ctx)).toEqual({ cancel: true, failure: message });
		expect(s.calls).toHaveLength(1);
		expect(s.notices).toEqual([]);
	});

	it("names blocked images as the reason for the standalone request, without a warning", async () => {
		const { api, ctx, event, notices } = setup({ settings: { images: { blockImages: true } } });
		const out = await writeSummary(api, event, ctx);
		expect(out?.compaction?.details).toMatchObject({
			[SUMMARY_METHOD_DETAILS]: { method: "standalone", reason: "images are blocked in settings" },
		});
		expect(notices).toEqual([]);
	});

	it("summarizes a downshift on the previous model with the standalone request only, passing the session's preferences and never cached", async () => {
		const { calls, api, ctx, event } = setup({
			settings: { cacheRetention: "long", instructionCacheRetention: "short" },
		});
		const out = await writeSummary(api, event, ctx, { ...model, id: "previous" } as never);
		expect(calls).toHaveLength(1);
		expect(finalPrompt(calls[0])).toContain("<conversation>");
		// Its prompt is never sent again, so it writes no cache entry (history `none`); the rest stays the session's.
		expect(calls[0].options).toMatchObject({
			sessionId: "sid-1",
			cacheRetention: "none",
			instructionCacheRetention: "short",
		});
		expect(out?.compaction?.summary).toContain("## Goal");
		expect(out?.compaction?.details).toMatchObject({
			[SUMMARY_METHOD_DETAILS]: {
				method: "standalone",
				reason: expect.stringContaining("the model before a downshift"),
			},
		});
	});

	it("shares the session request when the prompt cache is cold too: one request, on the session's prefix", async () => {
		const { calls, api, ctx, event, notices } = setup();
		const out = await writeSummary(api, event, ctx, undefined);
		expect(calls).toHaveLength(1);
		expect(calls[0].context.messages[0]).toBe(system);
		expect(calls[0].options).toMatchObject({ sessionId: "sid-1", cacheRetention: "short" });
		expect(out?.compaction?.details).toMatchObject({ [SUMMARY_METHOD_DETAILS]: { method: "cache-shared" } });
		expect(notices).toEqual([]);
	});

	it("saves long tool results for the summarizer only when the standalone request reads them", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octocode-shared-summary-"));
		const checkpoints = () => fs.readdirSync(dir).filter((name) => name.includes(".checkpoint-"));
		const long = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "line\n".repeat(SUMMARIZER_RESULT_CHARS) }],
			isError: false,
			timestamp: at,
		};
		const withLong = (event: never) =>
			Object.assign((event as { preparation: object }).preparation, { messagesToSummarize: [ask, call, long] });
		try {
			const shared = setup({ sessionFile: path.join(dir, "session.jsonl") });
			withLong(shared.event);
			expect(await writeSummary(shared.api, shared.event, shared.ctx)).toBeDefined();
			expect(checkpoints()).toEqual([]);
			const standalone = setup({ sessionFile: path.join(dir, "session.jsonl") });
			withLong(standalone.event);
			expect(
				await writeSummary(standalone.api, standalone.event, standalone.ctx, { ...model, id: "previous" } as never),
			).toBeDefined();
			expect(checkpoints()).toHaveLength(1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("skips the shared request after a context overflow, which would only overflow again", async () => {
		const { calls, api, ctx, event, notices } = setup();
		// A summarized stretch larger than its summary: an automatic compaction that frees nothing is not committed.
		const preparation = (event as { preparation: { messagesToSummarize: unknown[] } }).preparation;
		const work = { role: "assistant", content: [{ type: "text", text: "worked ".repeat(5_000) }], timestamp: 1 };
		const overflow = {
			...(event as object),
			reason: "overflow",
			preparation: { ...preparation, messagesToSummarize: [...preparation.messagesToSummarize, work] },
		};
		const out = await writeSummary(api, overflow as never, ctx);
		expect(calls).toHaveLength(1);
		expect(finalPrompt(calls[0])).toContain("<conversation>");
		expect(out?.compaction?.details).toMatchObject({
			[SUMMARY_METHOD_DETAILS]: { method: "standalone", reason: expect.stringContaining("overflowed") },
		});
		expect(notices).toEqual([]);
	});

	it("does not commit an automatic compaction that frees nothing, and pays for no summary it can tell in advance", async () => {
		// Two short messages: what code appends alone outweighs them, so the model is never asked.
		const { calls, api, ctx, event } = setup();
		const automatic = (preparation?: object) =>
			({
				...(event as object),
				reason: "threshold",
				...(preparation ? { preparation: { ...(event as { preparation: object }).preparation, ...preparation } } : {}),
			}) as never;
		const before = await writeSummary(api, automatic(), ctx);
		expect(before).toEqual({
			cancel: true,
			failure: expect.stringMatching(/^The compaction was not committed: it would free nothing/),
		});
		expect(calls).toHaveLength(0);
		// A larger stretch is worth asking for; a reply as large as what it replaces is still not committed.
		const work = { role: "assistant", content: [text("worked ".repeat(2_000))], timestamp: at };
		const replaced = [ask, call, work];
		const long = setup({ reply: () => reply([text(`## Goal\n${"summary ".repeat(4_000)}`)]) });
		const after = await writeSummary(
			long.api,
			{ ...(automatic({ messagesToSummarize: replaced }) as object) } as never,
			long.ctx,
		);
		expect(long.calls).toHaveLength(1);
		expect(after).toMatchObject({ cancel: true });
		// A manual compaction is the user's (or the agent's) request: it commits.
		const manual = await writeSummary(api, { ...(event as object), reason: "manual" } as never, ctx);
		expect(manual?.compaction?.summary).toContain("fix the parser");
	});

	it("warns about the fallback and then about the failure when both paths fail", async () => {
		const { notices, notes, api, ctx, event } = setup({
			reply: () => {
				throw new Error("down");
			},
		});
		expect(await writeSummary(api, event, ctx)).toBeUndefined();
		expect(notices).toEqual([
			expect.stringContaining("cached request (down)"),
			expect.stringContaining("compaction summary failed (down)"),
		]);
		// Octocode writes its default summary: the session records that and why (one entry, not sent to the model).
		expect(notes).toEqual([
			{
				customType: COMPACTION_NOTE_TYPE,
				data: { kind: "default-summary", reason: "Octocode's compaction summary failed (down)" },
			},
		]);
	});
});

describe("summary attempt accounting", () => {
	it("records the rejected cache-sharing attempt and the successful fallback exactly once", async () => {
		const s = setup({
			reply: (call) => reply([text(call === 1 ? "cut" : "complete summary")], call === 1 ? "length" : "stop"),
		});
		const result = await writeSummary(s.api, s.event, s.ctx);
		expect(s.calls).toHaveLength(2);
		expect(s.recordedUsage).toHaveLength(2);
		expect(result?.compaction?.usage).toBeUndefined();
	});
	it("records returned aborted usage even when no summary is accepted", async () => {
		const s = setup({ reply: () => reply([], "aborted") });
		const result = await writeSummary(s.api, s.event, s.ctx);
		expect(s.recordedUsage.length).toBeGreaterThan(0);
		expect(result).toBeUndefined();
	});
	it("does not keep a summary cancelled mid-request: the next compaction of the same span asks the model again", async () => {
		const signal = { aborted: false };
		let cancel = true;
		const s = setup({
			signal,
			reply: () => {
				if (!cancel) return reply([text("## Goal\nfull summary")]);
				signal.aborted = true;
				return reply([text("## Goal\npartial")], "aborted");
			},
		});
		expect(await writeSummary(s.api, s.event, s.ctx)).toBeUndefined();
		const cancelledCalls = s.calls.length;
		signal.aborted = false;
		cancel = false;
		const result = await writeSummary(s.api, s.event, s.ctx);
		expect(s.calls.length).toBeGreaterThan(cancelledCalls);
		expect(result?.compaction?.summary).toContain("full summary");
		expect(result?.compaction?.summary).not.toContain("partial");
	});
	it("does not keep a complete summary that returned after the user cancelled", async () => {
		const signal = { aborted: false };
		const s = setup({
			signal,
			reply: (call) => {
				if (call === 1) signal.aborted = true;
				return reply([text(`## Goal\nsummary ${call}`)]);
			},
		});
		expect(await writeSummary(s.api, s.event, s.ctx)).toBeUndefined();
		signal.aborted = false;
		const result = await writeSummary(s.api, s.event, s.ctx);
		expect(s.calls).toHaveLength(2);
		expect(result?.compaction?.summary).toContain("summary 2");
	});
});
