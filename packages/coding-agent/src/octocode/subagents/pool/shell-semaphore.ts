import os from "node:os";
import { envInt } from "@octocodeai/octocode-common/env";

export const POOL_SHELL_CONCURRENCY_ENV = "OCTOCODE_POOL_SHELL_CONCURRENCY";
const MAX_DEFAULT_SHELL_CONCURRENCY = 8;
const MAX_SHELL_CONCURRENCY_CAP = 64;

/** Default simultaneous shell processes across all pooled subagents (`min(8, cores)`). */
export function defaultShellConcurrency(
	env: NodeJS.ProcessEnv = process.env,
	cores: number = os.availableParallelism(),
): number {
	const fallback = Math.max(1, Math.min(MAX_DEFAULT_SHELL_CONCURRENCY, cores));
	const configured = envInt(env, POOL_SHELL_CONCURRENCY_ENV, fallback, { max: MAX_SHELL_CONCURRENCY_CAP });
	return configured >= 1 ? Math.min(MAX_SHELL_CONCURRENCY_CAP, configured) : fallback;
}

interface ShellWaiter {
	grant: () => void;
}

/**
 * Process-wide semaphore bounding simultaneous `bash` / shell executions launched by pooled subagents.
 * Even when 64–100 pooled subagents run concurrently, at most `limit` shell child processes execute at once,
 * preventing OS process-table exhaustion (`EAGAIN`) and CPU thrashing.
 */
export class ShellSemaphore {
	readonly limit: number;
	#active = 0;
	readonly #waiting: ShellWaiter[] = [];

	constructor(limit: number = defaultShellConcurrency()) {
		this.limit = Math.max(1, limit);
	}

	get active(): number {
		return this.#active;
	}

	get queued(): number {
		return this.#waiting.length;
	}

	/** Acquire one shell execution permit, waiting in FIFO order until a permit frees or `signal` aborts. */
	async acquire(signal?: AbortSignal): Promise<() => void> {
		signal?.throwIfAborted();
		if (this.#active < this.limit && this.#waiting.length === 0) {
			this.#active += 1;
			return this.#makeRelease();
		}
		await new Promise<void>((resolve, reject) => {
			const waiter: ShellWaiter = {
				grant: () => {
					signal?.removeEventListener("abort", cancel);
					resolve();
				},
			};
			const cancel = () => {
				const index = this.#waiting.indexOf(waiter);
				if (index >= 0) this.#waiting.splice(index, 1);
				reject(new Error("Cancelled while waiting for a pooled shell execution slot."));
			};
			this.#waiting.push(waiter);
			signal?.addEventListener("abort", cancel, { once: true });
			if (signal?.aborted) cancel();
		});
		return this.#makeRelease();
	}

	#makeRelease(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.#waiting.shift();
			if (next) {
				next.grant();
				return;
			}
			this.#active = Math.max(0, this.#active - 1);
		};
	}
}
