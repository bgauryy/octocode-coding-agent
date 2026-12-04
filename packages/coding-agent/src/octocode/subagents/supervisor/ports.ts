/**
 * The two small ports of a child supervisor (`supervisor.ts`). Everything the parent knows about a run (progress, the
 * request budget, the report, the watchdog, the permission relay) is logic about the run and lives in the supervisor;
 * only where the child's events come from and how commands reach the child differ by transport:
 * - a process child: JSON lines on its stdout in, JSON commands on its stdin out (`process/rpc-transport.ts`);
 * - an in-process child session: `session.subscribe` in, `session.prompt`, `steer` and `abort` out (`in-process.ts`).
 */

/** One event of the child session, as the child's RPC mode writes it (`reduceEvent` reads this shape). */
export type ChildEvent = Record<string, unknown>;

/** Where the child's events come from. */
export interface ChildEventSource {
	/** Calls `listener` with each event, in order, until the returned function is called. */
	subscribe(listener: (event: ChildEvent) => void): () => void;
}

/** How commands reach the child. Each returns whether the command could be sent; none waits for its effect. */
export interface ChildCommands {
	/** Starts a run with `message`. */
	prompt(message: string): boolean;
	/** Delivers `message` to the run in progress; `toolChoice: "none"`: the next model request declares no tools. */
	steer(message: string, options?: { toolChoice?: "none" }): boolean;
	/** Queues `message` for after the run in progress. */
	followUp(message: string): boolean;
	/** Aborts the run in progress. */
	abort(): boolean;
	/** Answers a dialog of the child (`extension_ui_response`; the record carries the request's `id`). */
	answerUi(response: Record<string, unknown>): void;
}
