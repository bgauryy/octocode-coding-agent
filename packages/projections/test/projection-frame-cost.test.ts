import type { ApplicationSnapshot } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationProjection } from "../src/index.ts";

const session = (overrides: Partial<ApplicationSnapshot> = {}): ApplicationSnapshot => ({
	sessionId: "s",
	messages: [],
	streaming: false,
	steering: [],
	followUp: [],
	receipts: [],
	capabilities: [],
	...overrides,
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Characters `JSON.stringify` produced while `work` ran. */
function serialized(work: () => void): number {
	const stringify = vi.spyOn(JSON, "stringify");
	try {
		work();
		return stringify.mock.results.reduce(
			(sum, result) => sum + (typeof result.value === "string" ? result.value.length : 0),
			0,
		);
	} finally {
		stringify.mockRestore();
	}
}

describe("ApplicationProjection frame cost", () => {
	it("does not serialize a streamed row whose text changed, and still reuses a rebuilt row whose content did not", () => {
		const projection = new ApplicationProjection();
		const answer = { id: "a", role: "assistant" as const, text: "word ".repeat(4000), complete: false, order: 0 };
		const first = projection.update(session({ streaming: true, runId: "r", messages: [answer] }), 1);

		// A delta appends text: the row is rebuilt, and nothing needs to compare it against the previous one.
		const grown = { ...answer, text: `${answer.text}more` };
		let next: ReturnType<ApplicationProjection["update"]> = [];
		expect(
			serialized(() => (next = projection.update(session({ streaming: true, runId: "r", messages: [grown] }), 2))),
		).toBe(0);
		expect(next[0].text).toBe(grown.text);
		expect(next[0].id).toBe(first[0].id);

		// A new object with the same content keeps the row's identity, so memoized views skip it.
		const same = projection.update(session({ streaming: true, runId: "r", messages: [{ ...grown }] }), 3);
		expect(same[0]).toBe(next[0]);
	});

	it("records arrival times per frame, so one update after many frames matches updating on every frame", () => {
		const frames: [ApplicationSnapshot, number][] = [];
		const user = { id: "u", role: "user" as const, text: "question", complete: true, order: 0 };
		const empty = { id: "a", role: "assistant" as const, text: "", complete: false, order: 1 };
		frames.push([session({ messages: [user] }), 10]);
		frames.push([session({ streaming: true, runId: "r", messages: [user, empty] }), 20]);
		frames.push([session({ streaming: true, runId: "r", messages: [user, { ...empty, text: "Hel" }] }), 35]);
		const tool = { toolCallId: "t", toolName: "read", text: "", status: "running" as const, order: 2 };
		frames.push([
			session({ streaming: true, runId: "r", messages: [user, { ...empty, text: "Hello" }], tools: [tool] }),
			40,
		]);
		frames.push([
			session({
				streaming: true,
				runId: "r",
				messages: [user, { ...empty, text: "Hello" }],
				tools: [{ ...tool, status: "completed", text: "ok" }],
				errors: [{ type: "application.error", id: "e", code: "content-unavailable", message: "lost" }],
			}),
			55,
		]);
		const final = session({
			streaming: true,
			runId: "r",
			messages: [user, { ...empty, text: "Hello there", complete: true }],
			tools: [{ ...tool, status: "completed", text: "ok" }],
			errors: [{ type: "application.error", id: "e", code: "content-unavailable", message: "lost" }],
		});
		frames.push([final, 70]);

		const everyFrame = new ApplicationProjection();
		let expected: ReturnType<ApplicationProjection["update"]> = [];
		for (const [snapshot, at] of frames) expected = everyFrame.update(snapshot, at);

		const coalesced = new ApplicationProjection();
		for (const [snapshot, at] of frames) coalesced.observe(snapshot, at);
		const actual = coalesced.update(final, 70);

		expect(actual).toEqual(expected);
		expect(coalesced.run).toEqual(everyFrame.run);
		// The answer's thinking time counts to its first visible text, not to the frame that projected it.
		expect(actual.find((event) => event.type === "message" && event.text.startsWith("Hello"))?.thoughtMs).toBe(15);
		expect(actual.find((event) => event.type === "tool.result")?.at).toBe(40);
		expect(actual.find((event) => event.type === "application.error")?.at).toBe(55);
	});
});
