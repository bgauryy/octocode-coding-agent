import { planBash } from "@octocodeai/octocode-ai";
import { SETTINGS_DEFAULTS } from "../../../core/settings-defaults.ts";
import type { LongCommandSettings } from "./long-commands.ts";

/**
 * When a foreground command moves to the background by itself. The Rust `bash-plan` decides (threshold, known long
 * commands, stream followers, `sleep`, a call's own timeout and the deliberate-wait cap); this passes the facts.
 */

/** Overrides the `bashBackgroundAfterSeconds` setting; 0 turns the automatic move off. */
export const BACKGROUND_AFTER_ENV = "OCTOCODE_BASH_BACKGROUND_AFTER_SECONDS";

/** Seconds a foreground command may run before it moves: the environment, else the setting, else the default; 0 = never. */
export function backgroundAfterSeconds(setting: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
	return planBash<"background-after">({
		op: "background-after",
		setting,
		env: env[BACKGROUND_AFTER_ENV],
		defaultSeconds: SETTINGS_DEFAULTS.bashBackgroundAfterSeconds,
	}).seconds;
}

/**
 * How long a foreground call waits, and what happens then: `timeout` is the wait in seconds; `auto` says the command
 * moves to the background then, `deliberate` that the call's own timeout stops it, `capped` that a longer timeout was
 * cut to `bash.deliberateMaxSeconds`; `stopAfterSeconds` is the call's own timeout, counted from the command's start.
 */
export function foregroundPlan(
	params: { command: string; timeout?: unknown; background?: boolean },
	afterSetting: number | undefined,
	env: NodeJS.ProcessEnv = process.env,
	long: LongCommandSettings = {},
) {
	const { op: _op, ...plan } = planBash<"run">({
		op: "run",
		command: params.command,
		timeout: params.timeout,
		afterSetting,
		afterEnv: env[BACKGROUND_AFTER_ENV],
		defaultAfterSeconds: SETTINGS_DEFAULTS.bashBackgroundAfterSeconds,
		longAfterSeconds: long.afterSeconds ?? SETTINGS_DEFAULTS.bash.longCommandAfterSeconds,
		deliberateMaxSeconds: long.deliberateMaxSeconds ?? SETTINGS_DEFAULTS.bash.deliberateMaxSeconds,
		patterns: long.patterns,
	});
	return plan;
}

/** Seconds left of a timeout of `seconds` for a command that started at `startedAt`, at least one; undefined without a timeout. */
export function timeLeft(seconds: number | undefined, startedAt: number, now = Date.now()): number | undefined {
	return seconds === undefined ? undefined : Math.max(1, Math.ceil(seconds - (now - startedAt) / 1000));
}
