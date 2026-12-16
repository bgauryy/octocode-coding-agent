import { planBash } from "@octocodeai/octocode-ai";

/**
 * Commands that are known to run for a long time, and the waits that should be a background job. The Rust `bash-plan`
 * reads the command text only, so a wrapper or a script the shell runs by another name is not recognised (it keeps the
 * default threshold).
 */

/** The `bash.longCommand*` and `bash.deliberateMaxSeconds` settings; each field falls back to its default. */
export interface LongCommandSettings {
	/** Seconds a known long command may run in the foreground before it moves to the background. */
	afterSeconds?: number;
	/** The longest a foreground wait with its own timeout holds the turn. */
	deliberateMaxSeconds?: number;
	/** Regular expressions for more long commands, matched where a command starts; invalid ones are ignored. */
	patterns?: readonly string[];
}

/** Whether `command` runs a test runner, the repository check, a build, a server or a stream follower, or a command matching the configured `patterns` (checked at the start of each part of the line). */
export const isKnownLongCommand = (command: string, patterns: readonly string[] = []): boolean =>
	planBash<"known-long">({ op: "known-long", command, patterns }).long;

/**
 * The hint appended to the result of a foreground command that is a long `sleep` or a sleep-poll loop: the wait should
 * be a background job whose completion arrives as a message, or, for state outside the session, a timer. `timer` says
 * the session declares the `notify` tool. Undefined when the command is not such a wait.
 */
export const sleepHint = (command: string, timer = false): string | undefined =>
	planBash<"sleep-hint">({ op: "sleep-hint", command, hasNotifyTool: timer }).hint;
