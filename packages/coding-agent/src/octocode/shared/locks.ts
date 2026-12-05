import { bindToCurrentContext } from "@octocodeai/octocode-common/async-context";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Locks for tool calls that Octocode runs in parallel, and the time a call spent before it ran.
 *
 * Octocode runs the calls of one assistant message in parallel; a call of an `executionMode: 'sequential'` tool is
 * exclusive in its message (it waits for every earlier call and holds every later one). These locks hold back only the
 * calls that share state: one tool's own calls (`exclusive`), also across messages and nested calls, or every interaction
 * that opens a dialog (`withDialog`).
 */

/** The locks the current async call chain holds, so a holder that re-enters its own lock does not wait on itself. */
const held = new AsyncLocalStorage<ReadonlySet<object>>();

function holding<R>(lock: object, run: () => Promise<R>): Promise<R> {
	const current = held.getStore();
	return held.run(new Set([...(current ?? []), lock]), run);
}

/** A FIFO lock: `acquire` resolves once every earlier holder released. */
class Queue {
	private tail: Promise<unknown> = Promise.resolve();
	waiting = 0;

	private readonly onChange?: () => void;
	constructor(onChange?: () => void) {
		this.onChange = onChange;
	}

	/** Runs `run` after the earlier holders; an abort of `signal` while it waits runs it at once (an aborted call). */
	async run<R>(run: () => Promise<R>, signal?: AbortSignal): Promise<R> {
		if (held.getStore()?.has(this)) return run();
		let release!: () => void;
		const previous = this.tail;
		this.tail = new Promise<void>((resolve) => {
			release = resolve;
			return release;
		});
		this.waiting += 1;
		this.onChange?.();
		// The abort listener lives only while the call waits: a long-lived signal must not collect one per acquired slot.
		let stopWaiting: (() => void) | undefined;
		const aborted =
			signal &&
			new Promise<void>((resolve) => {
				if (signal.aborted) return resolve();
				const onAbort = () => resolve();
				signal.addEventListener("abort", onAbort, { once: true });
				stopWaiting = () => signal.removeEventListener("abort", onAbort);
			});
		try {
			await (aborted ? Promise.race([previous, aborted]) : previous);
		} finally {
			stopWaiting?.();
			this.waiting -= 1;
			this.onChange?.();
		}
		try {
			return await holding(this, run);
		} finally {
			// A holder that skipped the line (aborted) must not let the next one past a holder still running.
			void previous.then(release);
		}
	}
}

/**
 * Wrap a tool's `execute` so its calls run one at a time, in call order. A call aborted while it waited still runs and
 * answers its abort the tool's own way (a cancelled result, an error), as it would have unqueued. A call the holder
 * makes itself (through `ctx.executeTool`) runs at once instead of deadlocking on its own lock.
 *
 * Use this, not `executionMode: 'sequential'`, for tools with shared state (one browser page, one store): a sequential
 * tool also holds back every other tool's calls after it in the message, which only an ordering need justifies.
 */
export function exclusive<A extends unknown[], R>(
	execute: (...args: A) => Promise<R>,
	lock: ExclusiveLock = exclusiveLock(),
): (...args: A) => Promise<R> {
	return (...args: A) => lock(() => execute(...args));
}

/** One FIFO lock that several tools' `exclusive` wrappers share, so a call of either runs only after the other's ended. */
export type ExclusiveLock = <R>(run: () => Promise<R>) => Promise<R>;

export function exclusiveLock(): ExclusiveLock {
	const queue = new Queue();
	return (run) => queue.run(run);
}

const dialogListeners = new Set<() => void>();
const notifyDialogsChange = (): void => {
	for (const listener of dialogListeners) listener();
};
const waitingQueues = new Set<Queue>();
const makeDialogQueue = (): Queue => {
	const queue = new Queue(() => {
		if (queue.waiting > 0) waitingQueues.add(queue);
		else waitingQueues.delete(queue);
		notifyDialogsChange();
	});
	return queue;
};
const defaultDialogs = makeDialogQueue();
const sessionDialogs = new WeakMap<object, Queue>();

