import { AsyncLocalStorage } from "node:async_hooks";

/**
 * `fn` bound to the async context the caller is in now: whoever calls it later (a timer, another session's code, an
 * emitter shared by the process), it runs with the `AsyncLocalStorage` values of the code that bound it, never the
 * caller's. Register every callback another scope can invoke through this.
 */
export function bindToCurrentContext<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
	const run = AsyncLocalStorage.snapshot();
	return (...args) => run(fn, ...args);
}

/** Shared threads and timers start in the module's context, before any individual agent subscribes. */
export const inRootContext = AsyncLocalStorage.snapshot();
