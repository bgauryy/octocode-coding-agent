/**
 * Awaiting already buffered reads only runs microtasks. Give timers, cancellation and I/O a turn
 * during long bursts, without scheduling a timer for every frame. Count empty reads too (heartbeats).
 */
export function streamTurn(work: number): Promise<void> | undefined {
	if (work % 64 !== 0) return undefined;
	return new Promise<void>((resolve) => {
		if (typeof setImmediate === "function") setImmediate(resolve);
		else setTimeout(resolve, 0);
	});
}
