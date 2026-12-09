/** Which tool call a server's request for user input belongs to: the active call in this async chain, falling back to the latest waiting on that connection. */

import { AsyncLocalStorage } from "node:async_hooks";
import type { McpContext } from "./host/types.ts";

/** A tool call in flight: where its session shows questions, and a signal aborted when the call ends. */
interface McpCallContext {
	ctx: McpContext;
	signal: AbortSignal;
}

const callStorage = new AsyncLocalStorage<Map<object, McpCallContext>>();
const inFlight = new WeakMap<object, McpCallContext[]>();

/** Run a tool call on `connection`, known as waiting there with `ctx` until it settles. */
export async function withCallContext<T>(connection: object, ctx: McpContext, run: () => Promise<T>): Promise<T> {
	const ended = new AbortController();
	const call: McpCallContext = { ctx, signal: ended.signal };
	const calls = inFlight.get(connection) ?? [];
	inFlight.set(connection, calls);
	calls.push(call);
	const next = new Map(callStorage.getStore());
	next.set(connection, call);
	try {
		return await callStorage.run(next, run);
	} finally {
		const idx = calls.indexOf(call);
		if (idx !== -1) calls.splice(idx, 1);
		ended.abort();
	}
}

/** Detach a long-lived resource (e.g. a shared stdio transport spawn) from the caller's `AsyncLocalStorage` chain. */
export function detachCallContext<T>(run: () => T): T {
	return callStorage.exit(run);
}

/** The active tool call for `connection` in the current async execution chain, or the latest still waiting on `connection`. */
export function callContext(connection: object): McpCallContext | undefined {
	const local = callStorage.getStore()?.get(connection);
	if (local && !local.signal.aborted) return local;
	return inFlight.get(connection)?.at(-1);
}
