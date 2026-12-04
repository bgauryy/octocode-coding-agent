import { type ChildSession, childSession } from "../process/session.ts";
import type { ChildRun } from "../process/run-phase.ts";

/** The value after the last `name` in `args`. */
function option(args: readonly string[], name: string): string | undefined {
	const index = args.lastIndexOf(name);
	return index < 0 ? undefined : args[index + 1];
}

/**
 * Where a run's conversation lives: the session folder and id in its arguments, which a process child opens. A resumed
 * or inherited child's conversation can live outside the folder its identity names, so the arguments decide; a run
 * whose arguments name none saves where its identity says.
 */
export function runSession(run: Pick<ChildRun, "args" | "identity">): ChildSession {
	const dir = option(run.args, "--session-dir");
	const id = option(run.args, "--session-id");
	return dir && id ? { dir, id } : childSession(run.identity);
}
