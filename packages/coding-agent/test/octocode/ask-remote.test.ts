import type { Question, Reply } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { UIPromptTracker } from "../../src/core/features/runner/ui-prompt.ts";
import { ask } from "../../src/octocode/ask/ask.ts";
import { fromAskUser } from "../../src/octocode/ask/question.ts";
import { awaitingFor } from "../../src/octocode/ui/awaiting.ts";
import { fakeCtx } from "./fake-host.ts";

/**
 * A question answered from the web or an RPC client while the terminal client shows it. The terminal's card is the
 * host's `ui.ask` (the Rust client draws it); the broker wraps it, so the first answer wins and closes the other.
 */
function setup() {
	const events: Array<Record<string, unknown>> = [];
	const tracker = new UIPromptTracker(async (event) => void events.push(event as unknown as Record<string, unknown>));
	const host = { closed: 0, typed: undefined as ((replies: Reply[]) => void) | undefined };
	const terminal = (_questions: Question[], opts?: { signal?: AbortSignal }) =>
		new Promise<Reply[]>((resolve) => {
			host.typed = resolve;
			opts?.signal?.addEventListener("abort", () => {
				host.closed += 1;
				resolve(_questions.map((q) => ({ id: q.id, cancelled: "aborted" as const })));
			});
		});
	const fake = fakeCtx({ cwd: ".", mode: "rpc" });
	const ctx = { ...fake, ui: tracker.wrap({ ...fake.ui, ask: terminal }) } as typeof fake;
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	const started = () => events.filter((event) => event.type === "ui_prompt_start");
	return { tracker, events, ctx, flush, host, started };
}

const single = fromAskUser([
	{
		question: "Which scope?",
		options: [{ label: "Small (Recommended)", description: "One file" }, { label: "Large" }],
	},
]);
const batch = fromAskUser([
	{ question: "Which scope?", options: [{ label: "Small" }, { label: "Large" }] },
	{ question: "Again?", multiSelect: true, options: [{ label: "Docs" }, { label: "Tests" }] },
]);

describe("a question answered from the web or an RPC client", () => {
	it("is reported with its questions, and a remote reply closes the terminal card and answers", async () => {
		const { tracker, ctx, flush, host, started } = setup();
		const result = ask(ctx, single);
		await flush();
		const start = started()[0];
		expect(start).toMatchObject({ kind: "ask", title: "Which scope?", questions: single });
		expect(awaitingFor(start as never)).toMatchObject({ id: start.id, questions: [{ id: "q1" }] });
		// A pick that names no option of the question is not an answer.
		expect(tracker.answer(start.id as string, { replies: [{ id: "q1", picks: ["9"] }] })).toMatchObject({ ok: false });
		expect(tracker.answer(start.id as string, { replies: [{ id: "q1", picks: ["2"] }] })).toEqual({ ok: true });
		expect(await result).toEqual([{ id: "q1", picks: ["2"] }]);
		expect(host.closed).toBe(1);
		// First answer wins: a second remote answer finds no dialog.
		expect(tracker.answer(start.id as string, { replies: [{ id: "q1", picks: ["1"] }] })).toMatchObject({
			ok: false,
		});
	});

	it("takes typed text as a write-in, refuses it blank, and lets the terminal win a race", async () => {
		const { tracker, ctx, flush, host, started } = setup();
		const typed = ask(ctx, single);
		await flush();
		const id = started()[0].id as string;
		expect(tracker.answer(id, { replies: [{ id: "q1", picks: [], text: "  " }] })).toMatchObject({ ok: false });
		expect(tracker.answer(id, { replies: [{ id: "q1", picks: [], text: "Medium" }] })).toEqual({ ok: true });
		expect(await typed).toEqual([{ id: "q1", picks: [], text: "Medium" }]);

		const raced = ask(ctx, single);
		await flush();
		const second = started().at(-1)!.id as string;
		host.typed!([{ id: "q1", picks: ["2"] }]);
		expect(await raced).toEqual([{ id: "q1", picks: ["2"] }]);
		expect(tracker.answer(second, { replies: [{ id: "q1", picks: ["1"] }] })).toMatchObject({ ok: false });
	});

	it("answers a batch by one reply per question and refuses replies that do not fit", async () => {
		const { tracker, ctx, flush, host, started } = setup();
		const pending = ask(ctx, batch);
		await flush();
		const start = started()[0];
		expect(start.options).toBeUndefined();
		expect(awaitingFor(start as never)).toMatchObject({ id: start.id, questions: [{ id: "q1" }, { id: "q2" }] });
		const id = start.id as string;
		// One reply for two questions, an unknown option and a second pick on a single choice are no answers.
		const refused = [
			[{ id: "q1", picks: ["1"] }],
			[
				{ id: "q1", picks: ["9"] },
				{ id: "q2", picks: ["1"] },
			],
			[
				{ id: "q1", picks: ["1", "2"] },
				{ id: "q2", picks: ["1"] },
			],
		];
		for (const replies of refused) expect(tracker.answer(id, { replies })).toMatchObject({ ok: false });
		expect(host.closed).toBe(0);
		const good = [
			{ id: "q1", picks: ["2"] },
			{ id: "q2", picks: ["1", "2"] },
		];
		expect(tracker.answer(id, { replies: good })).toEqual({ ok: true });
		expect(await pending).toEqual(good);
		expect(host.closed).toBe(1);
	});
});
