/**
 * Batches items that arrive in bursts into one run: the first `add` arms a timer, every item added until it fires goes
 * into one `run(items)`, and items added while a run is in flight wait for it and form the next run, so at most one
 * run is in flight. A run that throws is dropped (the caller's repair path catches up); `flush` runs what is queued now
 * and resolves when nothing is queued or running. Timers are unref'd: they never keep a process alive.
 */
export function createCoalescer<T>(
	run: (items: T[]) => Promise<void>,
	delayMs: number,
): { add(item: T): void; flush(): Promise<void> } {
	let queued: T[] = [];
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | undefined;

	const start = (): void => {
		clearTimeout(timer);
		timer = undefined;
		if (running || queued.length === 0) return;
		const items = queued;
		queued = [];
		running = run(items)
			.catch(() => undefined)
			.finally(() => {
				running = undefined;
				if (queued.length > 0) arm();
			});
	};
	const arm = (): void => {
		if (timer || running) return;
		timer = setTimeout(start, delayMs);
		timer.unref();
	};
	return {
		add(item) {
			queued.push(item);
			arm();
		},
		async flush() {
			while (running || queued.length > 0) {
				if (running) await running;
				else start();
			}
		},
	};
}
