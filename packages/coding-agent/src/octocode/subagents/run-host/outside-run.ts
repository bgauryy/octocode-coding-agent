import { outsideChildRun } from "../../../core/rust-core/child-run.ts";
import { exitRunEnv } from "../../shared/scoped-env.ts";

/**
 * Runs `fn` as the host process runs: outside every run's environment, and outside the child's binding to its runtime
 * (a run the parent starts from there is the parent's own). A child's call into its parent (a dialog, a notice) goes
 * through it.
 */
export function outsideRunEnv<T>(fn: () => T): T {
	return exitRunEnv(() => outsideChildRun(fn));
}
