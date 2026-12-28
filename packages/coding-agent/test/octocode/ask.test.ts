import type { Question, Reply } from "@octocodeai/octocode-contracts";
import { describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "@octocodeai/octocode-ai";
import { UIPromptTracker } from "../../src/core/features/runner/ui-prompt.ts";
import { ask } from "../../src/octocode/ask/ask.ts";
import { fromAskUser } from "../../src/octocode/ask/question.ts";
import { formatAnswers, registerAskUser } from "../../src/octocode/native/tools/ask-user/tool.ts";
import { withDialog } from "../../src/octocode/shared/locks.ts";
import { fakeCtx, fakeHost, rendered, theme } from "./fake-host.ts";
import type { AskQuestion, AskResult } from "../../src/octocode/ask/dialog/answers.ts";

const scope: AskQuestion = {
	question: "Which scope?",
	header: "Scope",
	options: [
		{ label: "Small (Recommended)", description: "One file" },
		{ label: "Large", description: "Whole repo" },
	],
};
const extras: AskQuestion = {
	question: "Which extras?",
	header: "Extras",
	multiSelect: true,
	options: [
		{ label: "Docs", description: "why Docs" },
		{ label: "Tests", description: "why Tests" },
		{ label: "Bench", description: "why Bench" },
	],
};

/** `extras` as the model sends it: the `type` field, not the internal multiSelect flag. */
const { multiSelect: _multi, ...extrasArgs } = extras;

describe("askUser", () => {
	it("titles its prompt with the question, the count first, for the working line and notifications", async () => {
		const events: Array<Record<string, unknown>> = [];
		const tracker = new UIPromptTracker(async (event) => void events.push(event as unknown as Record<string, unknown>));
		const fake = fakeCtx({ cwd: ".", mode: "rpc" });
		const hang = (_questions: Question[], opts?: { signal?: AbortSignal }) =>
			new Promise<Reply[]>((resolve) => opts?.signal?.addEventListener("abort", () => resolve([])));
		const ctx = { ...fake, ui: tracker.wrap({ ...fake.ui, ask: hang }) } as typeof fake;
		const titles: unknown[] = [];
		for (const questions of [fromAskUser([scope]), fromAskUser([scope, extrasArgs])]) {
			const controller = new AbortController();
			const pending = ask(ctx, questions, { signal: controller.signal });
			await new Promise((resolve) => setTimeout(resolve, 0));
			titles.push(events.filter((e) => e.type === "ui_prompt_start").at(-1)?.title);
			controller.abort();
			await pending;
		}
		expect(titles).toEqual([scope.question, `2 questions: ${scope.question}`]);
	});

	it("formats askUser answers and declines", () => {
		expect(formatAnswers({ cancelled: false, answers: [{ question: "Which?", answer: "A", custom: false }] })).toBe(
			'"Which?" → A',
		);
		// A cancelled call opens with its status, never with answer-shaped lines, and is not an error result.
		expect(formatAnswers({ cancelled: true, answers: [] })).toMatch(
			/^Cancelled \(declined\)\. The user declined to answer\./,
		);
		expect(formatAnswers({ cancelled: true, reason: "unavailable", answers: [] })).toMatch(
			/^Cancelled \(unavailable\)\. No interactive user/,
		);
		expect(formatAnswers({ cancelled: true, reason: "aborted", answers: [] })).toMatch(
			/^Cancelled \(interrupted\)\. The question was interrupted/,
		);
		const partial = formatAnswers({ cancelled: true, answers: [{ question: "Which?", answer: "A", custom: false }] });
		expect(partial).toMatch(/^Cancelled \(declined\)\. The user declined to answer the remaining questions\./);
		expect(partial).toMatch(/\nAnswered before that:\n"Which\?" → A\n/);
		expect(formatAnswers({ cancelled: false, answers: [{ question: "Q?", answer: "mine", custom: true }] })).toBe(
			'"Q?" → (typed) mine',
		);
		expect(
			formatAnswers({
				cancelled: false,
				answers: [{ question: "Q?", answer: "A, B, mine", custom: true, picks: ["A", "B"], typed: "mine" }],
			}),
		).toBe('"Q?" → A, B + (typed) mine');
	});
});

describe("askUser tool", () => {
	const fake = fakeHost();
	registerAskUser(fake.api);
	const tool = fake.tools.get("askUser");
	const params = {
		questions: [
			{ ...scope, header: "A very long header" },
			{ ...extrasArgs, type: "multi" as const },
		],
	};

	it("does not open a cancelled queued question over an active dialog", async () => {
		let release!: () => void;
		const holder = withDialog(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		await vi.waitFor(() => expect(release).toBeTypeOf("function"));
		// An aborted queued interaction runs at once; the host is handed its already aborted signal, so it shows nothing.
		const shown: boolean[] = [];
		const hostAsk = vi.fn(async (questions: Question[], opts?: { signal?: AbortSignal }) => {
			shown.push(opts?.signal?.aborted !== true);
			return questions.map((q) => ({ id: q.id, cancelled: "aborted" as const }));
		});
		const ctx = fakeCtx({ cwd: ".", ui: { ask: hostAsk } });
		const controller = new AbortController();
		try {
			const pending = tool.execute("queued", params, controller.signal, undefined, ctx);
			controller.abort();
			expect((await pending).details).toMatchObject({ cancelled: true, reason: "aborted" });
			expect(shown.every((visible) => !visible)).toBe(true);
		} finally {
			release();
			await holder;
		}
	});

	it("answers for a missing user when there is no UI", async () => {
		const result = await tool.execute("c", params, undefined, undefined, fakeCtx({ cwd: ".", hasUI: false }));
		expect(result.content[0].text).toMatch(/^Cancelled \(unavailable\)\. No interactive user/);
		expect(result.isError).toBeFalsy();
		expect(result.details).toMatchObject({ answers: [], cancelled: true });
		expect(result.content[0].text).not.toContain("Proceed with the recommended option");
		expect(result.content[0].text).toContain("approval");
		expect(rendered(tool.renderResult(result, {}, theme, {}))).toContain("Unavailable");
	});

	it("accepts a free-text question without manufactured choices and respects interruption", async () => {
		const params = { questions: [{ question: "What is the deployment region?" }] };
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { inputs: ["eu-west-1"] } });
		const result = await tool.execute("c", params, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ cancelled: false, answers: [{ answer: "eu-west-1", custom: true }] });
		const controller = new AbortController();
		controller.abort();
		const aborted = await tool.execute("c", params, controller.signal, undefined, ctx);
		expect(aborted.details).toMatchObject({ cancelled: true, reason: "aborted", answers: [] });
	});

	it("falls back to select and input dialogs in RPC mode", async () => {
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: { selects: ["2. Large — Whole repo", "Write an answer"], inputs: ["  just docs  "] },
		});
		const result = await tool.execute("c", params, undefined, undefined, ctx);
		expect(result.details).toMatchObject({
			cancelled: false,
			answers: [
				{ question: "Which scope?", answer: "Large", custom: false },
				{ question: "Which extras?", answer: "just docs", custom: true },
			],
		});
		// Labels with a description map back to the bare label.
		const described = await tool.execute(
			"c",
			params,
			undefined,
			undefined,
			fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["1. Small (Recommended) — One file", undefined] } }),
		);
		expect(described.details).toMatchObject({
			cancelled: true,
			answers: [{ question: "Which scope?", answer: "Small (Recommended)", custom: false }],
		});
		const emptyTyped = await tool.execute(
			"c",
			params,
			undefined,
			undefined,
			fakeCtx({
				cwd: ".",
				mode: "rpc",
				ui: { selects: ["Write an answer", "2. Large — Whole repo", "Write an answer"], inputs: ["   ", "tests"] },
			}),
		);
		expect(emptyTyped.details).toMatchObject({
			cancelled: false,
			answers: [
				{ question: "Which scope?", answer: "Large", custom: false },
				{ question: "Which extras?", answer: "tests", custom: true },
			],
		});
		// Multi-select in RPC: one pick per round until Done, every option, or typed text.
		const multi = { questions: [{ ...extrasArgs, type: "multi" as const }] };
		const done = await tool.execute(
			"c",
			multi,
			undefined,
			undefined,
			fakeCtx({
				cwd: ".",
				mode: "rpc",
				ui: { selects: ["3. Bench — why Bench", "1. Docs — why Docs", "Submit selection"] },
			}),
		);
		expect(done.details).toMatchObject({
			cancelled: false,
			answers: [{ question: "Which extras?", answer: "Docs, Bench", custom: false }],
		});
		const all = await tool.execute(
			"c",
			multi,
			undefined,
			undefined,
			fakeCtx({
				cwd: ".",
				mode: "rpc",
				ui: { selects: ["1. Docs — why Docs", "2. Tests — why Tests", "3. Bench — why Bench"] },
			}),
		);
		expect(all.details.answers[0].answer).toBe("Docs, Tests, Bench");
		const typed = await tool.execute(
			"c",
			multi,
			undefined,
			undefined,
			fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["2. Tests — why Tests", "Write an answer"], inputs: ["CI"] } }),
		);
		expect(typed.details.answers[0]).toEqual({
			question: "Which extras?",
			answer: "Tests, CI",
			custom: true,
			picks: ["Tests"],
			typed: "CI",
		});
		expect(typed.content[0].text).toBe('"Which extras?" → Tests + (typed) CI');
	});

	it("bounds options and questions at 4", async () => {
		// Strict-mode schemas refuse maxItems; the code enforces the limit.
		expect(JSON.stringify(tool.parameters)).not.toContain("maxItems");
		const questions = Array.from({ length: 6 }, (_, i) => ({
			question: `Q${i}?`,
			options: ["A", "B", "C", "D", "E"].map((label) => ({ label, description: `why ${label}` })),
		}));
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: { selects: ["1. A — why A", "1. A — why A", "1. A — why A", "1. A — why A"] },
		});
		await expect(tool.execute("c", { questions }, undefined, undefined, ctx)).rejects.toThrow(
			/at most 4 questions; got 6/,
		);
		const four = await tool.execute("c", { questions: questions.slice(0, 4) }, undefined, undefined, ctx);
		expect((four.details as AskResult).answers).toHaveLength(4);
		expect(four.content[0].text).toContain("(Not asked: 4 options past the first 4.)");
	});

	it.each(["choice", "multi"] as const)("requires usable options for explicit %s questions", async (type) => {
		const ctx = fakeCtx({ cwd: ".", mode: "rpc" });
		for (const options of [
			undefined,
			[],
			[{ label: "Other", description: "write in" }],
			[{ label: " ", description: "no label" }],
		]) {
			const questions = [{ type, question: "Choose?", options }];
			await expect(tool.execute("c", { questions }, undefined, undefined, ctx)).rejects.toThrow(
				/needs 2-4 distinct options/,
			);
		}
	});

	it("drops only a bare write-in option and refuses a lone option", async () => {
		const ctx = () =>
			fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["2. Other tools only — why Other tools only"] } });
		const kept = await tool.execute(
			"c",
			{
				questions: [
					{
						question: "Which?",
						options: [
							{ label: "A", description: "why A" },
							{ label: "Other tools only", description: "why Other tools only" },
							{ label: "Other (specify)", description: "why Other (specify)" },
							{ label: "Other", description: "why Other" },
						],
					},
				],
			},
			undefined,
			undefined,
			ctx(),
		);
		expect(kept.content[0].text).toBe(
			'"Which?" → Other tools only\n(Not asked: 2 "Other" options (the UI adds a write-in).)',
		);
		await expect(
			tool.execute(
				"c",
				{ questions: [{ question: "Which?", options: [{ label: "A", description: "why A" }] }] },
				undefined,
				undefined,
				ctx(),
			),
		).rejects.toThrow(/one usable option; give 2-4/);
	});

	it("says how many empty questions and options it did not ask", async () => {
		const questions = [
			{
				question: "Which?",
				options: [
					{ label: "A", description: "why A" },
					{ label: "B", description: "why B" },
					{ label: "  " },
					{ label: "" },
				],
			},
			{ question: "   " },
			{ question: "" },
			{ question: " " },
		];
		const result = await tool.execute(
			"c",
			{ questions },
			undefined,
			undefined,
			fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["1. A — why A"] } }),
		);
		expect(result.content[0].text).toBe(
			'"Which?" → A\n(Not asked: 3 empty questions and 2 options with an empty label.)',
		);
		const one = await tool.execute(
			"c",
			{
				questions: [
					{
						question: "Which?",
						options: [
							{ label: "A", description: "why A" },
							{ label: "B", description: "why B" },
						],
					},
					{ question: "" },
				],
			},
			undefined,
			undefined,
			fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["1. A — why A"] } }),
		);
		expect(one.content[0].text).toBe('"Which?" → A\n(Not asked: 1 empty question.)');
		// Nothing skipped, nothing said.
		expect(
			(
				await tool.execute(
					"c",
					{
						questions: [
							{
								question: "Which?",
								options: [
									{ label: "A", description: "why A" },
									{ label: "B", description: "why B" },
								],
							},
						],
					},
					undefined,
					undefined,
					fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["1. A — why A"] } }),
				)
			).content[0].text,
		).toBe('"Which?" → A');
	});

	it("distinguishes duplicate labels and choices named after UI actions in RPC mode", async () => {
		const questions = [
			{
				question: "Which?",
				options: [
					{ label: "Done.", description: "first" },
					{ label: "Done.", description: "second" },
					{ label: "Write an answer", description: "why Write an answer" },
				],
			},
		];
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { selects: ["2. Done. — second"] } });
		const result = await tool.execute("c", { questions }, undefined, undefined, ctx);
		expect(result.details).toMatchObject({ cancelled: false, answers: [{ answer: "Done.", custom: false }] });
	});

	it("routes askUser through ctx.ui.ask in terminal-client mode with headers clipped to 12 characters", async () => {
		let seenHeader = "";
		const ctx = fakeCtx({
			cwd: ".",
			mode: "terminal-client",
			ui: {
				ask: async (questions) => {
					seenHeader = questions[0]?.header ?? "";
					return questions.map((q) => ({ id: q.id, cancelled: "declined" as const }));
				},
			},
		});
		const result = await tool.execute("c", params, undefined, undefined, ctx);
		expect(seenHeader).toBe("A very long…");
		expect(result.content[0].text).toMatch(/declined/);
	});

	it("strips terminal controls from the question text before any host draws it", async () => {
		let seen = "";
		const ctx = fakeCtx({
			cwd: ".",
			mode: "terminal-client",
			ui: {
				ask: async (questions) => {
					seen = JSON.stringify(questions);
					return questions.map((q) => ({ id: q.id, cancelled: "declined" as const }));
				},
			},
		});
		await tool.execute(
			"c",
			{
				questions: [
					{
						...scope,
						question: "Which\u001b]0;hidden\u0007 scope?",
						options: [
							{ label: "Sm\u001b[2Jall", description: "One file" },
							{ label: "Large", description: "All" },
						],
					},
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(seen).not.toContain("\\u001b");
		expect(seen).not.toContain("\\u0007");
		expect(seen).toContain("scope?");
	});

	it("renders the call and the answers", () => {
		expect(rendered(tool.renderCall(params, theme, {}))).toBe("○ Ask(A very long header, Extras)");
		expect(rendered(tool.renderCall({ questions: [{ header: "bad\u001b[31m\nnext" }] }, theme, {}))).toBe("○ Ask(bad)");
		expect(rendered(tool.renderCall({}, theme, {}))).toBe("○ Ask");
		// Without headers the row names the first question's first line, and how many more follow.
		expect(
			rendered(
				tool.renderCall(
					{
						questions: [
							{ question: "Implement fixes 1-3?\nThey touch three guards." },
							{ question: "Run a reviewer?" },
						],
					},
					theme,
					{},
				),
			),
		).toBe("○ Ask(Implement fixes 1-3? +1 more)");
		expect(rendered(tool.renderResult({ content: [] }, {}, theme, {}))).toBe("");
		const answered = {
			content: [],
			details: {
				cancelled: true,
				answers: [{ question: "Which scope?", answer: "Large\u001b]0;x\u0007", custom: false }],
			},
		};
		expect(rendered(tool.renderResult(answered, {}, theme, {}))).toBe(
			"  ⎿  ✓ Which scope? → Large\n     ✗ Declined the remaining questions",
		);
		expect(rendered(tool.renderResult({ content: [], details: { cancelled: true, answers: [] } }, {}, theme, {}))).toBe(
			"  ⎿  ✗ Declined",
		);
		expect(
			rendered(tool.renderResult({ content: [{ type: "text", text: "No interactive user" }] }, {}, theme, {})),
		).toBe("  ⎿  No interactive user");
	});

	describe("forward", () => {
		const setup = (stored: (id: number) => { from: string; text: string } | { error: string }) => {
			const f = fakeHost();
			registerAskUser(f.api, stored);
			return f.tools.get("askUser");
		};
		const headlessDialogs = () => Object.assign(fakeCtx({ cwd: "." }), { mode: "rpc" });

		it("shows the child's question word for word above the parent's", async () => {
			const seen: string[] = [];
			const ctx = headlessDialogs();
			ctx.ui.input = async (title: string) => {
				seen.push(title);
				return "the second";
			};
			const result = await setup((id) => ({ from: "jolly-tentacle", text: `Exact question ${id}` })).execute(
				"1",
				{ forward: 7, questions: [{ question: "Which do you want?" }] },
				undefined,
				undefined,
				ctx,
			);
			expect(seen[0]).toContain("jolly-tentacle asks (message #7):\nExact question 7\n\nWhich do you want?");
			expect(result.content[0].text).toContain("the second");
		});

		it("refuses a message it cannot read, and asks nothing", async () => {
			const ctx = headlessDialogs();
			let asked = false;
			ctx.ui.input = async () => {
				asked = true;
				return "x";
			};
			await expect(
				setup(() => ({ error: "no message #9 that you can read" })).execute(
					"1",
					{ forward: 9, questions: [{ question: "Which?" }] },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toThrow("Cannot forward message #9: no message #9 that you can read");
			expect(asked).toBe(false);
		});
	});

	it("normalizes string options from thin-schema callers into {label, description}", async () => {
		const prepared = tool.prepareArguments!({
			questions: [
				{
					question: "Which scope?",
					options: ["Wave 1 (Recommended): unify glyphs and spacing", "Full plan — 16 items including diff cells"],
				},
			],
		});
		const validated = validateToolArguments(tool as never, {
			type: "toolCall",
			id: "c1",
			name: "askUser",
			arguments: prepared as never,
		});
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: { selects: ["1. Wave 1 (Recommended) — unify glyphs and spacing"] },
		});
		const result = await tool.execute("c1", validated as never, undefined, undefined, ctx);
		expect(result.content[0].text).toBe('"Which scope?" → Wave 1 (Recommended)');

		const bare = tool.prepareArguments!({
			questions: [{ question: "Which?", options: ["OnlyLabelA", "OnlyLabelB"] }],
		}) as { questions: Array<{ options: Array<{ label: string; description: string }> }> };
		expect(bare.questions[0].options).toEqual([
			{ label: "OnlyLabelA", description: "" },
			{ label: "OnlyLabelB", description: "" },
		]);
	});
});
