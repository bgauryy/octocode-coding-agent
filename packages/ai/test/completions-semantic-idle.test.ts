import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeCompletionsResponse } from "../src/api/ai-sdk/completions.ts";
import { MIN_SEMANTIC_IDLE_TIMEOUT_MS } from "../src/api/ai-sdk/stream-idle.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { isRetryableErrorText } from "../src/utils/retry-classes.ts";

const model = getBuiltinModel("openrouter", "openai/gpt-4o-mini") as never;
const encoder = new TextEncoder();

afterEach(() => vi.useRealTimers());

describe("openai-completions semantic idle timeout", () => {
	it("aborts a stream of only SSE comment keepalives", async () => {
		vi.useFakeTimers();
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const cancel = vi.fn();
		const raw = new Response(
			new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				},
				cancel,
			}),
		);
		const state = {} as never;
		const observed = normalizeCompletionsResponse(raw, state, model, { streamIdleTimeoutMs: 1000 });
		const read = observed.body!.getReader().read();
		const assertion = expect(read).rejects.toSatisfy((error: Error) => isRetryableErrorText(error.message));
		const heartbeat = setInterval(() => {
			if (!cancel.mock.calls.length) controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n"));
		}, 500);
		try {
			await vi.advanceTimersByTimeAsync(MIN_SEMANTIC_IDLE_TIMEOUT_MS);
			await assertion;
		} finally {
			clearInterval(heartbeat);
		}
		expect(cancel).toHaveBeenCalled();
	});
});
