import { defaultSubagentRouter, pause, STARTUP_RETRY_ENV, type StartupPause } from "./executor.ts";
import type { SubagentOutcome } from "./process/outcome.ts";
import type { ChildRun } from "./process/run-phase.ts";

export { pause, STARTUP_RETRY_ENV, type StartupPause };

/**
 * Runs one child through the active `SubagentRouter` (`executor.ts`). Pooled engines execute eligible `lean` and
 * `readOnly` runs without spawning cold OS processes; `RpcProcessExecutor` runs `runChild` with `StartupError`
 * exponential backoff up to `STARTUP_RETRY_ENV` when loading from source.
 */
export function runSubagent(run: ChildRun, wait: StartupPause = pause): Promise<SubagentOutcome> {
	return defaultSubagentRouter().execute(run, wait);
}
