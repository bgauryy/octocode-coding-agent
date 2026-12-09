const sampledHandlers = new WeakSet<object>();

/**
 * Marks a `message_update` handler as one that needs no more than a sampled stream: the runtime may take streamed
 * text and thinking deltas aside (the delta lane) while only such handlers exist, and the handler then hears the first
 * delta and at least one in every 250 ms, each carrying the whole message so far. A sampled handler reads the message,
 * not the event's own `delta` (`DeltaCursor` gives the text it has not seen).
 */
export function sampled<H extends (...args: never[]) => unknown>(handler: H): H {
	sampledHandlers.add(handler);
	return handler;
}

export function isSampled(handler: object): boolean {
	return sampledHandlers.has(handler);
}
