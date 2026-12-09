import { hasTmuxSession, tmuxGlobalOption } from "@octocodeai/octocode-tui";

/** The warning when tmux does not send modified keys (`extended-keys` off); undefined outside tmux or when it cannot be read. */
export async function checkTmuxKeyboardSetup(): Promise<string | undefined> {
	if (!hasTmuxSession()) return undefined;

	const extendedKeys = await tmuxGlobalOption("extended-keys");

	// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
	if (extendedKeys === undefined) return undefined;

	if (extendedKeys !== "on" && extendedKeys !== "always") {
		return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
	}

	return undefined;
}
