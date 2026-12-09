/** Holds taken by the host (the user is asked something): while any stands, nothing is delivered. */
export class Holds {
	private count = 0;

	get any(): boolean {
		return this.count > 0;
	}

	/** Takes a hold; the returned release works once (later calls do nothing) and calls `onLast` when it frees the last hold. */
	take(onLast: () => void): () => void {
		this.count++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.count--;
			if (this.count === 0) onLast();
		};
	}
}
