import { describe, expect, it } from "vitest";
import type { Responder } from "../../src/gateway.ts";
import type { Step } from "../../src/script.ts";
import { type CapturedRequest, textOf } from "../../src/trace.ts";
import type { ToolDef } from "../../src/mcp.ts";
import { gateway, mcp } from "../helpers.ts";
import {
	addedMessages,
	afterCompaction,
	block,
	budgetViolations,
	bytes,
	byTurn,
	clearingViolations,
	editWaves,
	mainRequests,
	namedPaths,
	noClearingViolations,
	restoreViolations,
	runFlow,
	SCRIPTED_CHARS_PER_TOKEN,
	toolResults,
	type FlowRun,
} from "./context-flows.ts";
import { requireBundle } from "./support.ts";

/** Replies to the main conversation in order; a request without tools (the summary request) gets `summary`. */
function sequence(steps: Step[], summary = "## Summary\nscripted summary"): Responder {
	let n = 0;
	return ({ request }) => {
		if (request.tools.length === 0) return { text: summary };
		return steps[n++] ?? { text: "done" };
	};
}

const bash = (command: string, extra: Record<string, unknown> = {}): Step => ({
	toolCalls: [{ name: "bash", args: { command, ...extra } }],
});

/**
 * Clearing: a writing command's big result (never clearable), three read-only results of 30,000 bytes (about 10k
 * estimated tokens each: one alone stays under the 20k-token floor, two reach it), then `SMALL_READS` results of
 * `recentBytes`. A result stays while its call is within the last 10 assistant turns, so the two oldest read-only
 * results can be cleared in one wave once they leave that window and the context needs room. A further request
 * proves the messages append after that wave.
 */
const SMALL_READS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
async function clearingRun(opts: { recentBytes: number; settings?: Record<string, unknown> }): Promise<FlowRun> {
	const big = (tag: string) => block(tag, 75);
	const files: Record<string, string> = { "w.txt": big("WRITE-OUT") };
	for (const i of [1, 2, 3]) files[`b${i}.txt`] = big(`OLD-${i}`);
	for (const i of SMALL_READS) files[`s${i}.txt`] = block(`NEW-${i}`, Math.max(1, opts.recentBytes / 400));
	const steps = [
		bash("cat w.txt && touch w.done"),
		...[1, 2, 3].map((i) => bash(`cat b${i}.txt`)),
		...SMALL_READS.map((i) => bash(`cat s${i}.txt`)),
		{ text: "read them all" },
	];
	const gw = await gateway({ responder: sequence(steps) });
	try {
		return await runFlow(gw, {
			turns: ["read the files"],
			files,
			contextWindow: 200_000,
			settings: { bashOutputMaxBytes: 40_000, ...opts.settings },
			keep: (requests) =>
				toolResults(mainRequests(requests).at(-1) ?? requests[0]).flatMap((m) => namedPaths(textOf(m.content))),
		});
	} finally {
		await gw.close();
	}
}

const EDITED = `export const edited = "EDITED-BODY";\n${block("EDITED-LINE", 8, 80)}`;
const READ_ONLY = `export const read = "READ-BODY";\n${block("READ-LINE", 8, 80)}`;
const SCRATCH = `SCRATCH-BODY\n${block("SCRATCH-LINE", 8, 80)}`;

