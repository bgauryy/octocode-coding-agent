/**
 * The bridge's background work: frame writes, answers to the client's frames, follow-ups of a command. Each task's
 * unexpected failure is reported, never left as an unhandled rejection, and the exit path can wait for them all.
 */
export class BackgroundTasks {
	private readonly tasks = new Map<Promise<void>, Promise<void>>();
	private readonly onFault: (error: unknown) => void;

	constructor(onFault: (error: unknown) => void) {
		this.onFault = onFault;
	}

	track(task: Promise<void>): void {
		if (this.tasks.has(task)) return;
		const tracked = task.catch(this.onFault).finally(() => this.tasks.delete(task));
		this.tasks.set(task, tracked);
	}

	/** Resolves once every task has settled, or after `limitMs`. */
	async settle(limitMs: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let expired = false;
		const drain = async () => {
			// A completing task may admit deferred state reports; those belong to this shutdown too.
			while (!expired && this.tasks.size > 0) await Promise.allSettled(this.tasks.values());
		};
		await Promise.race([
			drain(),
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					expired = true;
					resolve();
				}, limitMs);
			}),
		]);
		clearTimeout(timer);
	}
}

/** Concurrent refresh requests share their running task instead of retaining duplicate snapshots or listeners. */
export function shareRunningTask(work: () => Promise<void>): () => Promise<void> {
	let running: Promise<void> | undefined;
	return () =>
		(running ??= work().finally(() => {
			running = undefined;
		}));
}
