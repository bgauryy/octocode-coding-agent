/** Thrown by the pool when it cannot serve one run (the run host refuses it): the router runs that run as a process instead. */
export class PoolUnsupportedRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PoolUnsupportedRunError";
	}
}
