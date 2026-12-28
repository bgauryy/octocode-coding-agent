import type { AgentEvent } from "@octocodeai/octocode-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_WAIT_AFTER_MS, ModelWaitWatch } from "../src/core/agent-session/model-wait.ts";
import { observeModelStream } from "../src/core/agent-session/stream-memo.ts";
import { committedBy, createAttemptCommit, observeAttempt } from "../src/core/agent-session/replay-safety.ts";

/** The assistant message with its text so far, as every crossing of the delta lane carries it. */
function message(text: string): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as unknown as AssistantMessage;
}

const start = (): AgentEvent => ({ type: "message_start", message: message("") });
function update(delta: string, whole: string): AgentEvent {
	return {
		type: "message_update",
		message: message(whole),
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message(whole) },
	};
}

/** The deltas of a reply, and the sampled crossings of them: the first non-blank one and then every `every`th. */
function stream(pieces: string[], every: number) {
	let whole = "";
	const all: AgentEvent[] = [];
	const crossed: AgentEvent[] = [];
	let first = true;
	for (const [i, piece] of pieces.entries()) {
		whole += piece;
		const event = update(piece, whole);
		all.push(event);
		if ((first && piece.trim() !== "") || (!first && i % every === 0)) {
			crossed.push(event);
			first = false;
		}
	}
	return { all, crossed };
}

describe("the observers of a model request on a lane-sampled stream", () => {
	afterEach(() => vi.useRealTimers());

	it("keep the model-wait watch alive on the crossings alone, and still report real silence", async () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const stalls: number[] = [];
		const watch = new ModelWaitWatch(
			() => {},
			(idle) => stalls.push(idle),
		);
		watch.requestSent();
		watch.observe(start());
		// One crossing every 250 ms for three times the wait: nothing is quiet.
		for (let elapsed = 0; elapsed < 3 * MODEL_WAIT_AFTER_MS; elapsed += 250) {
			await vi.advanceTimersByTimeAsync(250);
			watch.observe(update("x", "x"));
		}
		expect(stalls).toEqual([]);
		// The crossings stop: the silence is reported.
		await vi.advanceTimersByTimeAsync(MODEL_WAIT_AFTER_MS + 1_000);
		expect(stalls).toHaveLength(1);
		watch.stop();
	});

	it("give the replay guard the same verdict as the full stream", () => {
		const verdicts = (events: AgentEvent[], final: string) => {
			const attempt = createAttemptCommit();
			for (const event of [start(), ...events]) observeAttempt(attempt, event, false);
			return { attempt, committed: committedBy(attempt, message(final)) };
		};
		const text = ["  ", "\n", "Hello", " wor", "ld", "!"];
		const { all, crossed } = stream(text, 4);
		expect(verdicts(crossed, text.join(""))).toEqual(verdicts(all, text.join("")));
		expect(verdicts(crossed, text.join("")).committed).toBe("text");
		// A stream of blanks only commits nothing, whichever way it crosses.
		const blanks = stream([" ", "\n", " "], 2);
		expect(verdicts(blanks.crossed, " \n ")).toEqual(verdicts(blanks.all, " \n "));
		expect(verdicts(blanks.crossed, " \n ").committed).toBeUndefined();
	});

	it("keeps ModelWaitWatch alive on wire-level push events (thinking/toolcall deltas) even when deltaLane skips AgentEvents", async () => {
		vi.useFakeTimers({ now: 2_000_000 });
		const stalls: number[] = [];
		const watch = new ModelWaitWatch(
			() => {},
			(idle) => stalls.push(idle),
		);
		const raw = observeModelStream(createAssistantMessageEventStream(), watch);
		watch.requestSent();
		raw.push({ type: "start", partial: message("") });
		for (let elapsed = 0; elapsed < 3 * MODEL_WAIT_AFTER_MS; elapsed += 5_000) {
			await vi.advanceTimersByTimeAsync(5_000);
			raw.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"a":1}', partial: message("") });
		}
		expect(stalls).toEqual([]);
		raw.push({ type: "done", reason: "stop", message: message("ok") });
		await vi.advanceTimersByTimeAsync(MODEL_WAIT_AFTER_MS + 5_000);
		expect(stalls).toEqual([]);
	});
});
