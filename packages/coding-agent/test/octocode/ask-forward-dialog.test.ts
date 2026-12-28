import type { Question, Reply } from "@octocodeai/octocode-contracts";
import { expect, it } from "vitest";
import { UIPromptTracker } from "../../src/core/features/runner/ui-prompt.ts";
import { ask } from "../../src/octocode/ask/ask.ts";
import { fromAskUser, viewOf } from "../../src/octocode/ask/question.ts";
import { fakeCtx } from "./fake-host.ts";

it("keeps the child's verbatim question above the parent's in the card the client draws and the web prompt reports", async () => {
	const label = "jolly-tentacle asks (message #7):";
	const text = "Keep both paths?\n  This indentation matters.\n\nAnd this paragraph.";
	const question = `${label}\n${text}\n\nWhich scope?`;
	const questions = fromAskUser([
		{
			question,
			forwarded: { label, text, ask: "Which scope?" },
			options: [{ label: "Small" }, { label: "Large" }],
		},
	]);
	const events: Array<Record<string, unknown>> = [];
	const tracker = new UIPromptTracker(async (event) => void events.push(event as unknown as Record<string, unknown>));
	let drawn: Question[] = [];
	const fake = fakeCtx({ cwd: ".", mode: "rpc" });
	const host = {
		ask: (asked: Question[], opts?: { signal?: AbortSignal }) =>
			new Promise<Reply[]>((resolve) => {
				drawn = asked;
				opts?.signal?.addEventListener("abort", () => resolve([{ id: "q1", cancelled: "aborted" }]));
			}),
	};
	const ctx = { ...fake, ui: tracker.wrap({ ...fake.ui, ...host }) } as typeof fake;
	const controller = new AbortController();
	const pending = ask(ctx, questions, { signal: controller.signal });
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(drawn[0]?.question).toBe(question);
	// The body travels so hosts can identify the forwarded content; the card view does not draw it twice.
	expect(drawn[0]?.body).toMatchObject({ label, text });
	expect(viewOf(drawn[0])).toMatchObject({ question });
	expect(viewOf(drawn[0]).body).toBeUndefined();
	const start = events.find((event) => event.type === "ui_prompt_start");
	expect(start).toMatchObject({ kind: "ask", title: question });
	controller.abort();
	await pending;
});
