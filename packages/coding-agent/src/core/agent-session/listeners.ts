/** Event listeners of `AgentSession` and the promise `waitForIdle()` callers share. */

import type { AgentSessionEvent, AgentSessionEventListener } from "./types.ts";

export class SessionListeners {
	private _eventListeners: AgentSessionEventListener[] = [];
	/** Listeners that declared `{ deltas: false }`: they ignore streaming deltas. */
	private readonly _deltaBlind = new Set<AgentSessionEventListener>();
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private readonly _onError?: (message: string, error: unknown) => void;

	constructor(onError?: (message: string, error: unknown) => void) {
		this._onError = onError;
	}

	/** `deltas: false` declares that the listener ignores `message_update` (the runtime may then take deltas aside). */
	subscribe(listener: AgentSessionEventListener, options: { deltas?: boolean } = {}): () => void {
		this._eventListeners.push(listener);
		if (options.deltas === false) this._deltaBlind.add(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
			if (!this._eventListeners.includes(listener)) this._deltaBlind.delete(listener);
		};
	}

	/** Whether any listener may read streaming deltas: one that did not subscribe with `deltas: false`. */
	hasDeltaListeners(): boolean {
		return this._eventListeners.some((listener) => !this._deltaBlind.has(listener));
	}

	emit(event: AgentSessionEvent): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so listeners that unsubscribe during dispatch do not change iteration
		for (const l of [...this._eventListeners]) {
			try {
				l(event);
			} catch (error) {
				const message = `Session event listener error (${event.type}): ${String(error)}`;
				if (this._onError) this._onError(message, error);
				else process.stderr.write(`${message}\n`);
			}
		}
	}

	/** Remove all listeners. */
	clear(): void {
		this._eventListeners = [];
		this._deltaBlind.clear();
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
