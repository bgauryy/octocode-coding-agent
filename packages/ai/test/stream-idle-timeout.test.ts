import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSdkResponse, observeSdkResponse } from "../src/api/ai-sdk/transport.ts";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	MIN_SEMANTIC_IDLE_TIMEOUT_MS,
	resolveStreamIdleTimeoutMs,
} from "../src/api/ai-sdk/stream-idle.ts";
import { requestJsonEventStream } from "../src/utils/json-event-stream.ts";
import { isRetryableErrorText } from "../src/utils/retry-classes.ts";
import { getBuiltinModel } from "../src/providers/all.ts";

const model = getBuiltinModel("google", "gemini-2.5-flash");
const url = "https://example.test/generate";
const encoder = new TextEncoder();

afterEach(() => vi.useRealTimers());

function stalledFetch(cancel = vi.fn()) {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const fetch = vi.fn<typeof globalThis.fetch>(async () => {
		const body = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
			cancel,
		});
		return new Response(body);
	});
	return { fetch, push: (text: string) => controller.enqueue(encoder.encode(text)), cancel };
}

describe("stream idle timeout", () => {
	it("aborts a silent stream with a retryable error and cancels the body", async () => {
		vi.useFakeTimers();
		const stalled = stalledFetch();
		const response = await fetchSdkResponse(model, { fetch: stalled.fetch, streamIdleTimeoutMs: 1000 }, url);
		const reader = response.body!.getReader();
		stalled.push("data: {}\n\n");
		expect((await reader.read()).done).toBe(false);
		const next = reader.read();
		const assertion = expect(next).rejects.toSatisfy((error: Error) => isRetryableErrorText(error.message));
		await vi.advanceTimersByTimeAsync(1000);
		await assertion;
		expect(stalled.cancel).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("treats any chunk, including a keep-alive comment, as activity", async () => {
		vi.useFakeTimers();
		const stalled = stalledFetch();
		const response = await fetchSdkResponse(model, { fetch: stalled.fetch, streamIdleTimeoutMs: 1000 }, url);
		const reader = response.body!.getReader();
		for (let i = 0; i < 5; i++) {
			const read = reader.read();
			await vi.advanceTimersByTimeAsync(900);
			stalled.push(": keep-alive\n\n");
			expect((await read).done).toBe(false);
		}
		await reader.cancel();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("can be disabled with 0 and defaults to five minutes", () => {
		expect(resolveStreamIdleTimeoutMs(0)).toBeUndefined();
		expect(resolveStreamIdleTimeoutMs(undefined)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
		expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
		expect(() => resolveStreamIdleTimeoutMs(-1)).toThrow("Invalid streamIdleTimeoutMs");
	});

	it("aborts a stalled JSON SSE stream mid-body after headers clear the connection deadline", async () => {
		vi.useFakeTimers();
		const stalled = stalledFetch();
		const stream = await requestJsonEventStream(
			new URL(url),
			{},
			{},
			{
				fetch: stalled.fetch,
				timeoutScope: "headers",
				timeoutMs: 50,
				streamIdleTimeoutMs: 1000,
			},
		);
		stalled.push('data: {"ok":true}\n\n');
		expect(await stream.events.next()).toEqual({ value: { ok: true }, done: false });
		const hung = stream.events.next();
		const assertion = expect(hung).rejects.toSatisfy((error: Error) => isRetryableErrorText(error.message));
		await vi.advanceTimersByTimeAsync(1000);
		await assertion;
		stream.dispose();
		expect(stalled.cancel).toHaveBeenCalled();
	});

	it("bounds endless keep-alive comment streams that never emit an SSE event frame", async () => {
		vi.useFakeTimers();
		const stalled = stalledFetch();
		const raw = await fetchSdkResponse(model, { fetch: stalled.fetch, streamIdleTimeoutMs: 1000 }, url);
		const observed = observeSdkResponse(raw, {}, model, { streamIdleTimeoutMs: 1000 });
		const reader = observed.body!.getReader();
		const read = reader.read();
		const assertion = expect(read).rejects.toSatisfy((error: Error) => isRetryableErrorText(error.message));
		const heartbeat = setInterval(() => {
			if (stalled.cancel.mock.calls.length === 0) stalled.push(": ping\n\n");
		}, 500);
		try {
			await vi.advanceTimersByTimeAsync(MIN_SEMANTIC_IDLE_TIMEOUT_MS);
			await assertion;
		} finally {
			clearInterval(heartbeat);
		}
		expect(stalled.cancel).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});
});
