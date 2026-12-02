/**
 * The bridge's background work: frame writes, answers to the client's frames, follow-ups of a command. Each task's
 * unexpected failure is reported, never left as an unhandled rejection, and the exit path can wait for them all.
 */
export class BackgroundTasks {
	private readonly tasks = new Set<Promise<void>>();
	private readonly onFault: (error: unknown) => void;

	constructor(onFault: (error: unknown) => void) {
		this.onFault = onFault;
	}

	track(task: Promise<void>): void {
		const tracked = task.catch(this.onFault).finally(() => this.tasks.delete(tracked));
		this.tasks.add(tracked);
	}

	/** Resolves once every task has settled, or after `limitMs`. */
	async settle(limitMs: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled(this.tasks),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, limitMs);
			}),
		]);
		clearTimeout(timer);
	}
}
