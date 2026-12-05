import { APICallError } from "@ai-sdk/provider";
import { createStatusCodeErrorResponseHandler, postJsonToApi } from "@ai-sdk/provider-utils";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	readWithIdleTimeout,
	resolveSemanticIdleTimeoutMs,
	resolveStreamIdleTimeoutMs,
	streamIdleError,
} from "../api/ai-sdk/stream-idle.ts";
import type { ProviderRequestOptions } from "../types.ts";
import { raceWithAbortSignal } from "./abort.ts";
import { redactProviderText } from "./error-body.ts";
import { iterateSseMessages, throwOnSseErrorEvent } from "./server-sent-events.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

/**
 * Responses retain a whole-stream deadline; Completions end it after successful response headers.
 * `label` names the API in the error raised for a frame that is not JSON.
 */
export async function requestJsonEventStream(
	url: URL,
	body: unknown,
	headers: Record<string, string>,
	options?: ProviderRequestOptions & { timeoutScope?: "headers" | "stream"; label?: string },
): Promise<{ response: Response; events: AsyncGenerator; dispose: () => void }> {
	const controller = new AbortController();
	const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
	const timer = setTimeout(
		() => controller.abort(new Error("Provider request timed out")),
		options?.timeoutMs ?? 600_000,
	);
	let responseForCleanup: Response | undefined;
	const dispose = () => {
		clearTimeout(timer);
		controller.abort();
		if (responseForCleanup?.body && !responseForCleanup.body.locked)
			void responseForCleanup.body.cancel().catch(() => {});
	};
	try {
		signal.throwIfAborted();
		const request = postJsonToApi({
			url: url.href,
			headers,
			body,
			abortSignal: signal,
			fetch: async (input, init) => {
				// Authentication and explicit header overrides are resolved by the host.
				const received = await (options?.fetch ?? globalThis.fetch)(input, { ...init, headers });
				if (signal.aborted) {
					void received.body?.cancel().catch(() => {});
					signal.throwIfAborted();
				}
				responseForCleanup = received;
				if (received.ok && options?.timeoutScope === "headers") clearTimeout(timer);
				// SDK error handlers consume the body; keep that read abortable even with injected fetch.
				return !received.ok && received.body
					? new Response(received.body.pipeThrough(new TransformStream(), { signal }), received)
					: received;
			},
			failedResponseHandler: createStatusCodeErrorResponseHandler(),
			successfulResponseHandler: async ({ response }) => ({ value: response }),
		});
		// Custom fetch implementations may ignore the signal. Stop waiting and close any late response.
		const { value: response } = await raceWithAbortSignal(request, signal);
		if (!response.body) throw new Error("Provider returned no response body");
		const idleMs = resolveStreamIdleTimeoutMs(options?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS);
		return {
			response,
			events: iterateJsonEvents(response.body, signal, options?.label ?? "Provider", url.href, idleMs),
			dispose,
		};
	} catch (error) {
		dispose();
		if (error instanceof Error && !APICallError.isInstance(error) && !("status" in error)) {
			throw Object.assign(error, { status: undefined, headers: undefined });
		}
		throw error;
	}
}

function withChunkIdleTimeout(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	idleMs: number | undefined,
	url: string,
): ReadableStream<Uint8Array> {
	if (idleMs === undefined) return body;
	const reader = body.getReader();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const next = await readWithIdleTimeout(raceWithAbortSignal(reader.read(), signal), idleMs, () =>
					streamIdleError(idleMs, url),
				);
				if (next.done) {
					reader.releaseLock();
					controller.close();
				} else controller.enqueue(next.value);
			} catch (error) {
				await reader.cancel(error).catch(() => {});
				reader.releaseLock();
				controller.error(error);
			}
		},
		async cancel(reason) {
			await reader.cancel(reason).catch(() => {});
			reader.releaseLock();
		},
	});
}

async function* iterateJsonEvents(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	label: string,
	url: string,
	idleMs: number | undefined,
): AsyncGenerator {
	const guardedBody = withChunkIdleTimeout(body, signal, idleMs, url);
	for await (const event of iterateSseMessages(guardedBody, signal, {
		maxEventIdleMs: resolveSemanticIdleTimeoutMs(idleMs),
		url,
	})) {
		throwOnSseErrorEvent(event);
		if (event.data === "[DONE]") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch (error) {
			// Name the API and quote the frame, with credentials removed, so the failure can be traced to its source.
			const name = event.event ? ` ${event.event}` : "";
			const message = errorMessage(error);
			throw new Error(`Could not parse ${label} SSE event${name}: ${message}; data=${redactProviderText(event.data)}`, {
				cause: error,
			});
		}
		yield parsed;
	}
}
