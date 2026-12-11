/**
 * Warnings, errors and cancellations shown per host: a command that showed one did not do what was asked.
 */

const problems = new WeakMap<object, number>();

/** How many warnings, errors and cancellations `host` has shown; a command compares it before and after it runs. */
export function problemsShown(host: object): number {
	return problems.get(host) ?? 0;
}

/** Counts a notice that says the command did not do its job; warnings and errors count themselves. */
export const countProblem = (host: object) => void problems.set(host, problemsShown(host) + 1);
