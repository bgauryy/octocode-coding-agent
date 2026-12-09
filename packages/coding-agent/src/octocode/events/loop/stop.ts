/** The stop an urgent entry asks of the step in progress, and whether it is still owed because a dialog held it. */
export class UrgentStop {
	private readonly interrupt: (() => void) | undefined;
	/** The loop stopped the step in progress for an urgent entry, and the run has not settled since. */
	private stopped = false;
	/** An urgent entry arrived while a hold stood: its stop waits for the release. */
	private owed = false;

	constructor(interrupt: (() => void) | undefined) {
		this.interrupt = interrupt;
	}

	get active(): boolean {
		return this.stopped;
	}

	/** Stops the step now; a run that cannot be stopped leaves the entry first in line at the next step boundary. */
	stop(): void {
		if (!this.interrupt || this.stopped) return;
		this.stopped = true;
		try {
			this.interrupt();
		} catch {
			this.stopped = false;
		}
	}

	/** The stop waits for the hold to end (`release`). */
	owe(): void {
		this.owed = true;
	}

	/** The last hold ended: the stop owed for it is made when `stillRunning`. */
	release(stillRunning: boolean): void {
		if (this.owed && stillRunning) this.stop();
		this.owed = false;
	}

	/** A run started: nothing is stopped or owed. */
	reset(): void {
		this.stopped = false;
		this.owed = false;
	}

	/** Whether the loop itself stopped the run that is settling; asking clears it. */
	take(): boolean {
		const was = this.stopped;
		this.stopped = false;
		return was;
	}
}
