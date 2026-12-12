/** Event listeners of `AgentSession` and the promise `waitForIdle()` callers share. */

import type { AgentSessionEvent, AgentSessionEventListener } from "./types.ts";

export class SessionListeners {
	private readonly _eventListeners = new Set<{ listener: AgentSessionEventListener; deltas: boolean }>();
	private _snapshot: AgentSessionEventListener[] | undefined;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private readonly _onError?: (message: string, error: unknown) => void;

	constructor(onError?: (message: string, error: unknown) => void) {
		this._onError = onError;
	}

	/** `deltas: false` declares that the listener ignores `message_update` (the runtime may then take deltas aside). */
	subscribe(listener: AgentSessionEventListener, options: { deltas?: boolean } = {}): () => void {
		const subscription = { listener, deltas: options.deltas !== false };
		this._eventListeners.add(subscription);
		this._snapshot = undefined;
		return () => {
			if (this._eventListeners.delete(subscription)) this._snapshot = undefined;
		};
	}

	/** Whether any listener may read streaming deltas: one that did not subscribe with `deltas: false`. */
	hasDeltaListeners(): boolean {
		for (const subscription of this._eventListeners) {
			if (subscription.deltas) return true;
		}
		return false;
	}

	emit(event: AgentSessionEvent): void {
		// Reuse the snapshot across streaming updates. Subscription changes apply from the next event.
		this._snapshot ??= Array.from(this._eventListeners, (entry) => entry.listener);
		for (const listener of this._snapshot) {
			try {
				listener(event);
			} catch (error) {
				const message = `Session event listener error (${event.type}): ${String(error)}`;
				if (this._onError) this._onError(message, error);
				else process.stderr.write(`${message}\n`);
			}
		}
	}

	/** Remove all listeners. */
	clear(): void {
		this._eventListeners.clear();
		this._snapshot = undefined;
	}

	/** The promise that resolves when the session next becomes idle. */
	idleWait(): Promise<void> {
		this._idleWaitPromise ??= new Promise((resolve) => {
			this._resolveIdleWait = resolve;
		});
		return this._idleWaitPromise;
	}

	/** Resolve a pending idle wait; the session calls this once it is idle. */
	resolveIdleWait(): void {
		if (!this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}
}
