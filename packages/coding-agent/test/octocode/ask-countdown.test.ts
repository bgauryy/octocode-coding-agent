import { checkedReplies, type Question, type Reply } from "@octocodeai/octocode-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ask } from "../../src/octocode/ask/ask.ts";
import { checkedQuestions } from "../../src/octocode/ask/check.ts";
import { autoReplies, autoSeconds, Countdown, recommendedIds, withDeadline } from "../../src/octocode/ask/countdown.ts";
import { askUserResult } from "../../src/octocode/ask/decode.ts";
import type { AskQuestion } from "../../src/octocode/ask/dialog/answers.ts";
import { fromAskUser } from "../../src/octocode/ask/question.ts";
import { formatAnswers, registerAskUser } from "../../src/octocode/native/tools/ask-user/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

const scope: AskQuestion = {
	question: "Which scope?",
	options: [
		{ label: "Small (Recommended)", description: "One file, lowest risk" },
		{ label: "Large", description: "Whole repo" },
	],
};
const extras: AskQuestion = {
	question: "Which extras?",
	multiSelect: true,
	options: [
		{ label: "Docs (Recommended)", description: "Users read them" },
		{ label: "Tests (Recommended)", description: "Guard the change" },
		{ label: "Bench", description: "Slow" },
	],
};

const asked = (questions: AskQuestion[], timeout?: number) => fromAskUser(questions, timeout);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	const left = vi.getTimerCount();
	vi.useRealTimers();
	// Every exit path releases its timer.
	if (left !== 0) throw new Error(`${left} timers still pending`);
});

