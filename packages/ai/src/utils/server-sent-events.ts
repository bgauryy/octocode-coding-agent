import { streamTurn } from "./stream-turn.ts";
import { readWithIdleTimeout, streamIdleError } from "../api/ai-sdk/stream-idle.ts";
import { raceWithAbortSignal } from "./abort.ts";
import { createSseDecoder } from "./sse-decoder.ts";

// A proxy can coalesce thousands of frames. Bound the synchronous native decode and JS object
// creation before the consumer can pause, cancel, or return early.
const DECODE_BYTES = 8 * 1024;

export interface ServerSentEvent {
	event: string | null;
	data: string;
}

export interface SseStreamOptions {
	/** Maximum wait for a parsed SSE event frame so comment-only `: ping` streams cannot hang forever. */
	maxEventIdleMs?: number;
	url?: string;
}

/**
 * Fails on an `event: error` frame, whose data is the endpoint's own failure text rather than a payload. Every JSON
 * stream reader calls this before parsing a frame.
 */
export function throwOnSseErrorEvent(event: ServerSentEvent): void {
	if (event.event === "error") throw new Error(event.data.trim() || "Stream reported an error");
}

/**
 * Reads the body and decodes it with the registered SSE decoder (the Rust one in the app: framing, field parsing,
 * incremental UTF-8 and the 16 MiB bound are its). Large chunks are fed in zero-copy slices.
 * Some compatible endpoints omit the final blank line, so the decoder finishes that frame at EOF.
 * The body is released on every exit; `maxEventIdleMs` bounds the wait for the next event across any number of
 * comment-only chunks.
 */
export async function* iterateSseMessages(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	options?: SseStreamOptions,
): AsyncGenerator<ServerSentEvent> {
	const decoder = createSseDecoder();
	const source = body.getReader();
	const maxIdle = options?.maxEventIdleMs;
	try {
		let waitStart = Date.now();
		let work = 0;
		for (;;) {
			signal?.throwIfAborted();
			const remaining = maxIdle === undefined ? undefined : Math.max(1, maxIdle - (Date.now() - waitStart));
			const { value, done } = await readWithIdleTimeout(raceWithAbortSignal(source.read(), signal), remaining, () =>
				streamIdleError(maxIdle!, options?.url ?? ""),
			);
			signal?.throwIfAborted();
			let offset = 0;
			do {
				const events = done
					? decoder.finish()
					: decoder.push(value.length <= DECODE_BYTES ? value : value.subarray(offset, offset + DECODE_BYTES));
				offset += DECODE_BYTES;
				if (!events.length && !done) {
					const turn = streamTurn(++work);
					if (turn) await turn;
					signal?.throwIfAborted();
				}
				for (const event of events) {
					const turn = streamTurn(++work);
					if (turn) await turn;
					signal?.throwIfAborted();
					yield { event: event.event ?? null, data: event.data };
					waitStart = Date.now();
				}
			} while (!done && offset < value.length);
			if (done) return;
			if (maxIdle !== undefined && Date.now() - waitStart >= maxIdle)
				throw streamIdleError(maxIdle, options?.url ?? "");
		}
	} finally {
		await source.cancel().catch(() => {});
		source.releaseLock();
	}
}