function dialogQueueFor(ui?: object): Queue {
	if (!ui) return defaultDialogs;
	let queue = sessionDialogs.get(ui);
	if (!queue) {
		queue = makeDialogQueue();
		sessionDialogs.set(ui, queue);
	}
	return queue;
}

/**
 * Run one user interaction (every select, confirm and input of one `askUser` call, one file review, one confirm) while
 * no other interaction shows. Octocode's TUI shows one dialog at a time: a second dialog replaces the first, which then
 * resolves as cancelled (undefined or false), so an unqueued interaction would read a dismissal the user never gave.
 * Interactions queue in call order per session UI (`ui`, falling back to a default queue when omitted); one nested in
 * another runs at once. Aborting a queued interaction runs it at once, so its own aborted dialog returns without showing.
 */
export function withDialog<R>(run: () => Promise<R>, signal?: AbortSignal, ui?: object): Promise<R> {
	return dialogQueueFor(ui).run(run, signal);
}

/** How many interactions wait for another one's dialog to close (`ui`: in that session; omitted: across active queues). */
export function dialogsWaiting(ui?: object): number {
	if (ui) return dialogQueueFor(ui).waiting;
	let total = 0;
	for (const queue of waitingQueues) total += queue.waiting;
	return total;
}

/** Called when `dialogsWaiting` may have changed; returns the unsubscribe. */
export function onDialogsChange(listener: () => void): () => void {
	// Any session's queue calls it: the listener runs in its own session's scope, not the one that changed a queue.
	const bound = bindToCurrentContext(listener);
	dialogListeners.add(bound);
	return () => dialogListeners.delete(bound);
}

/** Pre-run time of one tool call: its `tool_call` checks, and when they ended. */
interface Checked {
	checkMs: number;
	endedAt: number;
}

const checks = new Map<string, Checked>();
/** Bounded: calls of tools that never reach `takeTiming` (Octocode's own, MCP) leave entries, dropped oldest first. */
const CHECKS_MAX = 512;

/** Record how long a call's `tool_call` checks (reservations, the bash guard, PreToolUse hooks) took. */
export function recordCheck(toolCallId: string, checkMs: number, endedAt = Date.now()): void {
	checks.delete(toolCallId);
	checks.set(toolCallId, { checkMs, endedAt });
	if (checks.size > CHECKS_MAX) checks.delete(checks.keys().next().value!);
}

/** Drop a call's check record (its run ended). */
export function forgetCheck(toolCallId: string): void {
	checks.delete(toolCallId);
}

/** Shorter waits are not recorded: every call spends a few milliseconds there. */
const WAIT_RECORD_MS = 100;

/**
 * The time a call spent before its run started at `startedAt`: `checkMs` in its own checks, `queuedMs` after them (Octocode
 * runs no call of a batch until every call's checks are done; a tool lock adds its own wait). Only waits of at least
 * `WAIT_RECORD_MS` are returned.
 */
export function takeTiming(toolCallId: string, startedAt = Date.now()): { checkMs?: number; queuedMs?: number } {
	const entry = checks.get(toolCallId);
	if (!entry) return {};
	checks.delete(toolCallId);
	const queuedMs = Math.max(0, startedAt - entry.endedAt);
	return {
		...(entry.checkMs >= WAIT_RECORD_MS ? { checkMs: entry.checkMs } : {}),
		...(queuedMs >= WAIT_RECORD_MS ? { queuedMs } : {}),
	};
}

/** Octocode's `ui_prompt_start` carries no title for a `ui.custom` dialog: its opener names it here (see `titledDialog`). */
let customTitle: string | undefined;

/** Opens a `ui.custom` dialog under `title`, so the working line and notifications can say what it asks. */
export async function titledDialog<T>(title: string, open: () => Promise<T>): Promise<T> {
	customTitle = title;
	try {
		return await open();
	} finally {
		if (customTitle === title) customTitle = undefined;
	}
}

/** A `ui_prompt_start` event's title, or the title its custom dialog was opened under. */
export function promptTitle(event: { kind?: string; title?: string }): string | undefined {
	return event.title ?? (event.kind === "custom" ? customTitle : undefined);
}
