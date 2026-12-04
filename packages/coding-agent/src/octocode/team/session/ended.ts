import { isStaleSessionError } from "../../shared/util.ts";

export { sessionEnded } from "../../shared/session-ended.ts";

/** Runs `step` of a ticker beat. The ticker can beat once more after /new, /reload, fork or switch: that one is dropped. */
export function unlessSessionReplaced(step: () => void): void {
	try {
		step();
	} catch (error) {
		if (!isStaleSessionError(error)) throw error;
	}
}
