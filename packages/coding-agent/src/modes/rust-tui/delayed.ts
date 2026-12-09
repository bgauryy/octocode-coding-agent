/** One pending call that a newer request replaces, so a burst of requests runs once, `ms` after the last. */
export class Delayed {
	private timer: NodeJS.Timeout | undefined;

	private readonly ms: number;

	constructor(ms: number) {
		this.ms = ms;
	}

	/** Runs `run` after the delay, in place of a call still pending. */
	again(run: () => void): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			run();
		}, this.ms);
	}

	/** Drops the pending call. */
	cancel(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}
}
