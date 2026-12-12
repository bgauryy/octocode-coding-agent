import type { Worker } from "node:worker_threads";
import type { DbWriterMessage } from "./protocol.ts";

// Each idle thread retains a JS isolate and SQLite connection. Keep the recently
// used writers warm across turns, without keeping two threads for every project.
export const MAX_IDLE_WRITERS = 8;
const idle = new Map<Worker, () => void>();

export function markWriterBusy(worker: Worker): void {
	idle.delete(worker);
}

/** Only acknowledged, empty queues can enter this list. New work removes the worker synchronously. */
export function markWriterIdle(worker: Worker, release: () => void): void {
	idle.set(worker, release);
	if (idle.size > MAX_IDLE_WRITERS) idle.values().next().value?.();
}

/** An active archive releases its lock before termination; otherwise stop immediately. Workers stay unref'd. */
export function stopDbWriter(worker: Worker | undefined, stopping: Int32Array): void {
	if (!worker) return;
	idle.delete(worker);
	if (Atomics.exchange(stopping, 0, 2) !== 1) {
		void worker.terminate().catch(() => undefined);
		return;
	}
	worker.on("message", (message: DbWriterMessage) => {
		if (message.type === "stopped") void worker.terminate().catch(() => undefined);
	});
}
