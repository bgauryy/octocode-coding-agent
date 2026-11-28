/**
 * The loop's states and the moves between them (RFC agent-event-loop §6, §7). A pure table: the loop owns what each state
 * means for delivery; this file owns which input moves it where. Every state keeps accepting events into the log.
 */

export type LoopState = "idle" | "running" | "locked" | "draining";

/**
 * What happens to the loop: a run starts or ends, compaction takes the lock and gives it back (`unlock`), and the queue it
 * held has been delivered (`drained`). The loop never stops a run for context size: the only runaway protection is the
 * threshold check after a response (compaction), which takes the lock between steps.
 */
export type LoopInput = "run_start" | "run_end" | "lock" | "unlock" | "drained";

export const LOOP_STATES: readonly LoopState[] = ["idle", "running", "locked", "draining"];
export const LOOP_INPUTS: readonly LoopInput[] = ["run_start", "run_end", "lock", "unlock", "drained"];

/** Each state's moves; a pair not listed leaves the state as it is (a late `run_end` after a lock changes nothing). */
const MOVES: Record<LoopState, Partial<Record<LoopInput, LoopState>>> = {
	idle: { run_start: "running", lock: "locked" },
	running: { run_end: "idle", lock: "locked" },
	locked: { unlock: "draining" },
	draining: { run_start: "running", lock: "locked", drained: "idle" },
};

export function nextState(state: LoopState, input: LoopInput): LoopState {
	return MOVES[state][input] ?? state;
}

/** A run is in progress: a steer joins it at the next boundary, a follow-up waits for its end. */
export const isBusy = (state: LoopState): boolean => state === "running";

/** Nothing is delivered: events and typed input are queued. */
export const isLocked = (state: LoopState): boolean => state === "locked";
