import { envInt } from "@octocodeai/octocode-common/env";
export const MAX_POOL_SUBAGENTS_ENV = "OCTOCODE_MAX_POOL_SUBAGENTS";
export const DEFAULT_MAX_POOL_SUBAGENTS = 64;
const MAX_POOL_SUBAGENTS_CAP = 256;

/**
 * How many hosted subagents (the Rust runtime's) may run at once (`1..256`, default `64`): the one limit of every hosted
 * run. The slot lane that makes a call wait and the runtime's own concurrency (its start option) both take this number;
 * `maxSubagents` is the lane of the runs that still need a process.
 */
export function maxPoolSubagents(env: NodeJS.ProcessEnv, fallback: number = DEFAULT_MAX_POOL_SUBAGENTS): number {
	const clampedFallback = Math.min(MAX_POOL_SUBAGENTS_CAP, Math.max(1, fallback));
	const value = envInt(env, MAX_POOL_SUBAGENTS_ENV, clampedFallback, { max: MAX_POOL_SUBAGENTS_CAP });
	return value >= 1 ? Math.min(MAX_POOL_SUBAGENTS_CAP, value) : clampedFallback;
}
