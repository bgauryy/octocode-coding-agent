/**
 * The texts the Node UI and the Rust UI's host say for the same slash and submit outcomes, written once: both import
 * them, so the two screens never word one outcome two ways.
 */

import { errorMessage } from "@octocodeai/octocode-contracts/guards";

export const RENAME = {
	usage: "Usage: /rename <name>",
	shown: (name: string) => `Session name: ${name}`,
	normalized: (typed: string, saved: string | undefined) =>
		`Session name was normalized from ${JSON.stringify(typed)} to ${JSON.stringify(saved)}`,
	set: (name: string, unsaved: boolean) =>
		`Session name set: ${name}${unsaved ? " · kept once the session has a message" : ""}`,
};

export const NEW_SESSION = {
	cancelled: "New session cancelled.",
	started: (dropped: string | undefined) =>
		dropped
			? `New session started · the previous one had no messages, so "${dropped}" was not saved`
			: "New session started",
	nameUsage: (message: string) => `${message} Usage: /new [name-for-the-current-session]`,
};

export const EXPORT = {
	failed: (error: unknown) => `Failed to export session: ${errorMessage(error)}`,
};

export const RELOAD = {
	streaming: "Wait for the current response to finish before reloading.",
	compacting: "Wait for compaction to finish before reloading.",
	done: "Reloaded keybindings, features, skills, prompts, themes, and context files",
	failed: (error: unknown) => `Reload failed: ${errorMessage(error)}`,
};

export const QUIT = {
	vetoed: "Still running: quit cancelled.",
};

export const DEFAULT_MODEL = (id: string) => `Default model: ${id}`;
export const MOUSE_USAGE = "Usage: /mouse [on|off]";
export const DIFF_REPORT = { title: "Repository diff", reading: "Reading repository changes…" };

export const SUBMIT = {
	startupHold: (cancelKey: string | undefined) =>
		`Sends when startup finishes${cancelKey ? ` · ${cancelKey} cancels` : ""}`,
	notSent: "Not sent: the prompt stays in the editor",
	cancelledBeforeModel: "Cancelled before it reached the model: the prompt is back in the editor",
	compactionQueued: "Compaction is running; press Enter again when it ends to send the queued messages",
	compactionMessage: "Compaction is running: press Enter again after it finishes to send this as a message.",
	bashRunning: "A bash command is already running. Press Esc to cancel it first.",
};
