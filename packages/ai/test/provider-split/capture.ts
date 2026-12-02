/**
 * Capture helpers for the provider-split proofs: a request goes through an adapter and its SDK with a stub `fetch`
 * that records the wire request and answers 400. Nothing leaves the process and no credential is real.
 */
import type { AssistantMessageEventStream } from "../../src/utils/event-stream.ts";

export interface Sent {
	url: string;
	/** The body exactly as the SDK serialized it for the network. */
	text: string;
	body: Record<string, any>;
	headers: Headers;
}

/** A value with every object key sorted: two bodies that differ only in key order compare equal. */
export function canonical(value: unknown): string {
	const sort = (item: unknown): unknown =>
		Array.isArray(item)
			? item.map(sort)
			: item && typeof item === "object"
				? Object.fromEntries(
						Object.entries(item as Record<string, unknown>)
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
							.map(([key, child]) => [key, sort(child)]),
					)
				: item;
	return JSON.stringify(sort(value));
}

/** Runs `start` with a recording fetch and returns the request it sent. */
export async function capture(
	start: (fetch: typeof globalThis.fetch) => AssistantMessageEventStream,
	reply = () => new Response("{}", { status: 400 }),
): Promise<Sent> {
	let sent: Sent | undefined;
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const text = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as ArrayBuffer);
		sent = {
			url: input instanceof Request ? input.url : input.toString(),
			text,
			body: JSON.parse(text),
			headers: new Headers(init?.headers),
		};
		return reply();
	};
	const result = await start(fetch).result();
	if (!sent) throw new Error(`nothing sent: ${result.errorMessage}`);
	return sent;
}

/** The cache-bearing parts of a body, for a failure message that points at what moved. */
export const markers = (body: unknown): string[] =>
	[...JSON.stringify(body).matchAll(/"(cache_control|prompt_cache_breakpoint|cachePoint)":(\{[^}]*\})/g)].map(
		(match) => `${match[1]}${match[2]}`,
	);
