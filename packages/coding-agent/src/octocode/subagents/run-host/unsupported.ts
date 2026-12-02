/**
 * A run the in-process run host cannot serve honestly: something it needs is process-wide state that two runs in one
 * process would share. The router sends such a run to another engine instead of running it with the wrong values.
 */
export class RunHostUnsupported extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunHostUnsupported";
	}
}