const fetchTool: ToolDef = {
	name: "fetch",
	description: "Read a workspace file",
	inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

/**
 * T1 edits a source file, writes a scratch file and reads a different file through MCP. The manual flow keeps the
 * large T2 turn and summarizes T1. The automatic flow uses a 68k window: T3 forces the first compaction, then three
 * short turns let the recovery cooldown expire. T7 exceeds the retained-tail budget by itself, letting the second
 * compaction summarize T3 and the first restore. T8 observes the second restore on the wire. Keeping T7 below that
 * tail budget would retain T3 too and leave nothing to summarize.
 */
async function compactionRun(opts: {
	summary: string;
	editFile?: boolean;
	overflow?: boolean;
	/** Overflow flow: lines in T3's prompt (default: a size that fits any prefix is measured by `t3Lines`). */
	t3Lines?: number;
	/** Overflow flow: stop after this many turns (a probe that measures the context before T3). */
	stopAfter?: number;
}) {
	const files = { "src/read.ts": READ_ONLY, "src/edited.ts": EDITED };
	if (opts.editFile !== false) files["src/edited.ts"] = "export const edited = 0;\n";
	const editStep: Step =
		opts.editFile === false
			? { toolCalls: [{ name: "mcp__src__fetch", args: { path: "src/edited.ts" } }] }
			: {
					toolCalls: [
						{
							name: "edit",
							args: {
								reason: "edit",
								queries: [
									{
										path: "src/edited.ts",
										edits: [{ oldText: "export const edited = 0;\n", newText: EDITED }],
									},
								],
							},
						},
						{
							name: "file",
							args: {
								reason: "scratch",
								queries: [{ type: "write", path: ".octocode/tmp/scratch.txt", content: SCRATCH }],
							},
						},
					],
				};
	const script = byTurn(
		{
			T1: [editStep, { toolCalls: [{ name: "mcp__src__fetch", args: { path: "src/read.ts" } }] }, { text: "T1 done" }],
			...(opts.overflow
				? {}
				: { T2: [{ toolCalls: [{ name: "compact", args: { focus: "Finish verifying the edited file" } }] }] }),
		},
		opts.summary,
	);
	const gw = await gateway({ responder: script.responder, charsPerToken: SCRIPTED_CHARS_PER_TOKEN });
	const src = mcp(gw, "src", [fetchTool]);
	src
		.tool("fetch")
		.mockImplementation((args) => ({ path: args.path, content: files[String(args.path) as keyof typeof files] }));
	try {
		const run = await runFlow(gw, {
			turns: (opts.overflow
				? [
						"T1 edit and read",
						`T2 ${block("FILL-T2", 62)}`,
						`T3 ${block("FILL-T3", opts.t3Lines ?? 80)}`,
						"T4 continue",
						"T5 continue",
						"T6 continue",
						`T7 ${block("FILL-T7", 100)}`,
						"T8 continue",
					]
				: ["T1 edit and read", `T2 ${block("FILL-T2", 156)}`]
			).slice(0, opts.stopAfter),
			files: { ...files },
			contextWindow: opts.overflow ? 68_000 : 96_000,
			mcp: { src: { url: await src.listen(), roles: { reader: ["fetch"] } } },
		});
		return { run, summaryRequests: script.summaryRequests };
	} finally {
		await gw.close();
	}
}

/**
 * The automatic flow's window is 68,000 tokens and a compaction starts at 51,000 of them (`thresholdTokens` of its
 * compaction entry). T3 is sized so its request ends `OVER_THRESHOLD` tokens past that: T3 alone forces the first
 * compaction whatever the system prompt and tools weigh. The size follows a probe of the turns before T3, counted
 * at the agent's ratio like the gateway.
 */
const OVERFLOW_WINDOW_THRESHOLD = 51_000;
const OVER_THRESHOLD = 3_000;
async function overflowRun(summary: string) {
	const probe = await compactionRun({ summary, overflow: true, stopAfter: 2 });
	expect(probe.run.exitCode, probe.run.stderr).toBe(0);
	const before = mainRequests(probe.run.requests).at(-1);
	expect(before, "the probe sent requests").toBeDefined();
	const room =
		(OVERFLOW_WINDOW_THRESHOLD + OVER_THRESHOLD) * SCRIPTED_CHARS_PER_TOKEN - bytes(JSON.stringify(before?.raw));
	const t3Lines = Math.ceil(room / 400);
	expect(t3Lines, "the prefix leaves room for T3").toBeGreaterThan(20);
	return compactionRun({ summary, overflow: true, t3Lines });
}

const SUMMARY = "## Summary\nSUMMARY-MARK T1 edited src/edited.ts and read src/read.ts.";

/**
 * Measured on this scenario (bytes): what the summary request adds to the conversation it summarizes, and the
 * injected summary message. Each ceiling is the measured value plus a margin; never raise one to pass.
 */
// Measured 3,285 B (summary request) and 1,496 B (injected summary), +5%; 3,373 B and 1,187 B once the gateway counted
// at the agent's ratio. The summary request is re-pinned at 3,483 B +1%: review CK-055 keeps standing rules (the
// checkpoint's constraints line names limits, approvals and their scope; "a standing rule stays until the user lifts it").
const SUMMARY_REQUEST_ADDED_MAX = 3_518;
const INJECTED_SUMMARY_MAX = 1_570;

function summaryBytes(run: FlowRun, summaryRequests: CapturedRequest[]) {
	const request = summaryRequests[0];
	const at = request ? run.requests.findIndex((r) => r.index === request.index) : -1;
	const before = at > 0 ? run.requests[at - 1] : undefined;
	const added = request ? bytes(JSON.stringify(addedMessages(request, request.tools.length ? before : undefined))) : 0;
	const after = request && afterCompaction(run, request);
	const injected = after?.messages.find((m) => textOf(m.content).includes("SUMMARY-MARK"));
	return { added, injected: injected ? bytes(textOf(injected.content)) : 0, after };
}

const BIG = block("BIG", 500, 200);
const BIG_MARKERS = { first: "BIG 0 ", last: "BIG 499 " };

/** Bash budget: three `cat` calls of a 100,000-byte file: plain, with a large `maxOutputTokens`, with a small one. */
async function budgetRun(settings: Record<string, unknown>): Promise<FlowRun> {
	const steps = [
		bash("cat big.txt"),
		bash("cat big.txt", { maxOutputTokens: 100_000 }),
		bash("cat big.txt", { maxOutputTokens: 500 }),
		{ text: "done" },
	];
	const gw = await gateway({ responder: sequence(steps) });
	try {
		return await runFlow(gw, {
			turns: ["show big.txt"],
			files: { "big.txt": BIG },
			contextWindow: 200_000,
			settings,
			keep: (requests) =>
				toolResults(mainRequests(requests).at(-1) ?? requests[0]).flatMap((m) => namedPaths(textOf(m.content))),
		});
	} finally {
		await gw.close();
	}
}

const budgetResults = (run: FlowRun): string[] =>
	toolResults(mainRequests(run.requests).at(-1) ?? run.requests[0]).map((m) => textOf(m.content));

const CLEARED = { cleared: [1, 2], markers: ["OLD-1 0 ", "OLD-2 0 "] };

describe("context flows (scripted gateway, real bundle)", () => {
	describe("post-compaction restore and summary", () => {
		it("brings back the edited file whole, the read-only file not whole, nothing from .octocode/tmp", async (ctx) => {
			requireBundle(ctx);
			const { run, summaryRequests } = await compactionRun({ summary: SUMMARY });
			expect(run.exitCode, run.stderr).toBe(0);
			expect(summaryRequests.length, "one compaction").toBe(1);
			const after = afterCompaction(run, summaryRequests[0]);
			const expectation = {
				whole: { "src/edited.ts": EDITED },
				notWhole: { "src/read.ts": READ_ONLY },
				absent: { scratch: "SCRATCH-BODY" },
			};
			expect(restoreViolations(after, expectation)).toEqual([]);
			// The finder reports each broken case on this same wire: a read-only file expected whole, a restored file expected absent.
			expect(
				restoreViolations(after, {
					whole: { read: READ_ONLY },
					notWhole: { edited: EDITED },
					absent: { e: "EDITED-BODY" },
				}),
			).toEqual(["read not whole", "edited came back whole", "e came back"]);
			const measured = summaryBytes(run, summaryRequests);
			console.log(`context-flows: summary request adds ${measured.added} B, injected summary ${measured.injected} B`);
			expect(measured.injected).toBeGreaterThan(0);
			expect(measured.added).toBeLessThanOrEqual(SUMMARY_REQUEST_ADDED_MAX);
			expect(measured.injected).toBeLessThanOrEqual(INJECTED_SUMMARY_MAX);
		}, 180_000);

		it("after a second compaction, the file edited before the first still comes back whole", async (ctx) => {
			requireBundle(ctx);
			const { run, summaryRequests } = await overflowRun(SUMMARY);
			expect(run.exitCode, run.stderr).toBe(0);
			expect(summaryRequests.length, "two compactions").toBe(2);
			const expectation = {
				whole: { "src/edited.ts": EDITED },
				notWhole: { "src/read.ts": READ_ONLY },
				absent: { scratch: "SCRATCH-BODY" },
			};
			const found = summaryRequests.map((request) => restoreViolations(afterCompaction(run, request), expectation));
			expect(found, "after the first and the second compaction").toEqual([[], []]);
		}, 180_000);

		it("negative: a file only read, never edited, does not come back whole", async (ctx) => {
			requireBundle(ctx);
			const { run, summaryRequests } = await compactionRun({ summary: SUMMARY, editFile: false });
			expect(run.exitCode, run.stderr).toBe(0);
			const after = summaryRequests[0] && afterCompaction(run, summaryRequests[0]);
			expect(restoreViolations(after, { whole: { "src/edited.ts": EDITED }, notWhole: {}, absent: {} })).toEqual([
				"src/edited.ts not whole",
			]);
		}, 180_000);

		it("negative: a longer summary breaks the injected-summary ceiling", async (ctx) => {
			requireBundle(ctx);
			const long = `${SUMMARY}\n${block("LONG-SUMMARY", 20, 200)}`;
			const { run, summaryRequests } = await compactionRun({ summary: long });
			expect(run.exitCode, run.stderr).toBe(0);
			expect(summaryBytes(run, summaryRequests).injected).toBeGreaterThan(INJECTED_SUMMARY_MAX);
		}, 180_000);
	});

	/** Tokens one request of the near-fill flow should reach on its 57,600 usable. */
	const NEAR_FILL_TOKENS = 45_000;

	describe("prompts that each nearly fill a small window", () => {
		it("stop repeated context refill and still answer a later short prompt", async (ctx) => {
			requireBundle(ctx);
			const gw = await gateway({ responder: sequence([]), charsPerToken: SCRIPTED_CHARS_PER_TOKEN });
			try {
				// Five prompts on a 64k window (57,600 usable, 9,600 reserved for the reply), each sized so its request, with the
				// system prompt and tools, is about 45k tokens at the agent's ratio (which the gateway counts at too): it nearly
				// fills what the reserve leaves, so the turn before a prompt is summarized for it to fit. A prompt that passes the
				// reserve with the system prompt and tools alone leaves no room for a summary: that turn fails by design. The
				// prompt size follows the measured system prompt and tools of a probe request, so the margin holds as they change.
				const probe = await runFlow(gw, { turns: ["T0 short"], files: {}, contextWindow: 64_000 });
				expect(probe.exitCode, probe.stderr).toBe(0);
				const first = probe.requests[0];
				const base = bytes(JSON.stringify(first.raw));
				const lines = Math.floor((NEAR_FILL_TOKENS * SCRIPTED_CHARS_PER_TOKEN - base) / 400);
				expect(lines, "the system prompt and tools leave room for a prompt").toBeGreaterThan(20);
				const big = [1, 2, 3, 4, 5].map((i) => `T${i} ${block(`BIG-${i}`, lines)}`);
				// T6 follows the big prompts in the same run: a prompt that fails or is aborted ends the run, so it is never sent.
				// The session is saved, and a second run resumes it with the short prompt.
				const run = await runFlow(gw, {
					turns: [...big, "T6 short"],
					files: {},
					contextWindow: 64_000,
					resume: ["T6 short"],
				});
				expect(run.exitCode, run.stderr).toBe(1);
				const settled = run.events.filter((event) => event.type === "agent_settled");
				expect(settled.length, "a failed prompt ends the run before the last turn").toBeLessThan(6);
				expect(settled.at(-1)).toMatchObject({
					aborted: true,
					outcome: expect.objectContaining({ errorMessage: expect.stringContaining("Automatic compaction stopped") }),
				});
				const sentShort = (requests: CapturedRequest[]) =>
					mainRequests(requests).filter((r) =>
						r.messages.some((m) => m.role === "user" && textOf(m.content).includes("T6 short")),
					);
				expect(sentShort(run.requests), "no prompt after the aborted one reached the model").toHaveLength(0);
				const summaries = run.requests.filter((r) => r.tools.length === 0);
				expect(summaries.length, "the big turns were compacted").toBeGreaterThan(0);

				const resumed = run.resumed;
				expect(resumed, "the flow resumed the session").toBeDefined();
				expect(resumed?.exitCode, resumed?.stderr).toBe(0);
				const answered = resumed?.events.filter((event) => event.type === "agent_settled") ?? [];
				expect(answered.at(-1)).toMatchObject({ aborted: false, outcome: { status: "completed" } });
				expect(sentShort(resumed?.requests ?? []).length, "the short prompt reached the model").toBeGreaterThan(0);
			} finally {
				await gw.close();
			}
		}, 180_000);
	});

	describe("bash output budget", () => {
		it("cuts a huge output to the configured budget with the saved log; maxOutputTokens only lowers it", async (ctx) => {
			requireBundle(ctx);
			const run = await budgetRun({ bashOutputMaxBytes: 8_000 });
			expect(run.exitCode, run.stderr).toBe(0);
			const [plain, raised, lowered] = budgetResults(run);
			expect(budgetViolations(plain, run.saved, 8_000, BIG_MARKERS)).toEqual([]);
			expect(budgetViolations(raised, run.saved, 8_000, BIG_MARKERS)).toEqual([]);
			expect(budgetViolations(lowered, run.saved, 2_000, BIG_MARKERS)).toEqual([]);
			console.log(`context-flows: bash results ${[plain, raised, lowered].map((r) => bytes(r ?? "")).join(", ")} B`);
		}, 180_000);

		it("negative: without the setting the default budget is larger, and the 8,000-byte check reports it", async (ctx) => {
			requireBundle(ctx);
			const run = await budgetRun({});
			expect(run.exitCode, run.stderr).toBe(0);
			const found = budgetViolations(budgetResults(run)[0], run.saved, 8_000, BIG_MARKERS);
			expect(found.some((f) => f.startsWith("result is "))).toBe(true);
		}, 180_000);
	});

	describe("stale-result clearing", () => {
		it("keeps old results while the cache is warm and context has room", async (ctx) => {
			requireBundle(ctx);
			const run = await clearingRun({ recentBytes: 400 });
			expect(run.exitCode, run.stderr).toBe(0);
			expect(noClearingViolations(run, ["OLD-1 0 ", "OLD-2 0 ", "OLD-3 0 ", "WRITE-OUT 0 "])).toEqual([]);
		}, 180_000);

		it("clears old read-only results near the context limit, keeps recent results and writes, then appends", async (ctx) => {
			requireBundle(ctx);
			const run = await clearingRun({ recentBytes: 30_000 });
			expect(run.exitCode, run.stderr).toBe(0);
			// The request that clears depends on where the context crosses the clearing trigger, which moves with the fixed
			// prefix (system prompt, tools); the contract is the working set. Request `w` follows `w` assistant turns, so the
			// result of the call made in turn `t` (result `t - 1`) is cleared exactly when it is read-only and `t` is older
			// than the last `KEEP_TURNS` turns: `t <= w - KEEP_TURNS`.
			const KEEP_TURNS = 10;
			const [wave] = editWaves(mainRequests(run.requests));
			expect(wave, "the clearing request").toBeDefined();
			const oldest = wave - KEEP_TURNS - 1;
			expect(oldest, "the three old results left the working set").toBeGreaterThanOrEqual(3);
			const marker = (result: number) =>
				result === 0 ? "WRITE-OUT 0 " : result <= 3 ? `OLD-${result} 0 ` : `NEW-${result - 3} 0 `;
			const results = Array.from({ length: 3 + SMALL_READS.length + 1 }, (_, result) => result);
			const cleared = results.filter((result) => result >= 1 && result <= oldest);
			const kept = results
				.filter((result) => !cleared.includes(result))
				.map((result): [number, string] => [result, marker(result)]);
			expect(clearingViolations(run, { cleared, markers: cleared.map(marker), kept }, 30_000)).toEqual([]);
		}, 180_000);

		it("negative: with prompt caching off nothing is cleared, and the clearing finder reports it", async (ctx) => {
			requireBundle(ctx);
			const run = await clearingRun({ recentBytes: 400, settings: { cacheRetention: "none" } });
			expect(run.exitCode, run.stderr).toBe(0);
			const found = clearingViolations(run, { ...CLEARED, kept: [] }, 30_000);
			expect(found).toContain("result 1 still carries its text");
			expect(found).toContain("expected one edit wave, saw 0 ()");
		}, 180_000);
	});
});