describe("askUser countdown on other hosts", () => {
	const hang = (_questions: Question[], opts?: { signal?: AbortSignal }) =>
		new Promise<Reply[]>((resolve) =>
			opts?.signal?.addEventListener("abort", () => resolve([{ id: "q1", cancelled: "aborted" }])),
		);

	it("dismisses the host's dialog and takes the recommended option", async () => {
		const questions = asked([scope], 20);
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { ask: hang } });
		const pending = ask(ctx, questions);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await pending).toEqual([{ id: "q1", picks: ["1"], auto: true }]);
	});

	it("marks the answer automatic and takes the reason of the recommended option", async () => {
		const questions = asked([scope], 20);
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { ask: hang } });
		const pending = ask(ctx, questions);
		await vi.advanceTimersByTimeAsync(19_000);
		await vi.advanceTimersByTimeAsync(1_000);
		const replies = await pending;
		expect(replies).toEqual([{ id: "q1", picks: ["1"], auto: true }]);
		expect(askUserResult(questions, replies).answers[0]).toMatchObject({
			answer: "Small (Recommended)",
			auto: { seconds: 20, reason: "One file, lowest risk" },
		});
	});

	it("takes every recommended option of a multi question, and each question of a batch", async () => {
		const questions = asked([extras, scope], 10);
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { ask: hang } });
		const pending = ask(ctx, questions);
		await vi.advanceTimersByTimeAsync(10_000);
		const replies = await pending;
		expect(replies).toEqual([
			{ id: "q1", picks: ["1", "2"], auto: true },
			{ id: "q2", picks: ["1"], auto: true },
		]);
		expect(askUserResult(questions, replies).answers.map((answer) => answer.answer)).toEqual([
			"Docs (Recommended), Tests (Recommended)",
			"Small (Recommended)",
		]);
	});

	it("never counts down without a timeout", async () => {
		let seen: Question[] = [];
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: {
				ask: (questions: Question[]) => {
					seen = questions;
					return new Promise<Reply[]>((resolve) => setTimeout(() => resolve([{ id: "q1", picks: ["1"] }]), 3_600_000));
				},
			},
		});
		const pending = ask(ctx, asked([scope]));
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(await pending).toEqual([{ id: "q1", picks: ["1"] }]);
		expect(seen[0]?.timeoutSeconds).toBeUndefined();
	});

	it("closes the host's dialog and releases its timer when the turn is aborted", async () => {
		const controller = new AbortController();
		let closed = false;
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: {
				ask: (_questions: Question[], opts?: { signal?: AbortSignal }) =>
					new Promise<Reply[]>((resolve) =>
						opts?.signal?.addEventListener("abort", () => {
							closed = true;
							resolve([{ id: "q1", cancelled: "aborted" }]);
						}),
					),
			},
		});
		const pending = ask(ctx, asked([scope], 20), { signal: controller.signal });
		await vi.advanceTimersByTimeAsync(5_000);
		controller.abort();
		expect(await pending).toEqual([{ id: "q1", cancelled: "aborted" }]);
		expect(closed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("lets an answer given first win and releases the timer", async () => {
		const answered = vi.fn(async (): Promise<Reply[]> => [{ id: "q1", picks: ["2"] }]);
		const ctx = fakeCtx({ cwd: ".", mode: "rpc", ui: { ask: answered } });
		expect(await ask(ctx, asked([scope], 20))).toEqual([{ id: "q1", picks: ["2"] }]);
	});

	it("passes the deadline in the question payload", async () => {
		const seen: Question[][] = [];
		const ctx = fakeCtx({
			cwd: ".",
			mode: "rpc",
			ui: { ask: async (questions: Question[]) => (seen.push(questions), [{ id: "q1", picks: ["1"] }]) },
		});
		await ask(ctx, asked([scope], 20));
		expect(seen[0][0].timeoutSeconds).toBe(20);
	});

	it("never times out a permission prompt or a question without a recommendation", async () => {
		const approval: Question = {
			id: "p",
			type: "approval",
			question: "Run it?",
			timeoutSeconds: 5,
			options: [{ id: "allow_once", label: "Allow", role: "allow_once", recommended: true }],
		};
		const plain = fromAskUser(
			[
				{
					question: "Which?",
					options: [
						{ label: "A", description: "a" },
						{ label: "B", description: "b" },
					],
				},
			],
			5,
		);
		for (const questions of [[approval], plain]) {
			expect(autoSeconds(questions)).toBeUndefined();
			const released = withDeadline(questions, undefined, () => Promise.resolve([{ id: "x", picks: [] }]));
			expect(await released).toEqual([{ id: "x", picks: [] }]);
		}
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("Countdown", () => {
	it("ticks each second, expires once, and a stopped countdown never expires", () => {
		const tick = vi.fn();
		const expire = vi.fn();
		const countdown = new Countdown(3, tick, expire);
		vi.advanceTimersByTime(2000);
		expect(tick).toHaveBeenCalledTimes(2);
		expect(countdown.remaining()).toBe(1);
		vi.advanceTimersByTime(1000);
		expect(expire).toHaveBeenCalledTimes(1);
		expect(countdown.running).toBe(false);
		const stopped = new Countdown(3, tick, expire);
		expect(stopped.stop()).toBe(true);
		expect(stopped.stop()).toBe(false);
		vi.advanceTimersByTime(10_000);
		expect(expire).toHaveBeenCalledTimes(1);
	});

	it("picks the first recommended option of a choice and all of a multi", () => {
		const [choice, multi] = asked([scope, extras], 5);
		expect(recommendedIds(choice)).toEqual(["1"]);
		expect(recommendedIds(multi)).toEqual(["1", "2"]);
		expect(autoReplies([choice]).every((reply) => "auto" in reply)).toBe(true);
	});
});

describe("askUser tool timeout", () => {
	const fake = fakeHost();
	registerAskUser(fake.api);
	const tool = fake.tools.get("askUser");
	const run = (questions: unknown[], timeout?: number, ui: object = {}) =>
		tool.execute(
			"c",
			{ questions, ...(timeout !== undefined ? { timeout } : {}) },
			undefined,
			undefined,
			fakeCtx({ cwd: ".", mode: "rpc", ui }),
		);

	it("refuses a timeout on a free-text question or a choice without a recommended option", async () => {
		await expect(run([{ question: "Name?", type: "text" }], 20)).rejects.toThrow(/recommended option/);
		await expect(
			run(
				[
					{
						question: "Which?",
						options: [
							{ label: "A", description: "a" },
							{ label: "B", description: "b" },
						],
					},
				],
				20,
			),
		).rejects.toThrow(/\(Recommended\)/);
	});

	it("refuses a timeout outside 1 to 3600 seconds", async () => {
		const question = {
			question: "Which?",
			options: [
				{ label: "A (Recommended)", description: "a" },
				{ label: "B", description: "b" },
			],
		};
		await expect(run([question], 0.5)).rejects.toThrow(/whole number of seconds/);
		await expect(run([question], 99_999)).rejects.toThrow(/from 1 to 3600/);
	});

	it("refuses an option without a reason", async () => {
		await expect(
			run([
				{
					question: "Which?",
					options: [
						{ label: "A", description: "a" },
						{ label: "B", description: "  " },
					],
				},
			]),
		).rejects.toThrow(/no reason/);
	});

	it("sends the recommended option first with the deadline, and reports a timed-out answer as no approval", async () => {
		const seen: Question[][] = [];
		const ui = {
			ask: async (questions: Question[]) => (
				seen.push(questions),
				[{ id: "q1", picks: [questions[0].options![0].id], auto: true }]
			),
		};
		const result = await run(
			[
				{
					question: "Continue to the next item?",
					options: [
						{ label: "Stop", description: "Pause here" },
						{ label: "Continue (Recommended)", description: "Next item is routine" },
					],
				},
			],
			20,
			ui,
		);
		expect(seen[0][0].options?.[0]).toMatchObject({ label: "Continue (Recommended)", recommended: true });
		expect(seen[0][0].timeoutSeconds).toBe(20);
		const text = result.content[0].text as string;
		expect(text).toContain("(auto: no answer in 20s)");
		expect(text).toContain("Next item is routine");
		expect(text).toMatch(/not the user's approval/);
		expect(formatAnswers({ answers: [{ question: "q", answer: "a", custom: false }], cancelled: false })).not.toMatch(
			/approval/,
		);
	});
});

describe("questions and replies from another process", () => {
	it("keeps a choice's deadline and an automatic reply, and never a forged approval's deadline", () => {
		const [choice] = asked([scope], 20);
		const forged = { ...choice, id: "p", type: "approval", timeoutSeconds: 20 };
		const checked = checkedQuestions([choice, forged]);
		expect(checked?.[0].timeoutSeconds).toBe(20);
		expect(checked?.[1].type).toBe("choice");
		expect(checked?.[1].timeoutSeconds).toBeUndefined();
		expect(checkedQuestions([{ ...choice, timeoutSeconds: 99_999 }])?.[0].timeoutSeconds).toBe(3600);
		expect(checkedReplies([choice], [{ id: "q1", picks: ["1"], auto: true }])).toEqual([
			{ id: "q1", picks: ["1"], auto: true },
		]);
	});
});
