import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The state one MCP session publishes for the code around it (its tool roles, its tool states). A process holds one
 * session, so it is kept in module slots. A host that runs a second session inside the same process (a subagent's run
 * host) runs it in a scope made here: the session publishes to and reads from the scope's slots, and the process's own
 * session keeps its own. A scope is reusable: every `run` of it is the same session.
 */
export interface McpSessionSlots {
	roles?: unknown;
	toolStates?: { read: () => unknown[]; readServerNames: (() => string[] | undefined) | undefined } | undefined;
}

const scoped = new AsyncLocalStorage<McpSessionSlots>();

/** The slots of the session the caller is in, or undefined for the process's own session. */
export const currentSessionSlots = (): McpSessionSlots | undefined => scoped.getStore();

/** A scope for one more session in this process; `run` executes code inside it. */
export function createMcpSessionScope(): { run<T>(fn: () => T): T } {
	const slots: McpSessionSlots = {};
	return { run: (fn) => scoped.run(slots, fn) };
}
